import type { MediaObject, Sticker } from './sdk/types.ts'
import { attachmentLimit, checkSticker } from './chat-protocol.ts'
import { pasteImages, type Attachment } from './chat-attachments.ts'
import { discardAttachments, forgetImages, observeSticker } from './chat-media.ts'
import { mediaRequest, uploadSticker } from './chat-upload.ts'
import { action, element, get, toast } from './chat-view.ts'
import { chatFailure } from './chat-errors.ts'

const emoji = [
  '😀', '😆', '😂', '🥹', '😊', '😍', '😘', '😎',
  '🤔', '🤭', '🫡', '😅', '😮', '🥺', '😭', '😴',
  '👍', '👎', '👏', '🙌', '🤝', '🙏', '👌', '💪',
  '❤️', '💕', '🎉', '✨', '🔥', '🌹', '☕', '🍻',
  '👀', '🐱', '🐶', '🌞', '🌙', '🚀', '✅', '💯',
]

export function createStickerPanel(
  conversation: () => string | undefined,
  insert: (text: string) => void,
  send: (mediaId: string, signal: AbortSignal) => Promise<void>,
) {
  const { plugin } = window.orca
  const trigger = get('#express')
  const panel = get('#expressions')
  const emojiTab = get('#emojiTab')
  const stickerTab = get('#stickerTab')
  const emojis = get('#emojiGrid')
  const collection = get('#myStickers')
  const grid = get('#stickerGrid')
  const picker = get<HTMLInputElement>('#stickerPicker')
  const add = get<HTMLButtonElement>('#stickerAdd')
  const paste = get<HTMLButtonElement>('#stickerPaste')
  const manage = get<HTMLButtonElement>('#stickerManage')
  const progress = get('#stickerProgress')
  let session = new AbortController()
  let revision = 0
  let items: Sticker[] | undefined
  let managing = false

  function resetGrid() {
    forgetImages(grid)
    grid.replaceChildren()
  }

  function setManaging(on: boolean) {
    managing = on
    manage.textContent = on ? '完成' : '管理'
    manage.setAttribute('aria-pressed', String(on))
    grid.classList.toggle('managing', on)
    grid.querySelectorAll<HTMLElement>('.stickerTile').forEach(tile => { tile.inert = on })
  }

  function close() {
    trigger.setAttribute('aria-expanded', 'false')
    panel.hidden = true
    setManaging(false)
    resetGrid()
  }

  async function remove(sticker: Sticker) {
    const { signal } = session
    try {
      await mediaRequest(() => plugin.request('chat.deleteSticker', { stickerId: sticker.id }), signal)
      items = items?.filter(item => item.id !== sticker.id)
      render()
      void refresh()
    } catch { if (!signal.aborted) toast('删除表情包失败，请重试') }
  }

  function render() {
    if (panel.hidden || collection.hidden) return
    resetGrid()
    manage.disabled = !items?.length
    if (!items?.length) {
      setManaging(false)
      grid.append(element('p', 'hint', items ? '还没有表情包，试试添加或粘贴图片' : '正在加载…'))
      return
    }
    for (const sticker of items) {
      const cell = element('div', 'stickerCell')
      const tile = action('', async () => {
        if (managing) return
        close()
        const { signal } = session
        try { await send(sticker.media_id, signal) }
        catch (error) { if (!signal.aborted) toast('发送表情失败（' + chatFailure(error) + '）') }
      }, 'stickerTile')
      tile.title = sticker.label || '发送表情'
      tile.setAttribute('aria-label', sticker.label ? '发送表情 ' + sticker.label : '发送表情')
      tile.inert = managing
      tile.disabled = true
      observeSticker(tile, sticker.media_id)
      const del = action('删除表情包', () => remove(sticker), 'stickerDelete', 'close')
      cell.append(tile, del)
      grid.append(cell)
    }
  }

  async function refresh() {
    const current = ++revision
    try {
      const next = await mediaRequest(() => plugin.request('chat.listStickers'), session.signal)
      if (current !== revision) return
      // A fresh signed URL alone shouldn't restart visible animations or interrupt a click.
      const previous = items
      if (previous?.length === next.length && next.every((s, i) =>
        previous[i].id === s.id && previous[i].media_id === s.media_id && previous[i].label === s.label)) return
      items = next
      render()
    } catch {
      if (current !== revision || panel.hidden || collection.hidden) return
      if (items) { toast('表情包同步失败'); return }
      resetGrid()
      grid.append(action('加载失败，点击重试', refresh, 'hint'))
    }
  }

  function select(personal: boolean) {
    for (const tab of [emojiTab, stickerTab]) {
      const selected = (tab === stickerTab) === personal
      tab.setAttribute('aria-selected', String(selected))
      tab.tabIndex = selected ? 0 : -1
    }
    emojis.hidden = personal
    collection.hidden = !personal
    setManaging(false)
    if (personal) {
      render()
      void refresh()
    } else resetGrid()
  }

  function busy(text: string) {
    add.disabled = paste.disabled = !!text
    progress.textContent = text
  }

  async function importImages(files: File[]) {
    const convId = conversation()
    if (!convId || add.disabled) return
    const { signal } = session
    busy('读取中…')
    let sources: Attachment[] = []
    let saved = 0
    let error = ''
    try {
      sources = files.length ? files.map(file => ({ file, preview: '' }))
        : await mediaRequest(() => plugin.request('chat.readClipboardImages', { limit: attachmentLimit },
          { timeoutMs: 20000 }), signal)
      if (!sources.length) { toast('剪贴板中没有可用的图片'); return }
      for (const [index, source] of sources.entries()) {
        signal.throwIfAborted()
        busy((index + 1) + '/' + sources.length)
        try { await uploadSticker(plugin, convId, source, signal); saved++ }
        catch (cause) { error = chatFailure(cause) }
      }
      if (signal.aborted) return
      if (saved) void refresh()
      const result = '已添加 ' + saved + ' 个表情包'
      if (!error) toast(result)
      else toast((saved ? result + '，' : '') + (sources.length - saved) + ' 个添加失败（' + error + '）')
    } catch { if (!signal.aborted) toast('读取图片失败，请重试') }
    finally {
      if (!signal.aborted) {
        busy('')
        discardAttachments(sources)
      }
    }
  }

  async function saveSticker(media: MediaObject) {
    const { signal } = session
    try {
      checkSticker(media.mime_type, media.size_bytes)
      const result = await mediaRequest(() => plugin.request('chat.saveSticker', { mediaId: media.id }), signal)
      toast(result.already_exists ? '已在表情包中' : '已存为表情包')
      void refresh()
    } catch (error) { if (!signal.aborted) toast('收藏失败（' + chatFailure(error) + '）') }
  }

  function fit() {
    if (!panel.hidden) panel.style.maxHeight = Math.max(0, get('footer').getBoundingClientRect().top - 16) + 'px'
  }
  new ResizeObserver(fit).observe(get('footer'))
  window.addEventListener('resize', fit)
  trigger.onclick = () => {
    if (!panel.hidden) { close(); return }
    trigger.setAttribute('aria-expanded', 'true')
    panel.hidden = false
    fit()
    select(!collection.hidden)
    const tab = collection.hidden ? emojiTab : stickerTab
    tab.focus({ preventScroll: true })
  }
  document.addEventListener('pointerdown', event => {
    const target = event.target as Node
    if (!panel.hidden && !panel.contains(target) && !trigger.contains(target)) close()
  })
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || panel.hidden || event.isComposing) return
    event.preventDefault()
    close()
    get('#input').focus()
  })
  for (const value of emoji) emojis.append(action(value, () => { close(); insert(value) }, 'emoji'))
  emojiTab.onclick = () => select(false)
  stickerTab.onclick = () => select(true)
  get('.expressionTabs').onkeydown = event => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    event.preventDefault()
    const next = collection.hidden ? stickerTab : emojiTab
    next.click()
    next.focus()
  }
  manage.onclick = () => setManaging(!managing)
  add.onclick = () => picker.click()
  picker.onchange = () => {
    const files = Array.from(picker.files ?? [])
    picker.value = ''
    if (files.length) void importImages(files)
  }
  paste.onclick = () => importImages([])
  panel.onpaste = event => {
    if (collection.hidden) return
    event.stopPropagation()
    pasteImages(event, files => void importImages(files))
  }

  return {
    close, saveSticker,
    clear() {
      session.abort()
      session = new AbortController()
      ++revision
      items = undefined
      picker.value = ''
      busy('')
      close()
      select(false)
    },
  }
}
