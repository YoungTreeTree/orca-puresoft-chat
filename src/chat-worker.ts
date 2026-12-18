import type { PluginRequestInput, PluginRequestOutput, PluginRequests } from 'orca'
import type { OrcaWorkerApi } from 'orca/worker'
import { chatFailure } from './chat-errors.ts'
import { ChatImages } from './chat-images.ts'
import type { Bootstrap, ChatEvent, Contact, Contacts } from './chat-protocol.ts'
import { PuresoftError, serverBase } from './sdk/http.ts'
import type { ConversationSummary, MessagePage, UserSession } from './sdk/types.ts'
import { PuresoftUserClient, type UserClientOptions } from './sdk/user.ts'

const sessionKey = 'userSession'
type Saved = UserSession & { serverUrl: string }
type Connection = { client: PuresoftUserClient; images: ChatImages; controller: AbortController }
type UserFactory = (options: UserClientOptions) => PuresoftUserClient
type Request = Extract<keyof PluginRequests, `chat.${string}`>

// The frame never consumes remote image URLs or private profile fields.
function panelData<T>(data: T): T {
  return JSON.parse(JSON.stringify(data, (key, value) => {
    if (key === 'url') return ''
    if (key === 'avatar_url' || key === 'thumbnail_url') return null
    if (['email', 'key_hint', 'has_access_key', 'access_token', 'refresh_token'].includes(key)) return undefined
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

  function stop() {
    clearTimeout(streamTimer)
    streamTimer = undefined
    streams.clear()
    const previous = active
    active = undefined
    previous?.controller.abort()
    previous?.client.disconnect()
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
        if (controller.signal.aborted) return
        if (!session) {
          stop()
          post({ event: 'signedOut', data: null })
        }
        // A late rotation must not overwrite a newer login or a deletion.
        const write = writing.then(() => session
          ? orca.secrets.set(sessionKey, JSON.stringify({ serverUrl: baseUrl, ...session }))
          : orca.secrets.delete(sessionKey))
        writing = write.catch(() => {})
        return write
      },
    })
    active = { client, images: new ChatImages(client, controller.signal), controller }
    for (const event of [
      'state', 'connected', 'message.new', 'message.update', 'message.recall', 'typing', 'presence',
      'read_receipt', 'conversation.updated', 'friend.request', 'friend.accepted', 'friend.rejected', 'friend.removed',
    ] as const) {
      client.on(event, data => {
        if (active?.client !== client) return
        const change = { event, data } as ChatEvent
        if (change.event === 'conversation.updated') change.data.conversation = summary(change.data.conversation)
        if (change.event === 'message.recall') streams.delete(change.data.message_id)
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
        typeof saved.refreshToken !== 'string' || !saved.accessToken || !saved.refreshToken) return
    start(saved).connect()
  }

  async function bootstrap(): Promise<Bootstrap> {
    const client = active?.client
    if (!client) return { status: 'signedOut' }
    try {
      const [me, conversations, people] = await Promise.all([
        client.getMe(), client.listConversations(), contacts(client),
      ])
      if (active?.client !== client) return { status: 'signedOut' }
      return {
        status: 'signedIn', me: panelData(me), conversations: panelData(conversations.map(summary)),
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
    stop()
    serverUrl = ''
    post({ event: 'signedOut', data: null })
    void change(restore).then(() => post({ event: 'reload', data: null }), () => {})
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

  handle('chat.listContacts', contacts)
  handle('chat.searchUsers', async (c, { q }) => panelData(await c.searchUsers(q)))
  handle('chat.sendFriendRequest', async (c, { userId, greeting }) => panelData(await c.sendFriendRequest(userId, greeting)))
  handle('chat.respondFriendRequest', async (c, { id, accept }) => panelData(await c.respondFriendRequest(id, accept)))
  handle('chat.removeFriend', async (c, { userId }) => { await c.removeFriend(userId); return null })
  handle('chat.openDM', async (c, { peerId }) => panelData(await c.createDM(peerId)))
  handle('chat.createGroup', async (c, { title, memberIds }) => panelData(await c.createGroup(title, memberIds)))
  handle('chat.addGroupMembers', async (c, { convId, memberIds }) => panelData(await c.addGroupMembers(convId, memberIds)))
  handle('chat.listMessages', async (c, { convId, ...query }) =>
    fitPage(await c.listMessages(convId, query), query.afterSeq !== undefined))
  handle('chat.sendMessage', async (c, { convId, payload }) => panelData(await c.sendMessage(convId, payload)))
  handle('chat.recallMessage', async (c, { convId, msgId }) => panelData(await c.recallMessage(convId, msgId)))
  handle('chat.markRead', (c, { convId, seq }) => c.markRead(convId, seq))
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

  return () => { stopped = true; stop() }
}
