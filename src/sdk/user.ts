import { randomUUID } from 'node:crypto'
import { Http, PuresoftError, segment, serverBase } from './http.ts'
import { ChatSocket, type SocketOptions } from './socket.ts'
import type {
  AuthTokens, BotDetail, ConversationMember, ConversationSummary, Friend, FriendRequests, FriendResponse,
  LoginResult, MediaInput, MediaObject, MediaUrl, Message, MessagePage, MessageQuery, PresignedMedia,
  PresignRequest, ReadResult, SaveStickerResponse, Sticker, User, UserEvents, UserMessage, UserSession,
} from './types.ts'

export interface UserClientOptions extends SocketOptions, Partial<UserSession> {
  baseUrl?: string
  fetch?: typeof fetch
  signal?: AbortSignal
  onSessionChange?: (session: UserSession | null) => void | Promise<void>
}

const api = '/api/v1'
const conversation = (id: string) => '/conversations/' + segment(id)
const unauthorized = () => new PuresoftError(401, 'UNAUTHORIZED', 'No active session')

// The value is a required field on the event data. Unknown future events are ignored.
const eventFields = {
  connected: 'user_id', 'message.new': 'message', 'message.update': 'message', 'message.recall': 'message_id',
  'conversation.updated': 'conversation', typing: 'user_id', read_receipt: 'user_id', presence: 'user_id',
  'user.updated': 'user', 'friend.updated': 'friend',
  'friend.request': 'request', 'friend.accepted': 'friend', 'friend.rejected': 'request',
  'friend.removed': 'user_id', error: 'code',
} as const satisfies { [K in Exclude<keyof UserEvents, 'state'>]: keyof UserEvents[K] }

export class PuresoftUserClient extends ChatSocket<UserEvents> {
  readonly #http: Http
  readonly #onSessionChange?: UserClientOptions['onSessionChange']
  #session?: UserSession
  #refreshing?: Promise<AuthTokens>
  #generation = 0

  constructor(options: UserClientOptions = {}) {
    super(options)
    this.#http = new Http(serverBase(options.baseUrl), options)
    this.#onSessionChange = options.onSessionChange
    if (options.accessToken) {
      this.#session = { accessToken: options.accessToken, refreshToken: options.refreshToken ?? '' }
    }
  }

  async #save(tokens: AuthTokens, generation: number) {
    if (this.#generation !== generation) throw unauthorized()
    if (!tokens.access_token || !tokens.refresh_token) throw new Error('Invalid session response')
    this.#session = { accessToken: tokens.access_token, refreshToken: tokens.refresh_token }
    await this.#onSessionChange?.({ ...this.#session })
  }

