import type { MediaObject } from './sdk/types.ts'
import { bindLightbox } from './chat-lightbox.ts'
import { mediaRequest } from './chat-upload.ts'
import { pasteImages, type AddImages, type Attachment } from './chat-attachments.ts'
import { action, element, get, icon, openExternal, toast } from './chat-view.ts'

const { plugin } = window.orca
const preview = get<HTMLDialogElement>('#preview')
const full = get<HTMLImageElement>('#preview img')

function showPreview(src: string) {
  full.src = src
  preview.showModal()
  const unbind = bindLightbox(preview)
  preview.addEventListener('close', () => {
    unbind()
    full.removeAttribute('src')
  }, { once: true })
}

async function loadImage(mediaId: string, button: HTMLButtonElement) {
  let uri = ''
  for (;;) {
    if (!button.isConnected) return
    const { data, total } = await mediaRequest(() =>
      plugin.request('chat.getImageData', { mediaId, offset: uri.length }, { timeoutMs: 120000 }))
    if (!data || total > 36 * 1024 * 1024) throw new Error()
    uri += data
    if (uri.length >= total) break
  }
  if (!/^data:image\/(png|gif|jpeg|webp|heic);base64,/.test(uri)) throw new Error()
  const image = element('img')
  image.alt = button.classList.contains('photo') ? '聊天图片' : ''
  image.src = uri
  await image.decode()
  if (!button.isConnected) return
  button.replaceChildren(image)
  if (button.classList.contains('photo')) {
    button.onclick = () => showPreview(image.src)
  }
}

// Decode images only when they approach the viewport. Limit concurrent transfers
// so a long scrollback cannot queue dozens of multi-megabyte RPCs at once.
const queue: HTMLButtonElement[] = []
let running = 0
function drain() {
  while (running < 2 && queue.length) {
    const button = queue.shift()!
    if (!button.isConnected) continue
    running++
    const photo = button.classList.contains('photo')
    const click = button.onclick
    button.disabled = true
    button.textContent = photo ? '载入图片…' : '…'
    void loadImage(button.dataset.id!, button).catch(() => {
      button.textContent = photo ? '重新加载图片' : '重试'
      button.onclick = () => { button.onclick = click; queue.push(button); drain() }
    }).finally(() => { button.disabled = false; running--; drain() })
  }
}

const enqueue: IntersectionObserverCallback = (entries, observer) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue
    observer.unobserve(entry.target)
    queue.push(entry.target as HTMLButtonElement)
  }
  drain()
}
const observer = new IntersectionObserver(enqueue, { root: get('#history'), rootMargin: '160px' })
// A full collection can hold 300 animated originals. Release offscreen data
// URLs and skip queued transfers when scrolling quickly through the grid.
const stickers = new IntersectionObserver(entries => {
  for (const entry of entries) {
    const tile = entry.target as HTMLButtonElement
    if (entry.isIntersecting) {
      if (!tile.hasChildNodes()) queue.push(tile)
    } else {
      const pending = queue.indexOf(tile)
      if (pending !== -1) queue.splice(pending, 1)
      if (tile.firstElementChild) {
        tile.replaceChildren()
        tile.disabled = true
      }
    }
  }
  drain()
}, { root: get('#stickerGrid'), rootMargin: '72px' })

export function observeSticker(button: HTMLButtonElement, mediaId: string) {
  button.dataset.id = mediaId
  stickers.observe(button)
}

export function forgetImages(node: HTMLElement) {
  node.querySelectorAll('.photo').forEach(item => observer.unobserve(item))
  node.querySelectorAll('.stickerTile').forEach(item => stickers.unobserve(item))
}

export function attachment(media: MediaObject) {
  if (media.kind === 'video') {
    const seconds = Math.round(media.duration_ms / 1000)
    const duration = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
    // Prepare the URL before the press, so the shell sees a real user gesture.
    let link: string | undefined
    const prepare = async () => {
      link = await plugin.request('chat.getVideoUrl', { mediaId: media.id })
      expires = Date.now() + 60 * 60 * 1000
    }
    let expires = 0
    const video = action('', async () => {
      if (link && Date.now() < expires) return openExternal(link)
      await prepare()
      toast('链接已就绪，再点一次打开')
    }, 'video')
    video.append(icon('play'), element('span', '', '视频 · ' + duration + ' ↗'))
    video.title = media.filename
    void prepare().catch(() => {})
    return video
  }
  const button = element('button', 'photo', '图片')
  button.dataset.id = media.id
  button.title = '查看大图'
  if (media.width && media.height) button.style.aspectRatio = String(Math.max(.75, Math.min(media.width / media.height, 3)))
  observer.observe(button)
  return button
}

export function discardAttachments(images: Attachment[]) {
  const ids = images.flatMap(image => 'clipboardId' in image ? [image.clipboardId] : [])
  if (ids.length) void plugin.request('chat.discardClipboardImages', { ids }).catch(() => {})
}

export function showAttachments(images: Attachment[], busy: boolean, remove: (index: number) => void) {
  const strip = get('#attachments')
  strip.hidden = !images.length
  strip.replaceChildren(...images.map((image, index) => {
    const tile = element('div', 'attachment')
    if (image.preview) {
      const thumb = element('img')
      thumb.src = image.preview
      thumb.alt = '待发送图片 ' + (index + 1)
      tile.append(thumb)
    } else {
      tile.append(icon('image'))
      if ('file' in image) tile.title = image.file.name
    }
    const close = action('移除图片 ' + (index + 1), () => remove(index), '', 'close')
    close.disabled = busy
    tile.append(close)
    return tile
  }))
}

export function bindImages(active: () => boolean, add: AddImages) {
  const picker = get<HTMLInputElement>('#picker')
  const room = get('#room')
  const drop = get('#drop')
  get('#picture').onclick = () => picker.click()
  picker.onchange = () => { add(Array.from(picker.files ?? []), false); picker.value = '' }
  document.addEventListener('paste', event => {
    if (!active() || document.querySelector('dialog[open]') || !(room.contains(event.target as Node) ||
        event.target === document.body || event.target === document.documentElement)) return
    pasteImages(event, add)
  })
  room.ondragover = event => {
    if (event.dataTransfer?.types.includes('Files')) { event.preventDefault(); drop.hidden = false }
  }
  room.ondragleave = event => { if (!room.contains(event.relatedTarget as Node | null)) drop.hidden = true }
  room.ondrop = event => {
    event.preventDefault()
    drop.hidden = true
    add(Array.from(event.dataTransfer?.files ?? []), false)
  }
  return () => { drop.hidden = true; preview.close() }
}
