import assert from 'node:assert/strict'
import { mockHost, mountWorker, test } from 'orca/testing'
import { startChatWorker } from './chat-worker.ts'
import { PuresoftUserClient, type UserClientOptions } from './sdk/user.ts'
import { DEFAULT_SERVER } from './sdk/http.ts'
import { imageChunk, imageDownloadChunk, uploadLimit, type ImagePart } from './chat-protocol.ts'
import type { Friend, Message, Sticker } from './sdk/types.ts'

const credentials = { accessToken: 'jwt-test', refreshToken: 'psr_test', serverUrl: DEFAULT_SERVER }
const tokens = { access_token: credentials.accessToken, refresh_token: credentials.refreshToken, expires_in: 3600 }
const me = { id: 'self', username: 'alice', display_name: 'Alice', key_hint: 'private' }
const conversation = { id: 'c', title: 'Group', type: 'group', members: [], last_message: null, last_seq: 0, last_read_seq: 0, unread_count: 0 }
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(imageDownloadChunk)])
const clip = Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.alloc(600 * 1024, 9)])
const incoming = [{ id: 'request', status: 'pending' }, { id: 'old', status: 'accepted' }]

async function setup(saved = '', revoked = false, fail = false, options: {
  storage?: Record<string, unknown>; history?: Message[]; serverUrl?: string; broken?: boolean; friends?: Friend[]
} = {}) {
  const host = mockHost({
    storage: JSON.parse(JSON.stringify(options.storage ?? {})),
    settings: { serverUrl: options.serverUrl ?? DEFAULT_SERVER },
    secrets: saved ? { userSession: saved } : {}, results: {
      ...(options.broken && {
        'storage.set'() { throw Error('quota') }, 'storage.get'() { throw Error('disabled') },
        'storage.delete'() { throw Error('disabled') },
      }),
      'workspace.readContext': { displayName: 'Repo', branch: 'feature', terminals: [{ id: 'hidden' }] },
    },
  })
  const sockets: Array<{
    url: string; readyState: number; closed: boolean; close(): void
    onmessage: (event: { data: string }) => void
  }> = []
  const sent: unknown[] = []
  const collections = new Map<string, Sticker[]>()
  const calls: Array<{ path: string; method?: string; body: unknown; bearer: string | null }> = []
  function createClient(config: UserClientOptions) {
    return new PuresoftUserClient({
      ...config,
      socketFactory(url) {
        const socket = {
          url, readyState: 1, closed: false, send(value: string) { sent.push(JSON.parse(value)) },
          close() { this.closed = true }, onmessage(_event: { data: string }) {},
        }
        sockets.push(socket)
        return socket as unknown as WebSocket
      },
      async fetch(url, init = {}) {
        const path = String(url).replace((options.serverUrl ?? DEFAULT_SERVER) + '/api/v1', '')
        const bearer = new Headers(init.headers).get('authorization')
        const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body
        calls.push({ path, method: init.method, body, bearer })
        if (fail && (path.endsWith('/put') || path.endsWith('/messages'))) {
          return Response.json({ error: {
            code: 'psc_fake', message: 'tok_private https://storage.invalid/put?X-Goog-Signature=secret',
          } }, { status: 403 })
        }
        if (path === '/auth/login-key') return Response.json({ ...tokens, user: me })
        if (path === '/auth/logout') return new Response(null, { status: 204 })
        if (bearer === 'Bearer expired' || (path === '/auth/refresh' && revoked)) {
          return Response.json({ error: { code: 'SESSION_REVOKED' } }, { status: 401 })
        }
        if (path === '/auth/refresh') return Response.json(tokens)
        if (path === '/me') return Response.json({ user: me })
        if (path === '/friends') return Response.json({ friends: options.friends ?? [{ user_id: 'human', type: 'human' }] })
        if (path.startsWith('/users/search?')) return Response.json({ users: [me] })
        if (path === '/friends/requests' && init.method === 'GET') return Response.json({ incoming, outgoing: [] })
        if (path.startsWith('/friends/requests')) return Response.json({ request: incoming[0] })
        if (path === '/friends/human') return new Response(null, { status: 204 })
        if (path.startsWith('/stickers')) {
          if (!bearer) return Response.json({}, { status: 401 })
          const stickers = collections.get(bearer) ?? []
          if (path === '/stickers' && init.method === 'GET') return Response.json({ stickers })
          if (path === '/stickers' && init.method === 'POST') {
            const id = body.media_id
            const found = stickers.find(s => s.media_id === id)
            if (found) return Response.json({ sticker: found, already_exists: true })
            const media = { id, kind: id === 'p' ? 'sticker' : 'image', url: 'private', thumbnail_url: 'private' }
            const sticker = { id: 's-' + id, media_id: id, label: body.label ?? '', created_at: 'now', media } as Sticker
            collections.set(bearer, [sticker, ...stickers])
            return Response.json({ sticker, already_exists: false }, { status: 201 })
          }
          if (init.method === 'DELETE' && stickers.some(s => path === '/stickers/' + s.id)) {
            collections.set(bearer, stickers.filter(s => path !== '/stickers/' + s.id))
            return new Response(null, { status: 204 })
          }
          return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 })
        }
        if (path === '/bots') return Response.json({ bots: [
          { user_id: 'bot', enabled: true, webhook_url: 'private' }, { user_id: 'off', enabled: false },
        ] })
        if (path === '/conversations') return Response.json({ conversations: [{
          ...conversation, last_seq: options.history?.at(-1)?.seq ?? 0, last_message: options.history?.at(-1) ?? null,
        }] })
        if (path === '/conversations/group' || path === '/conversations/dm') return Response.json({ conversation })
        if (path.endsWith('/members')) return Response.json({ members: [] })
        if (path.includes('/messages?')) {
          const q = new URL(String(url)).searchParams
          const count = Number(q.get('limit') ?? 50)
          const rows = (options.history ?? []).filter(m => m.seq > Number(q.get('after_seq')) &&
            (!q.has('before_seq') || m.seq < Number(q.get('before_seq'))))
          return Response.json({ messages: q.has('after_seq') ? rows.slice(0, count) : rows.slice(-count), has_more: rows.length > count })
        }
        if (path.endsWith('/messages') || path.endsWith('/recall')) return Response.json({ message: { id: 'msg', ...body } })
        if (path.endsWith('/read')) return Response.json({ ...body, conversation_id: 'c', unread_count: 0 })
        if (path === '/media/presign') return Response.json({
          media_id: 'p', upload_url: 'https://storage.googleapis.com/put', upload_headers: { authorization: 'bad' },
        })
        if (path.endsWith('/complete')) return Response.json({ media: { id: 'p' } })
        if (path === '/media/clip/url') return Response.json({ url: 'https://storage.googleapis.com/clip' })
        if (path === 'https://storage.googleapis.com/clip') return new Response(clip)
        if (path.endsWith('/url')) return Response.json({ url: 'https://storage.googleapis.com/get' })
        if (path.endsWith('/get')) return new Response(png)
        if (path.endsWith('/put')) return new Response(null)
        throw new Error('Unexpected request')
      },
    })
  }
  let stop: ReturnType<typeof startChatWorker>
  const worker = await mountWorker({
    default(orca) { stop = startChatWorker(orca, createClient) },
    deactivate() { return stop() },
  }, { host })
  function emit(event: string, data: unknown) {
    sockets.at(-1)!.onmessage({ data: JSON.stringify({ event, data }) })
  }
  return { worker, host, calls, sockets, sent, emit }
}

