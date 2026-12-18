import type { MediaObject } from './sdk/types.ts'
import { bindLightbox } from './chat-lightbox.ts'
import { attachmentName } from './chat-media-mode.ts'
import { videoLimit } from './chat-protocol.ts'
import { mediaRequest } from './chat-upload.ts'
import { pasteImages, type AddImages, type Attachment } from './chat-attachments.ts'
import { action, element, get, icon, openExternal, toast } from './chat-view.ts'

const { plugin } = window.orca
const preview = get<HTMLDialogElement>('#preview')
const full = get<HTMLImageElement>('#preview img')

function showPreview(src: string, save: () => Promise<void>) {
  const saveButton = action('存为表情包', save, '', 'saveSticker')
  get('#preview .lightbox-tools').prepend(saveButton)
  full.src = src
  preview.showModal()
  const unbind = bindLightbox(preview)
  preview.addEventListener('close', () => {
    unbind()
    saveButton.remove()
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
  if (button.isConnected) return image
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
    void loadImage(button.dataset.id!, button).then(image => {
      if (image) button.replaceChildren(image)
    }).catch(() => {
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

const videoPreview = get<HTMLDialogElement>('#videoPreview')

async function playVideo(media: MediaObject) {
  const video = get<HTMLVideoElement>('#videoPreview video')
  const external = get<HTMLButtonElement>('#videoPreview .external')
  const status = get('#videoPreview [role=status]')
  const controller = new AbortController()
  const { signal } = controller
  let url = ''
  get('#videoPreview strong').textContent = attachmentName(media)
  get('#videoPreview button[title]').onclick = () => videoPreview.close()
  external.hidden = !window.orca.shell
  external.disabled = true
  function failed() {
    video.hidden = true
    status.textContent = '无法预览此视频，请重试或在外部打开'
  }
  video.onerror = failed
  status.textContent = '正在载入视频…'
  videoPreview.showModal()
  videoPreview.addEventListener('close', () => {
    controller.abort()
    external.onclick = video.onerror = null
    video.hidden = true
    video.pause()
    video.removeAttribute('src')
    video.load()
    if (url) URL.revokeObjectURL(url)
  }, { once: true })

  // A fresh signed link is also available for codecs the host cannot play.
  if (window.orca.shell) void plugin.request('chat.getVideoUrl', { mediaId: media.id }).then(link => {
    if (signal.aborted) return
    external.disabled = false
    external.onclick = () => openExternal(link).catch(() => toast('视频链接打开失败'))
  }).catch(() => {})

  try {
    const chunks: Blob[] = []
    let offset = 0
    for (;;) {
      const { data, total } = await mediaRequest(() =>
        plugin.request('chat.getVideoData', { mediaId: media.id, offset }, { timeoutMs: 120000 }), signal)
      if (!data || total > videoLimit) throw new Error()
      const decoded = atob(data)
      const bytes = new Uint8Array(decoded.length)
      for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i)
      chunks.push(new Blob([bytes]))
      offset += bytes.length
      if (offset >= total) break
      status.textContent = '正在载入视频 ' + Math.floor(100 * offset / total) + '%'
    }
    const type = ['video/mp4', 'video/quicktime', 'video/webm'].includes(media.mime_type) ? media.mime_type : 'video/mp4'
    url = URL.createObjectURL(new Blob(chunks, { type }))
    status.textContent = ''
    video.hidden = false
    video.src = url
  } catch { if (!signal.aborted) failed() }
}

export function attachment(media: MediaObject, inline: boolean, save: () => Promise<void>) {
  const video = media.kind === 'video'
  const name = attachmentName(media)
  if (video || !inline) {
    const button = action('', async () => {
      if (video) return playVideo(media)
      const image = await loadImage(media.id, button)
      if (image && !button.closest('[hidden]') && !document.querySelector('dialog[open]')) {
        showPreview(image.src, save)
      }
    }, 'fileTile')
    button.title = (video ? '播放视频 · ' : '查看大图 · ') + name
    button.setAttribute('aria-label', button.title)
    button.append(icon(video ? 'play' : 'image'), element('span', '', name))
    return button
  }
  const button = element('button', 'photo', '图片')
  button.dataset.id = media.id
  button.title = '查看大图 · ' + name
  button.disabled = true
  button.onclick = () => showPreview(button.querySelector('img')!.src, save)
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
  return () => { drop.hidden = true; preview.close(); videoPreview.close() }
}
