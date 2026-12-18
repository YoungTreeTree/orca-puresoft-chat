import { createHash } from 'node:crypto'
import type { StorageApi } from 'orca'
import { backfillMember, renameSender, updateFriend, updateUser } from './chat-profiles.ts'
import type { Contact } from './chat-protocol.ts'
import type { ConversationSummary, Friend, Message, MessagePage, User, UserProfileUpdate } from './sdk/types.ts'
import type { PuresoftUserClient } from './sdk/user.ts'

type Store = Pick<StorageApi, 'get' | 'set' | 'delete'>
type Snapshot = {
  version: 1
  me: User
  rooms: ConversationSummary[]
  selected: string
  messages: [string, Message[]][]
}

// Only display fields. The worker downloads images by id, never by a saved
// URL. Tuples let us whitelist JSON keys even when room ids are arbitrary.
const fields = [
  'version', 'me', 'rooms', 'messages', 'selected', 'id', 'username', 'display_name', 'type',
  'user_id', 'title', 'members', 'role', 'online', 'last_message', 'last_read_seq', 'last_seq',
  'unread_count', 'conversation_id', 'seq', 'sender_id', 'sender', 'created_at', 'updated_at',
  'status', 'content', 'reply_to', 'sender_name', 'media', 'kind', 'filename', 'mime_type',
  'size_bytes', 'width', 'height', 'duration_ms',
]

function valid(m: Message) {
  return typeof m.id === 'string' && Number.isSafeInteger(m.seq) && typeof m.content === 'string' &&
    typeof m.sender.display_name === 'string' && typeof m.updated_at === 'string' &&
    (!m.reply_to || typeof m.reply_to.content === 'string') &&
    Array.isArray(m.media) && m.media.every(item => typeof item.id === 'string')
}

function redact(m: Message, id: string): Message {
  if (m.id === id) return { ...m, status: 'recalled', content: '', media: [], reply_to: null }
  return m.reply_to?.id === id
    ? { ...m, reply_to: { ...m.reply_to, status: 'recalled', content: '' } } : m
}

function merge(current: Message[], incoming: Message[]) {
  const bySeq = new Map(current.map(m => [m.seq, m]))
  for (const m of incoming) {
    const old = bySeq.get(m.seq)
    if (!old || (old.status !== 'recalled' && (m.status === 'recalled' ||
        Date.parse(old.updated_at) <= Date.parse(m.updated_at)))) bySeq.set(m.seq, m)
  }
  let rows = [...bySeq.values()].sort((a, b) => a.seq - b.seq)
  for (const m of rows) if (m.status === 'recalled') rows = rows.map(row => redact(row, m.id))
  return rows
}

export class ChatCache {
  private readonly key: string
  private timer?: ReturnType<typeof setTimeout>
  private writing = Promise.resolve()
  private closed = false
  private messages = new Map<string, Message[]>()
  me?: User
  friends: Contact[] = []
  rooms: ConversationSummary[] = []
  selected = ''

  constructor(private storage: Store, base: string, readonly userId: string) {
    this.key = 'chat:cache:' + createHash('sha256').update(JSON.stringify([base, userId])).digest('hex')
  }

  async restore() {
    try {
      const data = await this.storage.get(this.key) as unknown as Snapshot
      if (this.closed || data?.version !== 1 || data.me.id !== this.userId ||
          typeof data.me.display_name !== 'string' || !Array.isArray(data.rooms) ||
          !data.rooms.every(r => typeof r.id === 'string' && typeof r.title === 'string' &&
            Number.isSafeInteger(r.last_seq) && Number.isSafeInteger(r.last_read_seq) &&
            Array.isArray(r.members) && r.members.every(m => typeof m.display_name === 'string' && typeof m.username === 'string') &&
            (!r.last_message || valid(r.last_message)))) return
      const messages = new Map<string, Message[]>()
      for (const [id, rows] of data.messages) {
        if (!data.rooms.some(room => room.id === id)) continue
        if (!Array.isArray(rows) || rows.length > 50 || !rows.every((m, i) => valid(m) &&
            m.conversation_id === id && m.seq > (rows[i - 1]?.seq ?? 0))) return
        messages.set(id, rows)
      }
      this.messages = messages
      this.me = data.me
      this.rooms = data.rooms
      this.selected = this.rooms.some(r => r.id === data.selected) ? data.selected : ''
    } catch { /* Ignore malformed or unavailable storage. */ }
  }

  private schedule() {
    if (this.me && !this.closed && !this.timer) this.timer = setTimeout(() => this.flush(), 400)
  }

  private flush() {
    if (!this.timer || !this.me) return
    clearTimeout(this.timer)
    this.timer = undefined
    const snapshot: Snapshot = {
      version: 1, me: this.me, rooms: this.rooms, selected: this.selected, messages: [...this.messages],
    }
    this.writing = this.writing.then(() =>
      this.storage.set(this.key, JSON.parse(JSON.stringify(snapshot, fields)))).catch(() => {})
  }