const login = { accessKey: 'psc_fake' }
const saved = JSON.stringify(credentials)

test('chat starts signed out, keeps key and tokens out of posts, logs and storage, logs out', async () => {
  const { worker, calls, host, sockets } = await setup()
  try {
    assert.deepEqual(await worker.request('chat.getBootstrap'), { status: 'signedOut' })
    await assert.rejects(worker.request('chat.listContacts'))
    await assert.rejects(worker.request('chat.loginKey', { accessKey: 'wrong' }))
    assert.equal(calls.length, 0)
    const result = await worker.request('chat.loginKey', login)
    assert.equal(result.status, 'signedIn')
    if (result.status !== 'signedIn') return
    assert.equal(result.pendingCount, 1)
    assert.equal(result.bots[0].user_id, 'bot')
    assert.equal(result.bots.length, 1)
    assert.equal(result.friends[0].user_id, 'human')
    assert.equal(result.me.id, 'self')
    assert.deepEqual(JSON.parse(String(host.data().secrets.userSession)), { ...credentials, userId: me.id })
    assert.match(sockets[0].url, /\/chat\/v1\/ws\?token=jwt-test$/)
    assert.doesNotMatch(JSON.stringify([result, worker.posts, worker.logs, host.data().storage]),
      /private|jwt-test|psr_test|psc_fake/)
    assert.equal(await worker.request('chat.getWorkspaceContext'), 'Repo / feature')
    await worker.request('chat.logout')
    assert.ok(sockets[0].closed)
    assert.deepEqual(host.data().secrets, {})
    assert.deepEqual(await worker.request('chat.getBootstrap'), { status: 'signedOut' })
    assert.deepEqual(worker.refusals, [])
  } finally { await worker.deactivate() }
})

