import type { StorageApi } from 'orca'
import type { MediaObject } from './sdk/types.ts'

const key = 'chat:inlineImages'

export function attachmentName(media: Pick<MediaObject, 'kind' | 'filename' | 'mime_type'>) {
  const name = media.filename?.trim()
  if (name) return name
  if (media.kind === 'video') return 'video.mp4'
  const sticker = media.kind === 'sticker'
  const extension = media.mime_type?.match(/^image\/(png|jpeg|webp|gif|heic)$/)?.[1]
  return (sticker ? 'sticker.' : 'image.') + (extension || (sticker ? 'webp' : 'png'))
}

export function bindMediaMode(button: HTMLButtonElement, storage: Pick<StorageApi, 'get' | 'set'>,
  changed: (inline: boolean) => void) {
  let inline = false
  let saving: Promise<void> | undefined

  function display(next: boolean) {
    button.textContent = next ? '显示原图' : '附件缩略'
    button.title = next ? '切换为附件缩略' : '切换为显示原图'
    button.setAttribute('aria-pressed', String(next))
    if (inline === next) return
    inline = next
    changed(next)
  }

  display(false)
  button.onclick = () => {
    const next = !inline
    display(next)
    saving = (saving ?? Promise.resolve()).then(() => storage.set(key, next)).catch(() => {})
    return saving
  }
  return storage.get(key).then(saved => {
    if (!saving) display(saved === true)
  }).catch(() => {})
}
