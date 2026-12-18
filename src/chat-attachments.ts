import { attachmentLimit, imageMime, uploadLimit, type ClipboardImage } from './chat-protocol.ts'
import type { UserMessage } from './sdk/types.ts'

export type Attachment = (ClipboardImage | { file: File; preview: string }) & { mediaId?: string }
export type AddImages = (files: File[], fallback: boolean) => void

// Clipboard files must be captured synchronously, before Chromium clears the paste event.
export function pasteImages(event: Pick<ClipboardEvent, 'clipboardData' | 'preventDefault'>, add: AddImages) {
  const data = event.clipboardData
  const files = new Map<string, File>()
  function collect(file: File | null) {
    if (!file || (file.type && !file.type.startsWith('image/') && file.type !== 'application/octet-stream')) return
    // Chromium can wrap the same clipboard bytes in two Files with different timestamps.
    files.set(JSON.stringify([file.name, file.size]), file)
  }
  for (const item of Array.from(data?.items ?? [])) {
    if (item.kind !== 'file') continue
    try { collect(item.getAsFile()) } catch { /* A sandbox may expose the item but deny access. */ }
  }
  for (const file of Array.from(data?.files ?? [])) collect(file)
  const fallback = !data?.getData('text/plain') || data.types.includes('Files')
  if (!files.size && !fallback) return
  event.preventDefault()
  add([...files.values()], fallback)
}

export async function normalizeFile(file: File): Promise<Attachment> {
  if (file.size > uploadLimit) throw new Error('单张图片不能超过 15 MiB')
  const mime = imageMime(new Uint8Array(await file.slice(0, 12).arrayBuffer()))
  if (!mime && (file.type === 'image/svg+xml' || /\.svgz?$/i.test(file.name))) throw new Error('不支持矢量图')
  const bitmap = await createImageBitmap(file).catch(() => null)
  if (!bitmap && !mime) throw new Error('无法解码图片')
  let preview = ''
  try {
    if (mime) {
      if (file.type !== mime) file = new File([file], file.name, { type: mime })
    } else if (bitmap) {
      if (bitmap.width * bitmap.height > 40_000_000) throw new Error('图片尺寸过大')
      const canvas = document.createElement('canvas')
      canvas.width = bitmap.width
      canvas.height = bitmap.height
      canvas.getContext('2d')!.drawImage(bitmap, 0, 0)
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
      if (!blob || blob.size > uploadLimit) throw new Error('转换 PNG 失败或图片超过 15 MiB')
      file = new File([blob], (file.name || 'clipboard').replace(/\.[^.]*$/, '') + '.png', { type: 'image/png' })
    }
    if (bitmap) {
      const thumb = document.createElement('canvas')
      const scale = Math.min(1, 100 / Math.max(bitmap.width, bitmap.height))
      thumb.width = Math.max(1, Math.round(bitmap.width * scale))
      thumb.height = Math.max(1, Math.round(bitmap.height * scale))
      thumb.getContext('2d')!.drawImage(bitmap, 0, 0, thumb.width, thumb.height)
      preview = thumb.toDataURL('image/png')
    }
    return { file, preview }
  } finally { bitmap?.close() }
}

export async function prepareAttachments(files: File[], fallback: boolean, limit: number,
  read: (limit: number) => Promise<ClipboardImage[]>, warn: (message: string) => void,
) {
  if (files.length > limit || !limit) warn(`每条消息最多 ${attachmentLimit} 张图片`)
  const images: Attachment[] = []
  if (!limit) return images
  let failure = ''
  for (const file of files.slice(0, limit)) {
    try { images.push(await normalizeFile(file)) }
    catch (error) { failure = error instanceof Error ? error.message : '无法读取图片' }
  }
  if (!images.length && fallback) images.push(...await read(limit))
  if (failure && (!images.length || images.length < Math.min(files.length, limit))) warn(failure)
  return images
}

// Retain completed media IDs in the draft so retrying a failed batch only uploads missing images.
export async function imageMessage(images: Attachment[], content: string, clientId: string, replyId: string | undefined,
  upload: (image: Attachment, index: number) => Promise<string>,
): Promise<UserMessage> {
  if (!images.length || images.length > attachmentLimit || Array.from(content).length > 4000) throw new Error('无效图片消息')
  const media_ids: string[] = []
  for (const [index, image] of images.entries()) {
    image.mediaId ??= await upload(image, index)
    media_ids.push(image.mediaId)
  }
  return { type: 'image', content, media_ids, client_msg_id: clientId, ...(replyId && { reply_to_id: replyId }) }
}