test('restores the bound server only, single-flight rotation persists, revoked refresh signs out', async () => {
  const expired = JSON.stringify({ ...credentials, accessToken: 'expired' })
  for (const [value, status] of [
    [expired, 'signedIn'], [expired, 'revoked'],
    [JSON.stringify({ ...credentials, serverUrl: 'https://other.invalid' }), 'mismatch'],
  ] as const) {
    const { worker, host, sockets, calls } = await setup(value, status === 'revoked')
    try {
      const data = await worker.request('chat.getBootstrap')
      assert.equal(data.status, status === 'signedIn' ? 'signedIn' : 'signedOut')
      assert.equal(calls.filter(c => c.path === '/auth/refresh').length, status === 'mismatch' ? 0 : 1)
      if (status === 'signedIn') assert.deepEqual(JSON.parse(String(host.data().secrets.userSession)), { ...credentials, userId: me.id })
      if (status === 'revoked') assert.deepEqual(host.data().secrets, {})
      if (status === 'mismatch') { assert.equal(calls.length, 0); assert.equal(sockets.length, 0) }
    } finally { await worker.deactivate() }
    assert.ok(sockets.every(s => s.closed))
  }
})

test('pushes user events, handles history, sends, groups, reads and stops relaying after logout', async () => {
  const { worker, emit, calls, sent } = await setup(saved)
  try {
    await worker.request('chat.getBootstrap')
    emit('connected', { user_id: me.id })
    for (const event of ['message.new', 'message.update', 'message.recall', 'read_receipt', 'typing', 'presence',
      'friend.request', 'friend.accepted', 'friend.rejected', 'friend.removed', 'conversation.updated']) {
      emit(event, { conversation, user_id: 'u', friend: {}, request: {}, message_id: 'm', message: { id: 'm' } })
      assert.deepEqual(worker.posts.at(-1)?.event, 'chat')
      assert.equal((worker.posts.at(-1)?.payload as { event: string }).event, event)
    }
    await worker.request('chat.sendTyping', { convId: 'c', isTyping: true })
    assert.deepEqual(sent, [{ op: 'typing', conversation_id: 'c', is_typing: true }])
    await worker.request('chat.openDM', { peerId: 'bot' })
    await worker.request('chat.createGroup', { title: 'group', memberIds: ['human', 'bot'] })
    await worker.request('chat.addGroupMembers', { convId: 'c', memberIds: ['bot'] })
    await worker.request('chat.listMessages', { convId: 'c', beforeSeq: 10 })
    await worker.request('chat.listMessages', { convId: 'c', afterSeq: 10, limit: 100 })
    const msg = await worker.request('chat.sendMessage', { convId: 'c', payload: { content: 'hi' } })
    assert.equal(msg.content, 'hi')
    await worker.request('chat.recallMessage', { convId: 'c', msgId: msg.id })
    await worker.request('chat.markRead', { convId: 'c', seq: 1 })
    assert.deepEqual(calls.slice(-5).map(c => c.path), [
      '/conversations/c/messages?before_seq=10', '/conversations/c/messages?after_seq=10&limit=100',
      '/conversations/c/messages', '/conversations/c/messages/msg/recall', '/conversations/c/read',
    ])
    await worker.request('chat.logout')
    const count = worker.posts.length
    emit('message.new', { message: { id: 'm' } })
    assert.equal(worker.posts.length, count)
    assert.deepEqual(worker.refusals, [])
  } finally { await worker.deactivate() }
})

