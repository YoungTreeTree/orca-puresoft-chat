import type { ConversationMember, ConversationSummary, Message } from './sdk/types.ts'
import { bindImages, discardAttachments, showAttachments } from './chat-media.ts'
import { imageMessage, prepareAttachments, type Attachment } from './chat-attachments.ts'
import { attachmentLimit } from './chat-protocol.ts'
import { messageId, sendImageMessage, uploadAttachment } from './chat-upload.ts'
import { chatFailure } from './chat-errors.ts'
import { createStickerPanel } from './chat-stickers.ts'
import { action, element, get, toast } from './chat-view.ts'

const { plugin } = window.orca
const input = get<HTMLTextAreaElement>('#input')
const send = get<HTMLButtonElement>('#send')
const mentions = get('#mentions')
const quote = get('#quote')

type Draft = {
  text: string
  reply?: Message
  id?: string
  images: Attachment[]
  preparing?: Promise<void>
  sending?: AbortController
  progress?: string
}

const emptyDraft = (): Draft => ({ text: '', images: [] })

export function createComposer(received: (message: Message) => void) {
  let room: ConversationSummary | undefined
  let me = ''
  const drafts = new Map<string, Draft>()
  let draft = emptyDraft()
  let selected = 0
  let matches: ConversationMember[] = []
  let start = 0
  let typingTimer = 0
  let lastTyped = 0
  const resetImages = bindImages(() => !!room, addImages)
  const stickers = createStickerPanel(() => room?.id, insert, sendSticker)

  function displayImages() {
    const busy = !!draft.sending
    input.readOnly = busy
    for (const selector of ['#picture', '#express', '#workspace', '#mention', '#quote button']) {
      get<HTMLButtonElement>(selector).disabled = busy
    }
    get('#uploadStatus').textContent = draft.progress || (draft.preparing ? '读取中…' : '')
    showAttachments(draft.images, busy, index => {
      discardAttachments(draft.images.splice(index, 1))
      draft.id = undefined
      displayImages()
      input.focus()
    })
    resize()
  }

  function addImages(files: File[], fallback: boolean) {
    if (!room || draft.sending) return
    const target = draft
    const id = room.id
    const job = (target.preparing ?? Promise.resolve()).then(async () => {
      if (drafts.get(id) !== target) return
      const images = await prepareAttachments(files, fallback, attachmentLimit - target.images.length,
        limit => plugin.request('chat.readClipboardImages', { limit }, { timeoutMs: 20000 }), toast)
      if (drafts.get(id) !== target) { discardAttachments(images); return }
      if (!images.length) return
      target.images.push(...images)
      target.id = undefined
      if (draft === target) { hide(); input.focus() }
    }).catch(() => {
      if (draft === target) toast('读取图片失败，请重试或选择图片文件')
    }).finally(() => {
      if (target.preparing === job) target.preparing = undefined
      if (draft === target) displayImages()
    })
    target.preparing = job
    displayImages()
  }

  function typing(on: boolean) {
    if (!room) return
    clearTimeout(typingTimer)
    if (on) typingTimer = window.setTimeout(() => typing(false), 3400)
    if (on ? Date.now() - lastTyped < 2100 : !lastTyped) return
    lastTyped = on ? Date.now() : 0
    void plugin.request('chat.sendTyping', { convId: room.id, isTyping: on }).catch(() => {})
  }

  function hide() {
    matches = []
    mentions.hidden = true
    mentions.replaceChildren()
  }

  function resize() {
    input.style.height = 'auto'
    input.style.height = Math.min(160, input.scrollHeight) + 'px'
    send.disabled = !!draft.preparing || !!draft.sending || (!input.value.trim() && !draft.images.length)
  }
  // Toggling the list can rewrap a draft without an input event.
  new ResizeObserver(resize).observe(get('#room'))

  function edit() {
    draft.text = input.value
    draft.id = undefined
    typing(!!input.value)
    resize()
  }

  function insert(text: string, from = input.selectionStart) {
    if (draft.sending) return
    if (input.value.length - (input.selectionEnd - from) + text.length > input.maxLength) {
      toast('消息过长')
      return
    }
    input.setRangeText(text, from, input.selectionEnd, 'end')
    input.focus()
    edit()
    hide()
  }

  function choose(member: ConversationMember) {
    insert('@' + member.username + ' ', start)
  }

  function suggest() {
    hide()
    if (room?.type !== 'group' || input.selectionStart !== input.selectionEnd) return
    const found = /@([^@\s]{0,64})$/.exec(input.value.slice(0, input.selectionStart))
    if (!found) return
    start = found.index
    const term = found[1].toLowerCase()
    matches = room.members.filter(member => member.user_id !== me &&
      (member.username.toLowerCase().includes(term) || member.display_name.toLowerCase().includes(term)))
      .sort((a, b) => Number(b.type === 'bot') - Number(a.type === 'bot'))
    if (!matches.length) return
    selected = 0
    for (const member of matches) {
      const row = action('', () => choose(member), 'candidate')
      row.append(element('span', 'grow', member.display_name), element('small', '', '@' + member.username))
      if (member.type === 'bot') row.append(element('b', 'tag', 'Bot'))
      row.onmousedown = event => event.preventDefault()
      row.setAttribute('role', 'option')
      mentions.append(row)
    }
    mentions.hidden = false
    highlight()
  }

  function highlight() {
    Array.from(mentions.children).forEach((item, i) => item.setAttribute('aria-selected', String(i === selected)))
    mentions.children[selected]?.scrollIntoView({ block: 'nearest' })
  }

  function reply(message?: Message) {
    if (draft.reply !== message) draft.id = undefined
    draft.reply = message
    quote.hidden = !message
    get('#quote span').textContent = message
      ? message.sender.display_name + ' · ' + (message.type === 'sticker' ? '[表情]' : message.content || '附件') : ''
    if (message) input.focus()
  }

  async function sendSticker(mediaId: string, signal: AbortSignal) {
    if (!room || draft.sending) return
    const pending = draft
    const reference = pending.reply
    input.focus()
    const message = await sendImageMessage(plugin, room.id, {
      type: 'sticker', media_ids: [mediaId], client_msg_id: messageId(),
      ...(reference && { reply_to_id: reference.id }),
    }, signal)
    if (reference && pending.reply === reference) {
      pending.reply = undefined
      pending.id = undefined
      if (pending === draft) reply()
    }
    received(message)
  }

  async function submitImages(convId: string, pending: Draft, clientId: string) {
    if (Array.from(pending.text).length > 4000) { toast('图片配文不能超过 4000 个字'); return }
    const controller = pending.sending = new AbortController()
    displayImages()
    let stage = '上传图片'
    try {
      const payload = await imageMessage(pending.images, pending.text, clientId, pending.reply?.id, (image, index) => {
        pending.progress = `上传中 ${index + 1}/${pending.images.length}`
        if (draft === pending) get('#uploadStatus').textContent = pending.progress
        return uploadAttachment(plugin, convId, image, controller.signal)
      })
      stage = '发送图片消息'
      const message = await sendImageMessage(plugin, convId, payload, controller.signal)
      if (drafts.get(convId) !== pending) return
      discardAttachments(pending.images)
      const next = emptyDraft()
      drafts.set(convId, next)
      if (draft === pending) {
        draft = next
        input.value = ''
        reply()
        displayImages()
        input.focus()
      }
      received(message)
    } catch (error) {
      if (!controller.signal.aborted) toast(stage + '失败（' + chatFailure(error) + '），已保留草稿')
    } finally {
      pending.progress = undefined
      pending.sending = undefined
      if (draft === pending) displayImages()
    }
  }

  async function submit() {
    if (!room || draft.sending || draft.preparing || (!input.value.trim() && !draft.images.length)) return
    const { id: convId } = room
    const pending = draft
    pending.id ??= messageId()
    typing(false)
    hide()
    if (pending.images.length) return submitImages(convId, pending, pending.id)
    draft = emptyDraft()
    drafts.set(convId, draft)
    input.value = ''
    reply()
    resize()
    input.focus()
    try {
      const message = await plugin.request('chat.sendMessage', {
        convId, payload: {
          content: pending.text, client_msg_id: pending.id,
          ...(pending.reply && { reply_to_id: pending.reply.id }),
        },
      })
      if (drafts.has(convId)) received(message)
    } catch {
      const saved = drafts.get(convId)
      if (!saved) return
      // Keep text typed while the request was in flight.
      if (saved.text || saved.images.length || saved.preparing) {
        saved.text = pending.text + (saved.text ? '\n' + saved.text : '')
        saved.id = undefined
      } else Object.assign(saved, pending)
      if (room?.id === convId) { input.value = saved.text; reply(saved.reply); resize() }
      toast('发送失败，已保留草稿')
    }
  }

  get('#quote button').onclick = () => reply()
  get('#workspace').onclick = async () => {
    const id = room?.id
    try {
      const text = await plugin.request('chat.getWorkspaceContext')
      if (id !== room?.id) return
      if (text) insert(text + ' ')
      else toast('当前没有活跃工作区')
    } catch { toast('读取工作区失败') }
  }
  get('#mention').onclick = () => { insert('@'); suggest() }
  input.oninput = event => { edit(); if (!(event as InputEvent).isComposing) suggest() }
  input.addEventListener('compositionstart', hide)
  input.addEventListener('compositionend', suggest)
  input.onclick = suggest
  input.onblur = hide
  input.onkeydown = e => {
    if (e.isComposing || e.keyCode === 229) return
    if (matches.length) {
      if (e.key === 'Escape') { e.preventDefault(); hide(); return }
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault()
        selected = (selected + matches.length + (e.key === 'ArrowUp' ? -1 : 1)) % matches.length
        highlight()
        return
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault()
        choose(matches[selected])
        return
      }
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) hide()
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void submit() }
  }
  send.onclick = submit

  function open(next?: ConversationSummary, self = '') {
    stickers.close()
    typing(false)
    hide()
    room = next
    me = self
    draft = (next && drafts.get(next.id)) || emptyDraft()
    if (next) drafts.set(next.id, draft)
    input.value = draft.text
    reply(draft.reply)
    get('#mention').hidden = next?.type !== 'group'
    displayImages()
    if (next) input.focus()
  }

  return {
    open, saveSticker: stickers.saveSticker, reply(message: Message) { if (!draft.sending) reply(message) },
    refresh(next: ConversationSummary) { if (room?.id === next.id) room = next },
    recall(id: string) {
      for (const saved of drafts.values()) if (saved.reply?.id === id) saved.reply = undefined
      if (!draft.reply) reply()
    },
    clear() {
      stickers.clear()
      for (const saved of drafts.values()) {
        saved.sending?.abort()
        discardAttachments(saved.images)
      }
      open()
      drafts.clear()
      resetImages()
    },
  }
}
