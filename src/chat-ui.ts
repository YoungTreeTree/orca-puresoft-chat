import type { Bootstrap, ChatEvent, Contact, SignedIn } from './chat-protocol.ts'
import type { ConversationSummary, Message, User } from './sdk/types.ts'
import { attachComposerImeResync } from './chat-ime-resync.ts'
import { createRoom, time } from './chat-room.ts'
import { backfillMember, updateFriend, updateUser } from './chat-profiles.ts'
import { createSidebar } from './chat-sidebar.ts'
import { action, avatar, confirmAction, element, get, showSheet, toast } from './chat-view.ts'

const { plugin } = window.orca
const sheet = get<HTMLDialogElement>('#sheet')
const list = get('#list')
const key = get<HTMLInputElement>('#key')
const query = get<HTMLInputElement>('#query')
const loginButton = get<HTMLButtonElement>('#loginButton')
const room = createRoom(receive, renderList)
const sidebar = createSidebar(get('main'), window.orca.storage)
const previews = new Map<string, HTMLElement>()
let session: SignedIn | undefined
let contacts = false
let results: User[] | undefined
let epoch = 0
let searchId = 0
let syncId = 0
let contactId = 0
let disconnectedAt: { convId: string; cursor: number } | undefined

const composer = get<HTMLTextAreaElement>('#input')
attachComposerImeResync(composer)
document.head.append(element('style', '', `
  footer:has(> #input[data-ime-resyncing="1"]) {
    border-color: color-mix(in srgb, var(--ring) 25%, var(--input));
    box-shadow: 0 1px 5px color-mix(in srgb, var(--shade) 9%, transparent);
  }
`))

window.orca.on('theme', theme => { document.documentElement.style.colorScheme = theme.colorScheme })

function showStatus() {
  if (!session) return
  get('#accountName').textContent = session.me.display_name
  const status = get('#state')
  status.dataset.state = session.ws
  status.textContent = {
    connected: '在线', connecting: '连接中', reconnecting: '正在重连', disconnected: '离线',
  }[session.ws]
}

function show(data: Bootstrap) {
  if (session && data.status === 'signedIn' && data.me.id !== session.me.id) show({ status: 'signedOut' })
  get('#starting').hidden = true
  get('#welcome').hidden = data.status !== 'signedOut'
  get('main').hidden = data.status === 'signedOut'
  key.value = ''
  if (data.status === 'signedOut') {
    epoch++
    if (session) get('#notice').hidden = true
    session = undefined
    disconnectedAt = undefined
    sheet.close()
    for (const name of ['#accountName', '#roomTitle', '#roomInfo', '#sheetTitle']) get(name).textContent = ''
    get('#sheetContent').replaceChildren()
    list.replaceChildren()
    previews.clear()
    room.reset()
    switchTab(false)
    return
  }
  session = data
  showStatus()
  renderList()
}

async function sync(quiet = false) {
  const id = ++syncId
  const current = epoch
  const active = room.active?.id
  const cursor = disconnectedAt && disconnectedAt.convId === active ? disconnectedAt.cursor : room.cursor
  try {
    const data = await plugin.request('chat.getBootstrap')
    if (current !== epoch || id !== syncId) return
    show(data)
    const selected = room.active?.id
    if (data.status === 'signedIn' && selected) {
      room.refresh(data.conversations.find(c => c.id === selected))
      if (active === selected && room.active) await room.catchUp(cursor)
    }
    disconnectedAt = undefined
  } catch {
    if (current !== epoch || id !== syncId) return
    if (session) {
      if (!quiet) toast('会话同步失败，请重试')
    }
    else {
      get('#loadText').textContent = '读取会话失败'
      get('#welcome').hidden = true
      get('#starting').hidden = false
      get('#retry').hidden = false
    }
  }
}
get('#retry').onclick = () => sync()
get('#login').onsubmit = async event => {
  event.preventDefault()
  if (loginButton.disabled) return
  const accessKey = key.value.trim()
  if (!/^psc_.+/i.test(accessKey)) { toast('请输入完整的 Personal Key（psc_...）'); return }
  key.value = ''
  loginButton.disabled = true
  loginButton.textContent = '登录中…'
  const current = ++epoch
  try {
    const data = await plugin.request('chat.loginKey', { accessKey })
    if (epoch === current) show(data)
  } catch {
    toast('登录失败，请检查 Personal Key 或网络')
    if (epoch === current) await sync()
  } finally {
    loginButton.disabled = false
    loginButton.textContent = '登录'
  }
}
get('#logout').onclick = () => confirmAction('退出登录？', '这台设备上的聊天凭证与草稿将被清除。', '退出', async () => {
  try { await plugin.request('chat.logout') }
  finally { show({ status: 'signedOut' }) }
})

