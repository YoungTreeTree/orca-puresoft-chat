import type { PluginRequestInput, PluginRequestOutput, PluginRequests } from 'orca'
import type { OrcaWorkerApi } from 'orca/worker'
import { chatFailure } from './chat-errors.ts'
import { ChatCache } from './chat-cache.ts'
import { ChatImages } from './chat-images.ts'
import type { Bootstrap, CachedBootstrap, ChatEvent, Contact, Contacts } from './chat-protocol.ts'
import { PuresoftError, serverBase } from './sdk/http.ts'
import type { ConversationSummary, MessagePage, UserSession } from './sdk/types.ts'
import { PuresoftUserClient, type UserClientOptions } from './sdk/user.ts'

const sessionKey = 'userSession'
type Saved = UserSession & { serverUrl: string; userId?: string }
type Connection = {
  client: PuresoftUserClient
  images: ChatImages
  controller: AbortController
  cache?: ChatCache
  session?: Saved
}
type UserFactory = (options: UserClientOptions) => PuresoftUserClient
type Request = Extract<keyof PluginRequests, `chat.${string}`>

// The frame never consumes remote image URLs or private profile fields.
function panelData<T>(data: T): T {
  return JSON.parse(JSON.stringify(data, (key, value) => {
    if (key === 'url') return ''
    if (key === 'avatar_url' || key === 'thumbnail_url') return null
    if (['email', 'key_hint', 'has_access_key', 'access_token', 'refresh_token', 'accessToken',
      'refreshToken', 'personalKey', 'personal_key', 'password', 'access_key'].includes(key)) return undefined
    return value
  }))
}

function summary(conv: ConversationSummary) {
  const last = conv.last_message
  return {
    ...conv,
    last_message: last && { ...last, content: last.content.slice(0, 180), media: [], reply_to: null },
  }
}

// Users can send 32K characters per message. A full page can exceed the RPC budget.
function fitPage(page: MessagePage, forward: boolean) {
  const messages = panelData(page.messages)
  let size = 0
  for (let i = 0; i < messages.length; i++) {
    size += Buffer.byteLength(JSON.stringify(messages[forward ? i : messages.length - 1 - i])) + 1
    if (size > 900 * 1024 && i > 0) {
      return { messages: forward ? messages.slice(0, i) : messages.slice(-i), has_more: true }
    }
  }
  return { messages, has_more: page.has_more }
}

async function contacts(client: PuresoftUserClient): Promise<Contacts> {
  const [friends, requests, owned] = await Promise.all([
    client.listFriends(), client.listFriendRequests(), client.listBots(),
  ])
  const bots: Contact[] = owned.filter(bot => bot.enabled).map(({ user_id, username, display_name, online }) =>
    ({ user_id, username, display_name, online, type: 'bot' }))
  return panelData({ friends, bots, ...requests })
}