test('chunked image uploads, bounded data URLs and session cache never pass GCS bearer headers', async () => {
  const { worker, calls } = await setup(saved)
  try {
    await worker.request('chat.getBootstrap')
    const part: ImagePart = {
      convId: 'c', mimeType: 'image/png', filename: 'shot.png', offset: 0,
      data: png.subarray(0, 12000).toString('base64'), uploadId: 'upload', final: false,
    }
    await assert.rejects(worker.request('chat.uploadImage', { ...part, mimeType: 'image/svg+xml' }))
    await assert.rejects(worker.request('chat.uploadImage', { ...part, offset: 1 }))
    assert.equal(await worker.request('chat.uploadImage', part), null)
    let message
    const step = imageChunk * 3 / 4
    for (let offset = 12000; offset < png.length; offset += step) {
      message = await worker.request('chat.uploadImage', {
        ...part, offset, final: offset + step >= png.length, data: png.subarray(offset, offset + step).toString('base64'),
      })
    }
    assert.equal(message?.type, 'image')
    assert.deepEqual(calls.at(-1)?.body, { type: 'image', client_msg_id: part.uploadId, media_ids: ['p'] })
    assert.deepEqual(calls.find(c => c.method === 'PUT')?.body, png)
    const first = await worker.request('chat.getImageData', { mediaId: 'p' })
    const second = await worker.request('chat.getImageData', { mediaId: 'p', offset: first.data.length })
    assert.equal(first.data + second.data, 'data:image/png;base64,' + png.toString('base64'))
    assert.deepEqual(calls.filter(c => c.path.includes('storage.googleapis.com')).map(c => c.bearer), [null, null])
    const data = 'A'.repeat(imageChunk)
    let offset = 0
    for (; offset + step <= uploadLimit; offset += step) {
      await worker.request('chat.uploadImage', { ...part, data, offset })
    }
    await assert.rejects(worker.request('chat.uploadImage', { ...part, data, offset, final: true }))
    assert.equal(calls.filter(c => c.method === 'PUT').length, 1)
  } finally { await worker.deactivate() }
})

test('video preview chunks fit the RPC budget, renew signed URLs and are discarded after playback', async () => {
  const { worker, calls } = await setup(saved)
  try {
    await worker.request('chat.getBootstrap')
    const get = (offset: number) => worker.request('chat.getVideoData', { mediaId: 'clip', offset })
    await assert.rejects(get(-1))
    await assert.rejects(get(5))
    for (let i = 0; i < 2; i++) {
      const first = await get(0)
      const part = Buffer.from(first.data, 'base64')
      assert.equal(first.total, clip.length)
      assert.ok(part.length < clip.length && Buffer.byteLength(JSON.stringify(first)) < 1024 * 1024)
      const last = await get(part.length)
      assert.deepEqual(Buffer.concat([part, Buffer.from(last.data, 'base64')]), clip)
      await assert.rejects(get(part.length))
    }
    assert.equal(calls.filter(c => c.path === '/media/clip/url').length, 2)
    assert.deepEqual(calls.filter(c => c.path.endsWith('/clip')).map(c => c.bearer), [null, null])
  } finally { await worker.deactivate() }
})

test('draft uploads return media IDs without posting until the single captioned reply', async () => {
  const { worker, calls } = await setup(saved)
  try {
    await worker.request('chat.getBootstrap')
    const part = {
      convId: 'c', mimeType: 'image/png', filename: 'shot.png', offset: 0,
      data: png.subarray(0, 12000).toString('base64'), uploadId: 'draft', final: true,
    }
    await assert.rejects(worker.request('chat.uploadAttachment', { ...part, mimeType: 'image/jpeg' }))
    await assert.rejects(worker.request('chat.uploadAttachment', { clipboardId: '/etc/not-an-image.png' }))
    const id = await worker.request('chat.uploadAttachment', part)
    assert.equal(id, 'p')
    const messages = () => calls.filter(c => c.path.endsWith('/messages'))
    assert.equal(messages().length, 0)
    const payload = { type: 'image' as const, media_ids: [id], content: '配文', reply_to_id: 'm1', client_msg_id: 'draft' }
    await worker.request('chat.sendMessage', { convId: 'c', payload })
    assert.deepEqual(messages().map(c => c.body), [payload])
    await worker.request('chat.logout')
    await assert.rejects(worker.request('chat.readClipboardImages', { limit: 1 }))
  } finally { await worker.deactivate() }
})