function switchTab(people: boolean) {
  contacts = people
  searchId++
  results = undefined
  query.value = ''
  get('#search').hidden = !people
  get('#messagesTab').setAttribute('aria-pressed', String(!people))
  get('#contactsTab').setAttribute('aria-pressed', String(people))
  list.scrollTop = 0
  renderList()
}
get('#messagesTab').onclick = () => switchTab(false)
get('#contactsTab').onclick = () => { switchTab(true); void refreshContacts() }

function open(conv: ConversationSummary) {
  if (!session) return
  switchTab(false)
  room.open(conv, session.me.id)
}

function saveConversation(conv: ConversationSummary) {
  if (!session) return
  session.conversations = [conv, ...session.conversations.filter(c => c.id !== conv.id)]
  if (room.active?.id === conv.id) room.refresh(conv)
  renderList()
}

async function direct(peerId: string) {
  const conv = await plugin.request('chat.openDM', { peerId })
  saveConversation(conv)
  open(conv)
}

function preview(message: Message | null) {
  if (!message) return '还没有消息'
  if (message.status === 'recalled') return '消息已撤回'
  if (message.type === 'sticker') return '[表情]'
  return ({ image: '[图片] ', video: '[视频] ', text: '', system: '' }[message.type] +
    (message.content || (message.status === 'streaming' ? '正在输入…' : ''))).slice(0, 100)
    .replace(/```[^\n]*/g, '').replace(/\*\*|`/g, '').replace(/\s+/g, ' ')
}

function receive(message: Message, isNew = false) {
  if (!session) return
  const conv = session.conversations.find(c => c.id === message.conversation_id)
  if (!conv) { void sync(); return }
  const fresh = message.seq > conv.last_seq
  const renamed = isNew && backfillMember(session, conv, message)
  if (renamed && !fresh) {
    if (room.active === conv) room.header()
    renderList()
  }
  if (fresh || (message.seq === conv.last_seq && conv.last_message?.status !== 'recalled')) {
    conv.last_seq = message.seq
    conv.last_message = message
    if (fresh) {
      if (message.sender_id !== session.me.id && conv.last_read_seq < message.seq) conv.unread_count++
      conv.updated_at = message.created_at
      saveConversation(conv)
    } else {
      const text = previews.get(conv.id)
      if (text) text.textContent = preview(message)
    }
  }
  room.incoming(message)
}

function conversationRow(conv: ConversationSummary) {
  const peer = conv.type === 'dm' ? conv.members.find(user => user.user_id !== session!.me.id) : undefined
  const row = action('', () => open(conv), 'row conversation')
  if (room.active?.id === conv.id) row.classList.add('active')
  const copy = element('div', 'grow')
  const title = element('div', 'line')
  title.append(element('strong', 'grow', conv.title))
  if (peer?.type === 'bot') title.append(element('b', 'tag', 'Bot'))
  if (conv.type === 'group') title.append(element('b', 'tag group', '群'))
  title.append(element('time', '', time(conv.updated_at)))
  const text = element('small', 'grow', preview(conv.last_message))
  previews.set(conv.id, text)
  const bottom = element('div', 'line')
  bottom.append(text)
  if (conv.unread_count) bottom.append(element('b', 'count', conv.unread_count > 99 ? '99+' : String(conv.unread_count)))
  copy.append(title, bottom)
  row.append(avatar(conv.title, peer?.type === 'bot', peer?.online), copy)
  return row
}

function person(name: string, note: string, bot: boolean, online?: boolean) {
  const row = element('div', 'row')
  const copy = element('div', 'grow')
  copy.append(element('strong', '', name), element('small', '', note))
  row.append(avatar(name, bot, online), copy)
  if (bot) row.append(element('b', 'tag', 'Bot'))
  return row
}

function allContacts() {
  const people = new Map<string, Contact>()
  for (const contact of [...session!.friends, ...session!.bots]) people.set(contact.user_id, contact)
  return Array.from(people.values())
}