  close(remove: boolean) {
    if (!remove) this.flush()
    this.closed = true
    clearTimeout(this.timer)
    this.messages.clear()
    this.friends = []
    this.rooms = []
    this.me = undefined
    if (remove) this.writing = this.writing.then(() => this.storage.delete(this.key)).catch(() => {})
    return this.writing
  }

  update(me: User, rooms: ConversationSummary[], friends: Contact[]) {
    this.me = me
    this.rooms = rooms
    this.friends = friends
    const ids = new Set(rooms.map(r => r.id))
    for (const id of this.messages.keys()) if (!ids.has(id)) this.messages.delete(id)
    if (!ids.has(this.selected)) this.selected = ''
    this.schedule()
  }

  put(room: ConversationSummary) {
    this.rooms = [room, ...this.rooms.filter(r => r.id !== room.id)]
    this.schedule()
  }

  select(id: string) {
    if (this.selected !== id) {
      this.selected = id
      this.schedule()
    }
    return this.messages.get(id) ?? []
  }

  remember(id: string, messages: Message[]) {
    if (!this.rooms.some(r => r.id === id)) return
    const next = messages.filter(m => m.conversation_id === id && Number.isSafeInteger(m.seq))
    if (!next.length) return
    const rows = merge(this.messages.get(id) ?? [], next).slice(-50)
    this.messages.set(id, rows)
    this.schedule()
  }

  userUpdated(user: UserProfileUpdate) {
    updateUser(this, this.rooms, user)
    for (const rows of this.messages.values()) {
      for (const message of rows) renameSender(message, user)
    }
    this.schedule()
  }

  friendUpdated(friend: Friend) {
    updateFriend(this, this.rooms, friend)
    this.schedule()
  }

  receive(m: Message, isNew = false) {
    const room = this.rooms.find(r => r.id === m.conversation_id)
    if (!room || !Number.isSafeInteger(m.seq)) return
    if (isNew) backfillMember(this, room, m)
    this.remember(room.id, [m])
    if (m.seq > room.last_seq) {
      if (m.sender_id !== this.userId && m.seq > room.last_read_seq) room.unread_count++
      room.last_seq = m.seq
      room.updated_at = m.created_at
      this.put(room)
    }
    if (m.seq === room.last_seq && (room.last_message?.id !== m.id || room.last_message.status !== 'recalled')) {
      room.last_message = { ...m, content: m.content.slice(0, 180), media: [], reply_to: null }
    }
    if (m.status === 'recalled') this.recall(room.id, m.id)
  }

  recall(id: string, messageId: string) {
    const room = this.rooms.find(r => r.id === id)
    if (room?.last_message) room.last_message = redact(room.last_message, messageId)
    const rows = this.messages.get(id)
    if (rows) this.messages.set(id, rows.map(m => redact(m, messageId)))
    this.schedule()
  }

  read(id: string, seq: number) {
    const room = this.rooms.find(r => r.id === id)
    if (!room || room.last_read_seq >= seq) return
    room.last_read_seq = seq
    if (seq >= room.last_seq) room.unread_count = 0
    this.schedule()
  }

  async align(client: PuresoftUserClient, id: string, cursor?: number): Promise<MessagePage> {
    const room = this.rooms.find(r => r.id === id)
    const rows = this.messages.get(id) ?? []
    const hole = rows.findIndex((m, i) => i > 0 && m.seq !== rows[i - 1].seq + 1)
    const tail = cursor ?? rows.at(-1)?.seq ?? 0
    const after = hole < 0 ? tail : Math.min(tail, rows[hole - 1].seq)
    const gap = (room?.last_seq ?? 0) - after
    let page: MessagePage
    if (!after || gap > 100 || gap < 0) {
      page = await client.listMessages(id, { limit: 50 })
    } else {
      // Revalidate the previous window too. A recall need not change last_seq.
      const delta = gap ? await client.listMessages(id, { afterSeq: after, limit: 100 }) : undefined
      if (delta?.has_more) page = await client.listMessages(id, { limit: 50 })
      else {
        page = await client.listMessages(id, { beforeSeq: after + 1, limit: 50 })
        if (delta) page.messages.push(...delta.messages)
      }
    }
    const latest = this.messages.get(id) ?? []
    // WS may have delivered an edit or recall while REST was in flight.
    const first = page.messages[0]?.seq
    if (first) page.messages = merge(latest.filter(m => m.seq >= first), page.messages)
    this.remember(id, page.messages)
    return page
  }

  async warm(client: PuresoftUserClient) {
    for (const room of this.rooms) {
      if (this.closed) return
      if (!this.rooms.includes(room)) continue
      if (room.id !== this.selected && room.last_seq) await this.align(client, room.id).catch(() => {})
    }
  }
}