test('sticker RPCs upload then collect, save received images without reupload, send, delete and isolate logins', async () => {
  const { worker, calls, host } = await setup(JSON.stringify({ ...credentials, accessToken: 'alice' }))
  try {
    assert.deepEqual(await worker.request('chat.listStickers'), [])
    const original = await worker.request('chat.saveSticker', { mediaId: 'received', label: '点赞' })
    assert.deepEqual(calls.at(-1)?.body, { media_id: 'received', label: '点赞' })
    assert.equal(original.already_exists, false)
    assert.equal(original.sticker.media.url, '')
    assert.equal(original.sticker.media.thumbnail_url, null)
    const duplicate = await worker.request('chat.saveSticker', { mediaId: 'received' })
    assert.deepEqual(duplicate, { sticker: original.sticker, already_exists: true })
    assert.equal(calls.filter(c => c.method === 'PUT').length, 0)

    const part = { convId: 'c', uploadId: 'up', filename: 'hi.png', mimeType: 'image/png' }
    const bytes = png.subarray(0, 50000)
    assert.equal(await worker.request('chat.uploadSticker', {
      ...part, offset: 0, data: bytes.subarray(0, 40000).toString('base64'), final: false,
    }), null)
    const created = await worker.request('chat.uploadSticker', {
      ...part, offset: 40000, data: bytes.subarray(40000).toString('base64'), final: true,
    })
    assert.ok(created)
    assert.equal(created.media.url, '')
    assert.deepEqual(calls.slice(-4).map(c => [c.method, c.path, c.body, c.bearer]), [
      ['POST', '/media/presign', { kind: 'sticker', filename: 'hi.png', mime_type: 'image/png', size_bytes: 50000 }, 'Bearer alice'],
      ['PUT', 'https://storage.googleapis.com/put', bytes, null],
      ['POST', '/media/p/complete', {}, 'Bearer alice'],
      ['POST', '/stickers', { media_id: 'p' }, 'Bearer alice'],
    ])
    assert.deepEqual(await worker.request('chat.listStickers'), [created, original.sticker])
    const payload = { type: 'sticker' as const, media_ids: [created.media_id], client_msg_id: 'smile' }
    const message = await worker.request('chat.sendMessage', { convId: 'c', payload })
    assert.equal(message.type, 'sticker')
    assert.deepEqual(calls.at(-1)?.body, payload)
    assert.match((await worker.request('chat.getImageData', { mediaId: created.media_id })).data, /^data:image\/png;/)
    assert.equal(await worker.request('chat.deleteSticker', { stickerId: created.id }), null)
    assert.equal(calls.at(-1)?.path, '/stickers/s-p')
    assert.deepEqual(await worker.request('chat.listStickers'), [original.sticker])
    await worker.request('chat.logout')
    await assert.rejects(worker.request('chat.listStickers'))
    await assert.rejects(worker.request('chat.saveSticker', { mediaId: 'p' }))
    await assert.rejects(worker.request('chat.uploadSticker', { clipboardId: 'p' }))
    await assert.rejects(worker.request('chat.deleteSticker', { stickerId: 's-received' }))
    await worker.request('chat.loginKey', login)
    assert.deepEqual(await worker.request('chat.listStickers'), [])
    await assert.rejects(worker.request('chat.deleteSticker', { stickerId: original.sticker.id }))
    await worker.request('chat.getImageData', { mediaId: 'p' })
    assert.deepEqual(calls.filter(c => c.path === '/media/p/url').map(c => c.bearer), ['Bearer alice', 'Bearer jwt-test'])
    assert.deepEqual(host.data().storage, {})
    assert.doesNotMatch(JSON.stringify([worker.logs, worker.posts]), /private|alice|点赞/)
  } finally { await worker.deactivate() }
})

test('chat contact actions use the user client', async () => {
  const { worker, calls } = await setup(saved)
  try {
    const contacts = await worker.request('chat.listContacts')
    assert.equal(contacts.incoming.length, 2)
    const hits = await worker.request('chat.searchUsers', { q: 'a b' })
    assert.equal(hits[0].key_hint, undefined)
    await worker.request('chat.sendFriendRequest', { userId: 'human', greeting: 'hi' })
    await worker.request('chat.respondFriendRequest', { id: 'request', accept: true })
    await worker.request('chat.removeFriend', { userId: 'human' })
    assert.deepEqual(calls.slice(-4).map(c => [c.method, c.path, c.body]), [
      ['GET', '/users/search?q=a+b', undefined],
      ['POST', '/friends/requests', { target_user_id: 'human', greeting: 'hi' }],
      ['POST', '/friends/requests/request/respond', { action: 'accept' }],
      ['DELETE', '/friends/human', undefined],
    ])
    assert.deepEqual(worker.refusals, [])
  } finally { await worker.deactivate() }
})

test('stream bursts preserve the first and final edit and never resurrect a recalled bubble', async () => {
  const { worker, emit } = await setup(saved)
  try {
    await worker.request('chat.getBootstrap')
    function edit(id: string, content: string, status = 'streaming') {
      emit('message.update', { conversation_id: 'c', message: { id, status, content } })
    }
    edit('m', 'first')
    edit('m', 'draft')
    edit('another', 'secret draft')
    edit('m', 'final', 'normal')
    emit('message.recall', { message_id: 'another', conversation_id: 'c' })
    await new Promise(resolve => setTimeout(resolve, 115))
    const posts = JSON.stringify(worker.posts)
    assert.match(posts, /first/)
    assert.match(posts, /final/)
    assert.doesNotMatch(posts, /draft/)
  } finally { await worker.deactivate() }
})