async function refreshContacts() {
  const id = ++contactId
  const current = epoch
  try {
    const next = await plugin.request('chat.listContacts')
    if (session && epoch === current && contactId === id) {
      Object.assign(session, next)
      renderList()
    }
  } catch { if (session) toast('通讯录同步失败') }
}

function renderContacts(data: SignedIn) {
  if (results) {
    for (const user of results) {
      const row = person(user.display_name, '@' + user.username, user.type === 'bot', user.online)
      if (user.friend_status === 'accepted' || user.type === 'bot') {
        row.append(action('聊天', () => direct(user.id)))
      } else if (user.friend_status === 'pending_sent') row.append(element('small', '', '已申请'))
      else row.append(action(user.friend_status === 'pending_received' ? '接受' : '添加', () => {
        const greeting = element('input')
        greeting.placeholder = '打个招呼（选填）'
        greeting.maxLength = 200
        showSheet('添加 ' + user.display_name, greeting, action('确认', async () => {
          const result = await plugin.request('chat.sendFriendRequest', { userId: user.id, greeting: greeting.value })
          sheet.close()
          toast(result.friend ? '已添加好友' : '申请已发送')
          switchTab(true)
          await refreshContacts()
        }, 'primary'))
      }))
      list.append(row)
    }
    if (!results.length) list.append(element('p', 'hint', '没有找到用户'))
    return
  }
  for (const item of data.incoming.filter(r => r.status === 'pending')) {
    const row = person(item.from_user.display_name, item.greeting || '好友申请', false)
    row.classList.add('request')
    for (const accept of [true, false]) {
      row.append(action(accept ? '同意' : '拒绝', async () => {
        await plugin.request('chat.respondFriendRequest', { id: item.id, accept })
        await refreshContacts()
      }, accept ? 'soft' : 'quiet'))
    }
    list.append(row)
  }
  const people = allContacts()
  if (people.length) list.append(element('h3', '', '联系人 · ' + people.length))
  for (const user of people) {
    const name = user.remark?.trim() || user.display_name
    const row = person(name, '@' + user.username, user.type === 'bot', user.online)
    const chat = action('', () => direct(user.user_id), 'contact grow')
    chat.append(...Array.from(row.children))
    row.append(chat)
    if (data.friends.some(f => f.user_id === user.user_id)) {
      row.append(action('删除好友', () => confirmAction('删除好友？', '将从通讯录移除 ' + name + '，保留聊天记录。', '删除', async () => {
        await plugin.request('chat.removeFriend', { userId: user.user_id })
        await refreshContacts()
      }), 'quiet', 'remove'))
    }
    list.append(row)
  }
  const outgoing = data.outgoing.filter(r => r.status === 'pending')
  if (outgoing.length) list.append(element('h3', '', '等待验证'))
  for (const item of outgoing) list.append(person(item.to_user.display_name, '申请已发送', false))
  if (!list.children.length) list.append(element('p', 'hint', '搜索用户名或昵称，添加好友'))
}

function renderList() {
  if (!session) return
  const top = list.scrollTop
  previews.clear()
  list.replaceChildren()
  const total = session.conversations.reduce((n, c) => n + c.unread_count, 0)
  sidebar.updateUnread(session.conversations, room.active?.id)
  const pending = session.incoming.filter(r => r.status === 'pending').length
  get('#contactsTab span').textContent = pending ? String(pending) : ''
  get('#messagesTab span').textContent = total ? (total > 99 ? '99+' : String(total)) : ''
  if (contacts) renderContacts(session)
  else {
    for (const conv of session.conversations) list.append(conversationRow(conv))
    if (!session.conversations.length) {
      const empty = element('div', 'center')
      empty.append(element('p', '', '还没有会话'), action('前往通讯录', () => switchTab(true)))
      list.append(empty)
    }
  }
  list.scrollTop = top
}

get('#search').onsubmit = async event => {
  event.preventDefault()
  const q = query.value.trim()
  const id = ++searchId
  if (!q) { switchTab(true); return }
  try {
    const users = await plugin.request('chat.searchUsers', { q })
    if (searchId !== id || !session) return
    results = users.filter(u => u.id !== session!.me.id)
    renderList()
  } catch { toast('搜索失败，请重试') }
}
query.oninput = () => { searchId++; if (!query.value) { results = undefined; renderList() } }

