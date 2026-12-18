import type { ConversationSummary, Message, MessagePage, UserEvents } from './sdk/types.ts'
import { action, avatar, confirmAction, element, get, markdown, toast } from './chat-view.ts'
import { attachment, forgetImages } from './chat-media.ts'
import { createComposer } from './chat-composer.ts'

const { plugin } = window.orca
const history = get('#history')
const flow = get('#flow')
const older = get('#older')
const latest = get('#latest')

export function time(date: string) {
  const stamp = new Date(date)
  return stamp.toDateString() === new Date().toDateString()
    ? stamp.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
    : stamp.getMonth() + 1 + '/' + stamp.getDate()
}

export function createRoom(receive: (message: Message) => void, changed: () => void) {
  const composer = createComposer(receive)
  const rows = new Map<number, { message: Message; node: HTMLElement }>()
  let room: ConversationSummary | undefined
  let me = ''
  let generation = 0
  let windowId = 0
  let typingTimer = 0
  let typing = ''
  let loading = false
  let readPending = 0
  let cursor = 0
  let pinned = true
  const recalled = new Set<string>()

  function header() {
    if (!room) return
    get('#roomTitle').textContent = room.title
    const peer = room.members.find(user => user.user_id !== me)
    const info = room.type === 'group' ? room.members.length + ' 位成员'
      : (peer?.type === 'bot' ? 'Bot · ' : '') + (peer?.online ? '在线' : '离线')
    get('#roomInfo').textContent = typing || info
    get('#roomInfo').classList.toggle('typing', !!typing)
    get('#add').hidden = room.type !== 'group'
    composer.refresh(room)
  }

  function read() {
    if (!room || !document.hasFocus() || !pinned || cursor <= Math.max(readPending, room.last_read_seq)) return
    const seq = readPending = cursor
    const current = generation
    void plugin.request('chat.markRead', { convId: room.id, seq }).then(result => {
      if (!room || current !== generation || result.last_read_seq < room.last_read_seq) return
      room.last_read_seq = result.last_read_seq
      if (room.last_seq <= result.last_read_seq) room.unread_count = 0
      changed()
    }).catch(() => { if (current === generation && readPending === seq) readPending = 0 })
  }

  function bottom() {
    history.scrollTop = history.scrollHeight
    latest.hidden = true
    pinned = true
    read()
  }

  window.addEventListener('focus', read)
  latest.onclick = bottom
  new ResizeObserver(() => { if (room && pinned) bottom() }).observe(flow)
  history.onscroll = () => {
    pinned = history.scrollHeight - history.scrollTop - history.clientHeight < 40
    if (pinned) { latest.hidden = true; read() }
    if (history.scrollTop < 24 && !older.hidden && history.scrollHeight > history.clientHeight) void load()
  }

  function receipts() {
    if (!room) return
    const peerRead = Math.max(0, ...room.members.filter(u => u.user_id !== me).map(u => u.last_read_seq))
    for (const { node, message } of rows.values()) {
      const indicator = node.querySelector('.receipt')
      if (indicator) indicator.textContent = peerRead >= message.seq ? '已读' : '已发送'
    }
  }

  function render(message: Message) {
    const mine = message.sender_id === me
    const name = message.sender.display_name || message.sender.username
    if (message.status === 'recalled' || message.type === 'system') {
      return element('div', 'system', message.status === 'recalled'
        ? (mine ? '你' : name) + '撤回了一条消息' : message.content)
    }
    const item = element('article', mine ? 'mine' : '')
    const stack = element('div', 'stack')
    if (!mine) item.append(avatar(name, message.sender.type === 'bot'))
    const meta = element('div', 'meta')
    if (!mine && room?.type === 'group') meta.append(element('span', 'sender', name))
    if (message.sender.type === 'bot') meta.append(element('b', 'tag', 'Bot'))
    meta.append(element('time', '', time(message.created_at)))
    if (mine && room?.type === 'dm') meta.append(element('span', 'receipt'))
    const sticker = message.type === 'sticker'
    const bubble = element('div', sticker ? 'stickerMessage' : 'bubble')
    if (message.reply_to) {
      const ref = message.reply_to
      const recalled = (rows.get(ref.seq)?.message.status ?? ref.status) === 'recalled'
      const text = ref.type === 'sticker' ? '[表情]' : ref.content || '附件'
      bubble.append(element('div', 'blockquote', ref.sender_name + ' · ' + (recalled ? '消息已撤回' : text)))
    }
    const tools = element('div', 'messageTools')
    for (const media of message.media ?? []) {
      const photo = attachment(media)
      if (sticker || message.type === 'image') {
        const save = action('存为表情包', () => composer.saveSticker(media), '', 'saveSticker')
        if (message.media.length > 1) {
          // Give each photo its own target, even when one message contains nine images.
          const wrap = element('div', 'photoWrap')
          const local = element('div', 'messageTools')
          local.append(save)
          wrap.append(photo, local)
          bubble.append(wrap)
          continue
        }
        tools.append(save)
      }
      bubble.append(photo)
    }
    if (!sticker) {
      const body = element('div', 'body')
      if (message.content) body.append(markdown(message.content))
      body.classList.toggle('streaming', message.status === 'streaming')
      bubble.append(body)
    }
    tools.append(action('回复', () => composer.reply(message), '', 'reply'))
    const canRecall = mine || (room?.type === 'group' && room.members.some(u => u.user_id === me && u.role !== 'member'))
    if (canRecall) tools.append(action('撤回', () => confirmAction('撤回消息？', '所有成员都将无法再看到这条消息。', '撤回', async () => {
      receive(await plugin.request('chat.recallMessage', { convId: message.conversation_id, msgId: message.id }))
    }), '', 'recall'))
    stack.append(meta, bubble)
    item.append(stack, tools)
    return item
  }

  function upsert(message: Message) {
    // History and a live recall can arrive in either order.
    if (recalled.has(message.id)) message = { ...message, status: 'recalled', content: '', media: [] }
    const old = rows.get(message.seq)
    if (old) {
      if (old.message.status === 'recalled' || Date.parse(old.message.updated_at) > Date.parse(message.updated_at)) return
      if (old.message.updated_at === message.updated_at && old.message.status === message.status &&
          old.message.content === message.content && old.message.reply_to?.status === message.reply_to?.status &&
          old.message.reply_to?.content === message.reply_to?.content &&
          old.message.sender.display_name === message.sender.display_name) return
      if (old.message.status === 'streaming' && message.status !== 'recalled' && message.type === 'text') {
        const body = old.node.querySelector('.body')!
        body.replaceChildren(markdown(message.content))
        body.classList.toggle('streaming', message.status === 'streaming')
        old.message = message
        return
      }
      if (old.message.status === 'normal' && message.status === 'streaming') return
    }
    const node = render(message)
    node.dataset.seq = String(message.seq)
    if (old) {
      forgetImages(old.node)
      old.node.replaceWith(node)
    } else if (Number((flow.lastElementChild as HTMLElement)?.dataset.seq ?? 0) < message.seq) {
      flow.append(node)
    } else {
      let next = flow.firstElementChild as HTMLElement | null
      while (next && Number(next.dataset.seq) < message.seq) next = next.nextElementSibling as HTMLElement | null
      flow.insertBefore(node, next)
    }
    rows.set(message.seq, { message, node })
    if (message.status === 'recalled') {
      composer.recall(message.id)
      for (const row of rows.values()) {
        if (row.message.reply_to?.id !== message.id) continue
        const quote = row.node.querySelector('.blockquote')
        if (quote) quote.textContent = '消息已撤回'
      }
    }
  }

  function incoming(message: Message) {
    if (message.conversation_id !== room?.id) return
    if (message.seq < cursor && !rows.has(message.seq)) return
    const fresh = message.seq > cursor
    upsert(message)
    cursor = Math.max(cursor, message.seq)
    if (fresh) receipts()
    if (pinned || (fresh && message.sender_id === me)) bottom()
    else if (fresh) latest.hidden = false
  }

  async function load() {
    if (loading || !room) return
    const current = generation
    const revision = windowId
    loading = true
    const beforeSeq = Number((flow.firstElementChild as HTMLElement)?.dataset.seq) || undefined
    older.textContent = '加载中…'
    older.hidden = false
    try {
      const page = await plugin.request('chat.listMessages', { convId: room.id, ...(beforeSeq && { beforeSeq }), limit: 50 })
      if (current !== generation || revision !== windowId) return
      const top = history.scrollHeight
      for (const message of page.messages) upsert(message)
      older.hidden = !page.has_more
      older.textContent = '查看更早消息'
      receipts()
      if (beforeSeq) history.scrollTop += history.scrollHeight - top
      else {
        cursor = Math.max(cursor, page.messages.at(-1)?.seq ?? 0)
        bottom()
      }
    } catch {
      if (current === generation && revision === windowId) older.textContent = '加载失败，点击重试'
    } finally { if (current === generation && revision === windowId) loading = false }
  }
  older.onclick = load

  async function catchUp(afterSeq = cursor) {
    const current = generation
    if (!room) return
    const previous = cursor
    const convId = room.id
    const page = await plugin.request('chat.syncRoom', { convId, cursor: afterSeq })
    if (current !== generation) return
    const first = page.messages[0]?.seq
    if (first && first > afterSeq + 1) {
      // Large gap or a page trimmed to the RPC budget. Start scrollback at
      // the new window, without leaving an invisible hole between pages.
      windowId++
      loading = false
      for (const [seq, row] of rows) {
        if (seq >= first) continue
        forgetImages(row.node)
        row.node.remove()
        rows.delete(seq)
      }
      older.hidden = !page.has_more
      older.textContent = '查看更早消息'
    }
    for (const message of page.messages) upsert(message)
    cursor = Math.max(cursor, page.messages.at(-1)?.seq ?? 0)
    receipts()
    if (pinned) bottom()
    else if (cursor > previous) latest.hidden = false
  }

  async function hydrate(convId: string, refresh: boolean, cached?: MessagePage) {
    const current = generation
    const page = cached ?? await plugin.request('chat.cachedMessages', { convId }).catch(() => null)
    if (current !== generation) return
    if (!page?.messages.length) {
      if (refresh) await load()
      return
    }
    for (const message of page.messages) upsert(message)
    cursor = Math.max(cursor, page.messages.at(-1)!.seq)
    older.textContent = '查看更早消息'
    older.hidden = false
    receipts()
    bottom()
    if (refresh) {
      try { await catchUp() } catch { /* Keep the cached window while offline. */ }
    }
  }

  function open(next?: ConversationSummary, self = '', refresh = true, cached?: MessagePage) {
    generation++
    clearTimeout(typingTimer)
    typing = ''
    loading = false
    pinned = true
    cursor = readPending = 0
    room = next
    me = self
    rows.clear()
    recalled.clear()
    forgetImages(flow)
    flow.replaceChildren()
    get('main').classList.toggle('inside', !!room)
    get('#room').hidden = !room
    get('#emptyRoom').hidden = !!room
    latest.hidden = true
    older.hidden = true
    header()
    composer.open(room, self)
    changed()
    if (room) return hydrate(room.id, refresh, cached)
  }
  get('#back').onclick = () => {
    open()
    void plugin.request('chat.cachedMessages', { convId: '' }).catch(() => {})
  }

  return {
    get active() { return room },
    get cursor() { return cursor },
    open, header, incoming, catchUp, receipts,
    refresh(next?: ConversationSummary) {
      if (!next) open()
      else { room = next; header(); receipts() }
    },
    recall(data: UserEvents['message.recall']) {
      composer.recall(data.message_id)
      if (data.conversation_id !== room?.id) return
      recalled.add(data.message_id)
      const old = rows.get(data.seq)?.message
      if (old && old.id === data.message_id) incoming({ ...old, status: 'recalled', content: '', media: [] })
    },
    typing(data: UserEvents['typing']) {
      if (room?.id !== data.conversation_id || data.user_id === me) return
      clearTimeout(typingTimer)
      typing = data.is_typing ? data.display_name + ' 正在输入…' : ''
      header()
      typingTimer = window.setTimeout(() => { typing = ''; header() }, 5000)
    },
    reset() { open(); composer.clear() },
  }
}