test('image RPC failures log the step and safe reason without secrets, URLs, upload data or captions', async () => {
  const { worker } = await setup(saved, false, true)
  try {
    await worker.request('chat.getBootstrap')
    await assert.rejects(worker.request('chat.uploadAttachment', { clipboardId: 'tok_private' }))
    const part = {
      convId: 'c', mimeType: 'image/png', filename: 'private.png', offset: 0,
      data: png.subarray(0, 12000).toString('base64'), uploadId: 'draft', final: true,
    }
    await assert.rejects(worker.request('chat.uploadAttachment', { ...part, offset: -1 }))
    await assert.rejects(worker.request('chat.uploadAttachment', part))
    await assert.rejects(worker.request('chat.sendMessage', {
      convId: 'c', payload: { type: 'image', media_ids: ['p'], content: '机密配文' },
    }))
    const logs = worker.logs.join('\n')
    assert.match(logs, /chat.uploadAttachment · 剪贴板 · 请重新粘贴图片/)
    assert.match(logs, /chat.uploadAttachment · 分片 · 无效图片/)
    assert.match(logs, /chat.uploadAttachment · 分片 · HTTP 403 · 存储服务异常/)
    assert.match(logs, /chat.sendMessage · HTTP 403/)
    assert.doesNotMatch(logs, /private|psc_|tok_|psr_|jwt-|http[s]?:|Signature|secret|机密配文|iVBOR/)
  } finally { await worker.deactivate() }
})

const stamp = '2026-12-15T00:00:00Z'
const historyRow = (seq: number, values: Partial<Message> = {}): Message => ({
  id: 'm' + seq, conversation_id: 'c', seq, type: 'text', content: '消息' + seq,
  sender_id: 'other', sender: { ...me, id: 'other', type: 'human', avatar_url: 'private' },
  media: [], client_msg_id: '', reply_to: null, reply_to_id: null,
  status: 'normal', created_at: stamp, updated_at: stamp, ...values,
})

const profile = { username: 'bob', type: 'human', display_name: 'Bob', avatar_url: 'https://private/avatar' } as const
const friend: Friend = { ...profile, user_id: 'other', remark: '', bio: 'Hello', online: true, created_at: stamp }
const bob = { ...profile, id: friend.user_id, bio: friend.bio }
const dmMessage = (seq: number, display_name: string) => historyRow(seq, {
  conversation_id: 'dm', sender: { ...bob, display_name },
})

async function profileWorker(remark = '') {
  const mock = await setup(saved, false, false, { friends: [{ ...friend, remark }] })
  await mock.worker.request('chat.getBootstrap')
  const members = [{ ...me, user_id: me.id }, { ...profile, user_id: bob.id }]
  mock.emit('conversation.updated', { conversation: { ...conversation, members } })
  mock.emit('conversation.updated', { conversation: {
    ...conversation, id: 'dm', type: 'dm', title: remark || bob.display_name, members,
  } })
  await mock.worker.request('chat.cachedMessages', { convId: 'dm' })
  return mock
}

test('user.updated renames self, members, previews and cached senders across rooms without exposing avatars', async () => {
  const { emit, worker, host } = await profileWorker()
  try {
    emit('message.new', { message: historyRow(1, { sender: bob }) })
    emit('message.new', { message: dmMessage(1, 'Bob') })
    emit('user.updated', { user: { ...bob, display_name: 'Robert' } })
    assert.deepEqual(worker.posts.at(-1)?.payload, {
      event: 'user.updated', data: { user: { ...bob, avatar_url: null, display_name: 'Robert' } },
    })
    emit('user.updated', { user: { ...bob, id: me.id, username: me.username, display_name: 'Alicia' } })
    const cached = await worker.request('chat.getCachedBootstrap')
    assert.equal(cached?.me.display_name, 'Alicia')
    assert.deepEqual(cached?.conversations.map(r => r.title), ['Robert', 'Group'])
    for (const room of cached!.conversations) {
      assert.deepEqual(room.members.map(m => m.display_name), ['Alicia', 'Robert'])
      assert.equal(room.last_message?.sender.display_name, 'Robert')
      const page = await worker.request('chat.cachedMessages', { convId: room.id })
      assert.equal(page.messages[0].sender.display_name, 'Robert')
    }
  } finally { await worker.deactivate() }
  const { storage, secrets } = host.data()
  assert.doesNotMatch(JSON.stringify(storage), /private|avatar_url|key_hint/)
  const restored = await setup(String(secrets.userSession), false, false, { storage })
  try {
    const cached = await restored.worker.request('chat.getCachedBootstrap')
    assert.equal(cached?.me.display_name, 'Alicia')
    assert.equal(cached?.conversations[0].title, 'Robert')
    assert.equal(cached?.page?.messages[0].sender.display_name, 'Robert')
  } finally { await restored.worker.deactivate() }
})