function group(conv?: ConversationSummary) {
  const title = element('input')
  title.placeholder = '群聊名称'
  title.maxLength = 80
  const members = element('div', 'scroll choices')
  const selected = new Set<string>()
  for (const user of allContacts()) {
    if (conv?.members.some(m => m.user_id === user.user_id)) continue
    const label = element('label')
    const check = element('input')
    check.type = 'checkbox'
    check.onchange = () => {
      if (check.checked) selected.add(user.user_id)
      else selected.delete(user.user_id)
    }
    label.append(person(user.remark?.trim() || user.display_name, '@' + user.username, user.type === 'bot'), check)
    members.append(label)
  }
  if (!members.children.length) members.append(element('p', 'hint', '没有可邀请的好友或 Bot'))
  const submit = action(conv ? '邀请' : '创建群聊', async () => {
    const memberIds = Array.from(selected)
    const limit = conv ? 50 : 199
    if (!conv && !title.value.trim()) { title.focus(); toast('请填写群聊名称'); return }
    if (!memberIds.length || memberIds.length > limit) { toast('请选择 1 至 ' + limit + ' 位成员'); return }
    if (conv) {
      conv.members = await plugin.request('chat.addGroupMembers', { convId: conv.id, memberIds })
      if (room.active?.id === conv.id) room.header()
      toast('已邀请成员')
      await sync()
    } else {
      const created = await plugin.request('chat.createGroup', { title: title.value.trim(), memberIds })
      saveConversation(created)
      open(created)
    }
    sheet.close()
  }, 'primary')
  submit.disabled = !members.querySelector('input')
  showSheet(conv ? '邀请成员' : '新建群聊', ...(conv ? [] : [title]), members, submit)
}
get('#newGroup').onclick = () => group()
get('#add').onclick = () => group(room.active)

function pushed(frame: ChatEvent) {
  if (frame.event === 'signedOut') { show({ status: 'signedOut' }); return }
  if (frame.event === 'reload') { void sync(); return }
  if (!session) return
  switch (frame.event) {
    case 'state':
      session.ws = frame.data
      if (frame.data === 'reconnecting' && room.active) {
        disconnectedAt ??= { convId: room.active.id, cursor: room.cursor }
      }
      showStatus()
      return
    case 'connected':
      void sync(true)
      return
    case 'user.updated': {
      const { user } = frame.data
      updateUser(session, session.conversations, user)
      const bot = session.bots.find(b => b.user_id === user.id)
      if (bot) bot.display_name = user.display_name
      room.userUpdated(frame.data)
      showStatus()
      room.header()
      renderList()
      return
    }
    case 'friend.updated':
      updateFriend(session, session.conversations, frame.data.friend)
      room.header()
      renderList()
      return
    case 'message.new':
    case 'message.update':
      receive(frame.data.message, frame.event === 'message.new')
      return
    case 'message.recall': {
      const { conversation_id, message_id } = frame.data
      const last = session.conversations.find(c => c.id === conversation_id)?.last_message
      if (last?.id === message_id) receive({ ...last, status: 'recalled', content: '', media: [] })
      room.recall(frame.data)
      return
    }
    case 'conversation.updated':
      saveConversation(frame.data.conversation)
      return
    case 'read_receipt': {
      const { conversation_id, user_id, last_read_seq } = frame.data
      const conv = session.conversations.find(c => c.id === conversation_id)
      const member = conv?.members.find(m => m.user_id === user_id)
      if (member) member.last_read_seq = Math.max(member.last_read_seq, last_read_seq)
      if (conv && user_id === session.me.id) {
        conv.last_read_seq = Math.max(conv.last_read_seq, last_read_seq)
        if (conv.last_read_seq >= conv.last_seq) conv.unread_count = 0
        renderList()
      }
      if (conv === room.active) room.receipts()
      return
    }
    case 'typing': room.typing(frame.data); return
    case 'presence': {
      const { user_id, online } = frame.data
      for (const member of [...session.friends, ...session.bots, ...session.conversations.flatMap(c => c.members)]) {
        if (member.user_id === user_id) member.online = online
      }
      renderList()
      room.header()
      return
    }
    default: void refreshContacts()
  }
}

async function start() {
  const current = epoch
  const cached = await plugin.request('chat.getCachedBootstrap').catch(() => null)
  if (current !== epoch) return
  if (cached) {
    const { page, selected, ...data } = cached
    show(data)
    const conversation = data.conversations.find(c => c.id === selected)
    if (conversation) await room.open(conversation, data.me.id, false, page)
  }
  if (current === epoch) await sync(!!cached)
}

plugin.on('chat', pushed)
void sidebar.restore()
void start()