export function startChatWorker(orca: OrcaWorkerApi, create: UserFactory = options => new PuresoftUserClient(options)) {
  let active: Connection | undefined
  let serverUrl = ''
  let stopped = false
  let ready = Promise.resolve()
  let writing = Promise.resolve()
  let streamTimer: ReturnType<typeof setTimeout> | undefined
  const streams = new Map<string, ChatEvent>()

  function post(event: ChatEvent) {
    if (stopped) return
    orca.panels.post('chat', panelData(event))
  }

  function flushStreams() {
    streamTimer = undefined
    if (!streams.size) return
    // Leave headroom under Orca's 200 posts / 10s for typing and other chat events.
    const [id, frame] = streams.entries().next().value!
    streams.delete(id)
    post(frame)
    streamTimer = setTimeout(flushStreams, 80)
  }

  function stop(remove = false) {
    clearTimeout(streamTimer)
    streamTimer = undefined
    streams.clear()
    const previous = active
    active = undefined
    previous?.controller.abort()
    previous?.client.disconnect()
    return previous?.cache?.close(remove)
  }

  function saveSession(session?: Saved) {
    // A late rotation must not overwrite a newer login or a deletion.
    const write = writing.then(() => session
      ? orca.secrets.set(sessionKey, JSON.stringify(session))
      : orca.secrets.delete(sessionKey))
    writing = write.catch(() => {})
    return write
  }

  function change<T>(fn: () => Promise<T>) {
    const task = ready.then(fn)
    ready = task.then(() => {}, () => {})
    return task
  }

  function isActive(client: PuresoftUserClient) { return active?.client === client }

  function start(saved?: Saved) {
    stop()
    const controller = new AbortController()
    const baseUrl = serverUrl
    const client = create({
      baseUrl, accessToken: saved?.accessToken, refreshToken: saved?.refreshToken,
      signal: controller.signal,
      onSessionChange(session) {
        if (controller.signal.aborted || !active) return
        if (!session) {
          const cleared = stop(true)
          post({ event: 'signedOut', data: null })
          return Promise.all([cleared, saveSession()]).then(() => {})
        }
        active.session = { serverUrl: baseUrl, ...session, userId: active.cache?.userId }
        return saveSession(active.session)
      },
    })
    active = { client, images: new ChatImages(client, controller.signal), controller, session: saved,
      cache: saved?.userId ? new ChatCache(orca.storage, baseUrl, saved.userId) : undefined }
    for (const event of [
      'state', 'connected', 'message.new', 'message.update', 'message.recall', 'typing', 'presence',
      'read_receipt', 'conversation.updated', 'friend.request', 'friend.accepted', 'friend.rejected', 'friend.removed',
      'user.updated', 'friend.updated',
    ] as const) {
      client.on(event, data => {
        if (active?.client !== client) return
        const change = { event, data } as ChatEvent
        const cache = active.cache
        if (change.event === 'conversation.updated') {
          change.data.conversation = summary(change.data.conversation)
          cache?.put(change.data.conversation)
        }
        if (change.event === 'message.recall') {
          streams.delete(change.data.message_id)
          cache?.recall(change.data.conversation_id, change.data.message_id)
        }
        if (change.event === 'read_receipt' && cache && change.data.user_id === cache.userId) {
          cache.read(change.data.conversation_id, change.data.last_read_seq)
        }
        if (change.event === 'user.updated') cache?.userUpdated(change.data.user)
        if (change.event === 'friend.updated') cache?.friendUpdated(change.data.friend)
        if (change.event === 'message.update' || change.event === 'message.new') {
          cache?.receive(change.data.message, change.event === 'message.new')
        }
        if (change.event === 'message.update') {
          const message = change.data.message
          // Coalesce bursts from a streaming bot. Always deliver the final state immediately.
          if (message.status === 'streaming') {
            if (streamTimer) { streams.set(message.id, change); return }
            streamTimer = setTimeout(flushStreams, 80)
          } else streams.delete(message.id)
        }
        post(change)
      })
    }
    return client
  }

  async function restore() {
    const url = await orca.settings.get('serverUrl')
    const next = serverBase(typeof url === 'string' ? url.trim() : undefined)
    const { protocol, hostname } = new URL(next)
    if (protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(hostname)) {
      throw new Error('非本机服务器请使用 HTTPS')
    }
    if (stopped || (active && next === serverUrl)) return
    stop()
    serverUrl = next
    await writing
    const raw = await orca.secrets.get(sessionKey)
    if (!raw || stopped) return
    let saved: Saved
    try { saved = JSON.parse(raw) } catch { return }
    if (saved?.serverUrl !== serverUrl || typeof saved.accessToken !== 'string' ||
        typeof saved.refreshToken !== 'string' || !saved.accessToken || !saved.refreshToken) {
      if (saved?.userId) await new ChatCache(orca.storage, saved.serverUrl, saved.userId).close(true)
      return
    }
    const client = start(saved)
    await active?.cache?.restore()
    if (isActive(client)) client.connect()
  }

  async function bootstrap(): Promise<Bootstrap> {
    const client = active?.client
    if (!client) return { status: 'signedOut' }
    try {
      const [me, conversations, people] = await Promise.all([
        client.getMe(), client.listConversations(), contacts(client),
      ])
      if (active?.client !== client) return { status: 'signedOut' }
      if (active.cache?.userId !== me.id) {
        void active.cache?.close(true)
        active.cache = new ChatCache(orca.storage, serverUrl, me.id)
        // Bind the id in the keychain to this login, never to a global last-user preference.
        if (active.session) {
          active.session = { ...active.session, userId: me.id }
          await saveSession(active.session).catch(() => {})
          if (active?.client !== client) return { status: 'signedOut' }
        }
      }
      const rooms = conversations.map(summary)
      active.cache.update(me, rooms, people.friends)
      void active.cache.warm(client)
      return {
        status: 'signedIn', me: panelData(me), conversations: panelData(rooms),
        ...people, ws: client.state, pendingCount: people.incoming.filter(r => r.status === 'pending').length,
      }
    } catch (error) {
      if (!active) return { status: 'signedOut' }
      throw error
    }
  }

  void change(restore).catch(() => {})
  orca.settings.onDidChange(({ key }) => {
    if (key !== 'serverUrl') return
    const cleared = stop(true)
    serverUrl = ''
    post({ event: 'signedOut', data: null })
    void change(async () => { await cleared; await restore() }).then(() => post({ event: 'reload', data: null }), () => {})
  })

  orca.panels.handle('chat.getCachedBootstrap', async () => {
    await ready
    const cache = active?.cache
    if (!cache?.me || !active) return null
    const data: CachedBootstrap = panelData({
      status: 'signedIn', me: cache.me, conversations: cache.rooms, selected: cache.selected,
      friends: [], bots: [], incoming: [], outgoing: [], pendingCount: 0, ws: active.client.state,
    })
    // Usually one local RPC can paint both columns. Large pages are fetched
    // separately so they don't put the room list over the 1 MiB result limit.
    if (cache.selected) {
      data.page = fitPage({ messages: cache.select(cache.selected), has_more: true }, false)
      if (Buffer.byteLength(JSON.stringify(data)) > 900 * 1024) delete data.page
    }
    return data
  })
  orca.panels.handle('chat.getBootstrap', async () => {
    await ready
    if (!active) await change(restore)
    return bootstrap()
  })
  orca.panels.handle('chat.loginKey', ({ accessKey }) => change(async () => {
    if (!/^psc_.+/i.test(accessKey.trim()) || accessKey.length > 512) throw new Error('请输入 Personal Key')
    if (!serverUrl) await restore()
    if (active) throw new Error('请先退出当前账号')
    const client = start()
    try {
      await client.loginWithKey(accessKey, 'Orca · Puresoft Chat', process.platform === 'darwin' ? 'macos' : 'cli')
      if (stopped || !isActive(client)) throw new Error()
      client.connect()
    } catch (error) {
      stop()
      throw new Error(error instanceof PuresoftError && error.status === 401
        ? 'Personal Key 无效' : '登录失败，请检查服务器和系统钥匙串')
    }
    return bootstrap()
  }))
  orca.panels.handle('chat.logout', () => change(async () => {
    if (active) await active.client.logout()
    return null
  }))

  function handle<K extends Request>(name: K, fn: (
    client: PuresoftUserClient, input: PluginRequestInput<K>, images: ChatImages,
  ) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>) {
    orca.panels.handle(name, async input => {
      try {
        await ready
        const current = active
        if (!current) throw new Error('请先登录')
        const value = await fn(current.client, input, current.images)
        if (active !== current) throw new Error('登录状态已更改')
        return value
      } catch (error) {
        const upload = name === 'chat.uploadAttachment' || name === 'chat.uploadSticker'
        if (!upload && name !== 'chat.sendMessage' && name !== 'chat.saveSticker') throw error
        const source = upload
          ? (input && typeof input === 'object' && 'clipboardId' in input ? ' · 剪贴板' : ' · 分片') : ''
        const http = error instanceof PuresoftError && Number.isInteger(error.status) && error.status >= 400 &&
          error.status < 600 ? ' · HTTP ' + error.status : ''
        const reason = chatFailure(error)
        orca.log(name + source + http + ' · ' + reason)
        throw new Error(reason)
      }
    })
  }

  handle('chat.listContacts', async c => {
    const people = await contacts(c)
    if (active?.client === c && active.cache) active.cache.friends = people.friends
    return people
  })
  handle('chat.searchUsers', async (c, { q }) => panelData(await c.searchUsers(q)))
  handle('chat.sendFriendRequest', async (c, { userId, greeting }) => panelData(await c.sendFriendRequest(userId, greeting)))
  handle('chat.respondFriendRequest', async (c, { id, accept }) => panelData(await c.respondFriendRequest(id, accept)))
  handle('chat.removeFriend', async (c, { userId }) => { await c.removeFriend(userId); return null })
  async function created(c: PuresoftUserClient, result: Promise<ConversationSummary>) {
    const room = await result
    if (active?.client === c) active.cache?.put(summary(room))
    return panelData(room)
  }
  handle('chat.openDM', (c, { peerId }) => created(c, c.createDM(peerId)))
  handle('chat.createGroup', (c, { title, memberIds }) => created(c, c.createGroup(title, memberIds)))
  handle('chat.addGroupMembers', async (c, { convId, memberIds }) => panelData(await c.addGroupMembers(convId, memberIds)))
  handle('chat.cachedMessages', (_, { convId }) =>
    fitPage({ messages: active?.cache?.select(convId) ?? [], has_more: true }, false))
  handle('chat.syncRoom', async (c, { convId, cursor }) => {
    const cache = active?.cache
    const page = cache ? await cache.align(c, convId, cursor) : await c.listMessages(convId, { limit: 50 })
    return fitPage(page, false)
  })
  handle('chat.listMessages', async (c, { convId, ...query }) => {
    const page = await c.listMessages(convId, query)
    if (active?.client === c && !query.beforeSeq) active.cache?.remember(convId, page.messages)
    return fitPage(page, query.afterSeq !== undefined)
  })
  handle('chat.sendMessage', async (c, { convId, payload }) => {
    const message = await c.sendMessage(convId, payload)
    if (active?.client === c) active.cache?.receive(message)
    return panelData(message)
  })
  handle('chat.recallMessage', async (c, { convId, msgId }) => {
    const message = await c.recallMessage(convId, msgId)
    if (active?.client === c) active.cache?.recall(convId, msgId)
    return panelData(message)
  })
  handle('chat.markRead', async (c, { convId, seq }) => {
    const read = await c.markRead(convId, seq)
    if (active?.client === c) active.cache?.read(convId, read.last_read_seq)
    return read
  })
  handle('chat.sendTyping', (c, { convId, isTyping }) => c.sendTyping(convId, isTyping))
  handle('chat.readClipboardImages', (_, { limit }, images) => images.readClipboard(limit))
  handle('chat.discardClipboardImages', (_, { ids }, images) => images.discard(ids))
  handle('chat.uploadAttachment', (_, input, images) => images.uploadAttachment(input))
  handle('chat.listStickers', async c => panelData(await c.listStickers()))
  handle('chat.saveSticker', async (c, { mediaId, label }) => panelData(await c.saveSticker(mediaId, label)))
  handle('chat.deleteSticker', async (c, { stickerId }) => { await c.deleteSticker(stickerId); return null })
  handle('chat.uploadSticker', async (_, input, images) => panelData(await images.uploadSticker(input)))
  // Keep the single-image RPC working for panels still open during an update.
  handle('chat.uploadImage', async (client, input, images) => {
    const id = await images.uploadAttachment(input)
    return id ? panelData(await client.sendMessage(input.convId, {
      client_msg_id: input.uploadId, type: 'image', media_ids: [id],
    })) : null
  })
  handle('chat.getImageData', (_, { mediaId, offset }, images) => images.get(mediaId, offset))
  handle('chat.getVideoData', (_, { mediaId, offset }, images) => images.videoPart(mediaId, offset))
  handle('chat.getVideoUrl', async (c, { mediaId }) => {
    const { url } = await c.getMediaUrl(mediaId)
    const link = new URL(url)
    if (link.protocol !== 'https:' || link.username || link.password) throw new Error('无效视频地址')
    return url
  })
  handle('chat.getWorkspaceContext', async () => {
    const ctx = await orca.host.call('workspace.readContext')
    return ctx ? [ctx.displayName, ctx.branch].filter(Boolean).join(' / ') : ''
  })

  return () => { stopped = true; return stop() }
}