test('friend.updated sets a trimmed DM remark, keeps it through renames, and clears it back to the nickname', async () => {
  const { emit, worker, host } = await profileWorker()
  try {
    emit('friend.updated', { friend: { ...friend, remark: '  Work  ' } })
    assert.deepEqual(worker.posts.at(-1)?.payload, {
      event: 'friend.updated', data: { friend: { ...friend, remark: '  Work  ', avatar_url: null } },
    })
    emit('user.updated', { user: { ...bob, display_name: 'Robert' } })
    emit('message.new', { message: dmMessage(1, 'Rob') })
    const cached = await worker.request('chat.getCachedBootstrap')
    assert.deepEqual(cached?.conversations.map(r => r.title), ['Work', 'Group'])
    assert.equal(cached?.conversations[0].members[1].display_name, 'Rob')
    emit('friend.updated', { friend: { ...friend, display_name: 'Rob', remark: '  ' } })
    assert.equal((await worker.request('chat.getCachedBootstrap'))?.conversations[0].title, 'Rob')
  } finally { await worker.deactivate() }
  assert.match(JSON.stringify(host.data().storage), /"title":"Rob"/)
})

test('message.new backfills DM and group names without overwriting an existing remark or using stale edits', async () => {
  for (const remark of ['', 'Bob']) {
    const { emit, worker, host } = await profileWorker(remark)
    try {
      emit('message.new', { message: historyRow(1, { sender: { ...bob, display_name: 'Robert' } }) })
      emit('message.new', { message: dmMessage(1, 'Robert') })
      emit('message.update', { message: dmMessage(1, 'Old') })
      emit('message.new', { message: historyRow(2, {
        conversation_id: 'dm', sender_id: me.id, sender: { ...profile, ...me },
      }) })
      const cached = await worker.request('chat.getCachedBootstrap')
      assert.deepEqual(cached?.conversations.map(r => r.title), [remark || 'Robert', 'Group'])
      assert.deepEqual(cached?.conversations.map(r => r.members[1].display_name), ['Robert', 'Robert'])
    } finally { await worker.deactivate() }
    assert.match(JSON.stringify(host.data().storage), /"display_name":"Robert"/)
  }
})

async function primeCache() {
  const first = await setup(saved)
  try {
    await first.worker.request('chat.getBootstrap')
    await first.worker.request('chat.cachedMessages', { convId: 'c' })
    for (let seq = 1; seq <= 70; seq++) {
      const message = {
        ...historyRow(seq), accessToken: 'jwt-test', refresh_token: 'psr_test', password: 'private', personalKey: 'psc_fake',
        media: [{ id: 'p', kind: 'image', url: 'https://private', thumbnail_url: 'private' }],
      }
      first.emit('message.new', { conversation_id: 'c', message })
    }
    first.emit('message.recall', { conversation_id: 'c', message_id: 'm59', seq: 59 })
    assert.equal(first.host.callsOf('storage.set').length, 0)
  } finally { await first.worker.deactivate() }
  assert.deepEqual(first.worker.refusals, [])
  assert.equal(first.host.callsOf('storage.set').length, 1)
  const { storage, secrets } = first.host.data()
  assert.doesNotMatch(JSON.stringify(storage), /jwt-test|psr_test|private|psc_fake|accessToken|personalKey|消息59/)
  return { storage, session: String(secrets.userSession) }
}