  async #clear() {
    ++this.#generation
    this.#session = undefined
    this.#refreshing = undefined
    this.disconnect()
    await this.#onSessionChange?.(null)
  }

  async loginWithKey(accessKey: string, deviceName = 'Puresoft Chat', platform: 'web' | 'cli' | 'macos' = 'cli') {
    const generation = this.#generation
    const result = await this.#http.request<LoginResult>(api + '/auth/login-key', undefined, 'POST', {
      access_key: accessKey.trim(), device_name: deviceName, platform,
    })
    if (generation !== this.#generation) throw unauthorized()
    this.disconnect()
    this.#refreshing = undefined
    await this.#save(result, ++this.#generation)
    return result
  }

  refresh(refreshToken = this.#session?.refreshToken): Promise<AuthTokens> {
    if (this.#refreshing) return this.#refreshing
    if (!refreshToken) return Promise.reject(unauthorized())
    const generation = this.#generation
    const flight = this.#http.request<AuthTokens>(api + '/auth/refresh', undefined, 'POST', {
      refresh_token: refreshToken,
    }).then(async tokens => {
      await this.#save(tokens, generation)
      return tokens
    }, async error => {
      if (generation === this.#generation && error instanceof PuresoftError && error.status === 401) {
        await this.#clear()
      }
      throw error
    }).finally(() => {
      if (this.#refreshing === flight) this.#refreshing = undefined
    })
    return this.#refreshing = flight
  }

  async #request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const session = this.#session
    const generation = this.#generation
    if (!session) throw unauthorized()
    const send = (current: UserSession) => this.#http.request<T>(api + path, current.accessToken, method,
      path === '/auth/logout' ? { refresh_token: current.refreshToken || undefined } : body)
    try { return await send(session) }
    catch (error) {
      if (!(error instanceof PuresoftError) || error.status !== 401 || !session.refreshToken ||
          generation !== this.#generation) throw error
      // A delayed 401 from before rotation must not rotate the new token again.
      if (this.#session === session) await this.refresh()
      if (!this.#session || generation !== this.#generation) throw error
      return send(this.#session)
    }
  }

  async logout() {
    this.disconnect()
    const generation = this.#generation
    try {
      if (this.#refreshing) await this.#refreshing
      if (this.#session && generation === this.#generation) await this.#request<void>('/auth/logout', 'POST')
    } finally {
      if (generation === this.#generation) await this.#clear()
    }
  }

  async getMe() { return (await this.#request<{ user: User }>('/me')).user }
  async listBots() { return (await this.#request<{ bots: BotDetail[] }>('/bots')).bots }
  async listFriends() { return (await this.#request<{ friends: Friend[] }>('/friends')).friends }
  listFriendRequests() { return this.#request<FriendRequests>('/friends/requests') }

  async searchUsers(q: string) {
    return (await this.#request<{ users: User[] }>('/users/search?' + new URLSearchParams({ q }))).users
  }

  sendFriendRequest(userId: string, greeting = '') {
    return this.#request<FriendResponse>('/friends/requests', 'POST', { target_user_id: userId, greeting })
  }

  respondFriendRequest(id: string, accept: boolean) {
    return this.#request<FriendResponse>('/friends/requests/' + segment(id) + '/respond', 'POST', {
      action: accept ? 'accept' : 'reject',
    })
  }

  removeFriend(userId: string) { return this.#request<void>('/friends/' + segment(userId), 'DELETE') }

  async listConversations() {
    return (await this.#request<{ conversations: ConversationSummary[] }>('/conversations')).conversations
  }

  async createDM(peerId: string) {
    return (await this.#request<{ conversation: ConversationSummary }>('/conversations/dm', 'POST', {
      target_user_id: peerId,
    })).conversation
  }

  async createGroup(title: string, memberIds: string[]) {
    return (await this.#request<{ conversation: ConversationSummary }>('/conversations/group', 'POST', {
      title, member_ids: memberIds,
    })).conversation
  }

  async addGroupMembers(id: string, memberIds: string[]) {
    return (await this.#request<{ members: ConversationMember[] }>(conversation(id) + '/members', 'POST', {
      user_ids: memberIds,
    })).members
  }

  async listMessages(id: string, { beforeSeq, afterSeq, limit }: MessageQuery = {}) {
    if (beforeSeq !== undefined && afterSeq !== undefined) throw new TypeError('Use beforeSeq or afterSeq')
    const query = new URLSearchParams()
    if (beforeSeq !== undefined) query.set('before_seq', String(beforeSeq))
    if (afterSeq !== undefined) query.set('after_seq', String(afterSeq))
    if (limit !== undefined) query.set('limit', String(limit))
    return this.#request<MessagePage>(conversation(id) + '/messages' + (query.size ? '?' + query : ''))
  }

  async sendMessage(id: string, message: UserMessage | string) {
    const payload = typeof message === 'string' ? { content: message } : message
    return (await this.#request<{ message: Message }>(conversation(id) + '/messages', 'POST', {
      ...payload, type: payload.type ?? 'text', client_msg_id: payload.client_msg_id ?? randomUUID(),
    })).message
  }

  async recallMessage(id: string, messageId: string) {
    const path = conversation(id) + '/messages/' + segment(messageId) + '/recall'
    return (await this.#request<{ message: Message }>(path, 'POST', {})).message
  }

  markRead(id: string, seq: number) {
    return this.#request<ReadResult>(conversation(id) + '/read', 'POST', { last_read_seq: seq })
  }

  async listStickers() {
    return (await this.#request<{ stickers: Sticker[] }>('/stickers')).stickers
  }

  saveSticker(mediaId: string, label?: string) {
    return this.#request<SaveStickerResponse>('/stickers', 'POST', { media_id: mediaId, label })
  }

  deleteSticker(stickerId: string) {
    return this.#request<void>('/stickers/' + segment(stickerId), 'DELETE')
  }

  presignMedia(input: PresignRequest) {
    return this.#request<PresignedMedia>('/media/presign', 'POST', input)
  }

  async completeMedia(id: string) {
    return (await this.#request<{ media: MediaObject }>('/media/' + segment(id) + '/complete', 'POST', {})).media
  }

  getMediaUrl(id: string) { return this.#request<MediaUrl>('/media/' + segment(id) + '/url') }

  uploadMedia(input: MediaInput, bytes: Uint8Array, thumbnail?: { bytes: Uint8Array; mime_type: string }) {
    return this.#http.uploadMedia(this, input, bytes, thumbnail)
  }

  downloadMedia(id: string, maxBytes?: number) {
    return this.#http.downloadMedia(this, id, maxBytes)
  }

  connect() {
    if (!this.#session) throw unauthorized()
    super.connect()
  }

  protected socketUrl() {
    if (!this.#session) throw unauthorized()
    const url = new URL(this.#http.base + '/v1/ws')
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.searchParams.set('token', this.#session.accessToken)
    return url.href
  }

  protected onSocketFailure() {
    // A rejected upgrade doesn't expose HTTP status. Probe REST during backoff
    // so an expired access token can rotate even when no panel is open.
    if (this.#session?.refreshToken) void this.getMe().catch(() => {})
  }

  protected receive(name: string, payload: unknown) {
    if (!Object.hasOwn(eventFields, name)) return
    const event = name as keyof typeof eventFields
    const data = payload as Record<string, unknown>
    if (!data?.[eventFields[event]]) throw new Error()
    if (event === 'connected') this.connected()
    this.emit(event, payload as UserEvents[typeof event])
  }

  sendTyping(id: string, isTyping = true) {
    return this.send({ op: 'typing', conversation_id: id, is_typing: isTyping })
  }
}