test('worker reload serves 50 ordered messages without HTTP, then reconciles deltas, edits and offline recalls', async () => {
  const { storage, session } = await primeCache()
  const history = Array.from({ length: 72 }, (_, i) => historyRow(i + 1))
  history[29] = historyRow(30, { status: 'recalled', content: '' })
  history[30] = historyRow(31, { content: 'edited' })
  const { worker, calls, host, emit } = await setup(session, false, false, { storage, history })
  try {
    const cached = await worker.request('chat.getCachedBootstrap')
    assert.equal(cached?.selected, 'c')
    assert.equal(cached?.page?.messages.length, 50)
    assert.equal(cached?.conversations[0].last_seq, 70)
    const page = await worker.request('chat.cachedMessages', { convId: 'c' })
    assert.equal(page.has_more, true)
    assert.deepEqual(page.messages.map(m => m.seq), Array.from({ length: 50 }, (_, i) => i + 21))
    assert.equal(page.messages.find(m => m.seq === 59)?.status, 'recalled')
    assert.equal(calls.length, 0)
    await worker.request('chat.getBootstrap')
    const next = await worker.request('chat.syncRoom', { convId: 'c', cursor: 70 })
    assert.equal(next.messages.at(-1)?.seq, 72)
    assert.equal(next.messages.find(m => m.seq === 30)?.status, 'recalled')
    assert.equal(next.messages.find(m => m.seq === 31)?.content, 'edited')
    assert.equal(next.messages.find(m => m.seq === 59)?.status, 'recalled')
    assert.deepEqual(calls.slice(-2).map(c => c.path), [
      '/conversations/c/messages?after_seq=70&limit=100', '/conversations/c/messages?before_seq=71&limit=50',
    ])
    const older = await worker.request('chat.listMessages', { convId: 'c', beforeSeq: 21, limit: 50 })
    assert.equal(older.messages.length, 20)
    assert.equal((await worker.request('chat.cachedMessages', { convId: 'c' })).messages[0].seq, 23)
    await worker.request('chat.getImageData', { mediaId: 'p' })
    assert.equal(calls.at(-2)?.path, '/media/p/url')
    emit('message.new', { message: historyRow(73) })
    await worker.request('chat.logout')
    assert.deepEqual(host.data().storage, {})
    assert.equal(await worker.request('chat.getCachedBootstrap'), null)
  } finally { await worker.deactivate() }
  assert.deepEqual(host.data().storage, {})
})

test('worker uses a fresh latest window after a long absence and drops departed rooms', async () => {
  const { storage, session } = await primeCache()
  const history = Array.from({ length: 180 }, (_, i) => historyRow(i + 1))
  const { worker, calls, emit } = await setup(session, false, false, { storage, history })
  try {
    await worker.request('chat.getBootstrap')
    const page = await worker.request('chat.syncRoom', { convId: 'c', cursor: 70 })
    assert.equal(page.messages[0].seq, 131)
    assert.equal(page.has_more, true)
    assert.equal(calls.at(-1)?.path, '/conversations/c/messages?limit=50')
    const next = await worker.request('chat.cachedMessages', { convId: 'c' })
    assert.equal(next.messages.at(-1)?.seq, 180)
    assert.equal(next.messages.length, 50)
    emit('conversation.updated', { conversation: { ...conversation, id: 'left' } })
    emit('message.new', { message: historyRow(1, { conversation_id: 'left' }) })
    assert.equal((await worker.request('chat.cachedMessages', { convId: 'left' })).messages.length, 1)
    await worker.request('chat.getBootstrap')
    assert.equal((await worker.request('chat.cachedMessages', { convId: 'left' })).messages.length, 0)
  } finally { await worker.deactivate() }
})

test('worker requires the same keychain account and server, clears on revocation and tolerates storage errors', async () => {
  const { storage, session } = await primeCache()
  const bound = JSON.parse(session)
  const serverUrl = 'https://other.invalid'
  for (const [secret, options] of [
    [{ ...bound, userId: 'other' }, { storage }],
    [{ ...bound, serverUrl }, { storage, serverUrl }],
    [bound, { storage, broken: true }],
    [bound, { storage: { [Object.keys(storage)[0]]: { version: 1, me, rooms: [null] } } }],
  ] as const) {
    const { worker } = await setup(JSON.stringify(secret), false, false, options)
    try {
      assert.equal(await worker.request('chat.getCachedBootstrap'), null)
      assert.equal((await worker.request('chat.getBootstrap')).status, 'signedIn')
      await worker.request('chat.logout')
    } finally { await worker.deactivate() }
  }
  for (const change of [true, false]) {
    const { worker, host } = await setup(JSON.stringify({ ...bound, accessToken: 'expired' }), true,
      false, { storage, serverUrl: change ? serverUrl : DEFAULT_SERVER })
    try {
      assert.equal((await worker.request('chat.getBootstrap')).status, 'signedOut')
      assert.deepEqual(host.data().storage, {})
    } finally { await worker.deactivate() }
  }
})
