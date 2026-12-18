import type { PluginBridgeApi } from 'orca/host'
import type { Attachment } from './chat-attachments.ts'
import { checkSticker, imageChunk, imageFilename, imageMime, type ImageUpload } from './chat-protocol.ts'
import type { UserMessage } from './sdk/types.ts'

// Orca can give isolated frames an opaque origin without randomUUID().
export function messageId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
}

// Keep cancellation local to the frame. Only JSON and the timeout cross the RPC boundary.
const options = { timeoutMs: 120000 }

// Retry explicit host budget refusals only. Check again after backoff and
// after the RPC so logout cannot start another chunk or submit a stale draft.
export async function mediaRequest<T>(request: () => Promise<T>, signal?: AbortSignal) {
  for (let retry = 0; ; retry++) {
    signal?.throwIfAborted()
    try {
      const value = await request()
      signal?.throwIfAborted()
      return value
    } catch (error) {
      signal?.throwIfAborted()
      const refusal = error as { code?: string; retryAfterMs?: number }
      if (refusal?.code !== 'rate_limited' || retry >= 3) throw error
      await new Promise(resolve => setTimeout(resolve, refusal.retryAfterMs ?? 10_000))
    }
  }
}

async function uploadParts<T>(convId: string, image: Attachment, signal: AbortSignal,
  upload: (part: ImageUpload) => Promise<T | null>,
) {
  if ('clipboardId' in image) {
    const id = await upload({ clipboardId: image.clipboardId })
    if (!id) throw new Error('未收到图片 ID')
    return id
  }
  const { file } = image
  const uploadId = messageId()
  const step = imageChunk * 3 / 4
  const filename = imageFilename(file.name, file.type)
  for (let offset = 0; offset < file.size; offset += step) {
    signal.throwIfAborted()
    const bytes = new Uint8Array(await file.slice(offset, offset + step).arrayBuffer())
    signal.throwIfAborted()
    let chars = ''
    for (let i = 0; i < bytes.length; i += 8192) chars += String.fromCharCode(...bytes.subarray(i, i + 8192))
    const id = await upload({
      convId, uploadId, offset, data: btoa(chars), filename, mimeType: file.type, final: offset + step >= file.size,
    })
    if (id) return id
  }
  throw new Error('未收到图片 ID')
}

export function uploadAttachment(plugin: PluginBridgeApi, convId: string, image: Attachment, signal: AbortSignal) {
  return uploadParts(convId, image, signal, part =>
    mediaRequest(() => plugin.request('chat.uploadAttachment', part, options), signal))
}

export async function uploadSticker(plugin: PluginBridgeApi, convId: string, image: Attachment, signal: AbortSignal) {
  if ('file' in image) {
    const { file } = image
    const mime = imageMime(new Uint8Array(await file.slice(0, 12).arrayBuffer())) ?? ''
    checkSticker(mime, file.size)
    if (file.type && file.type !== mime) throw new Error('图片类型不匹配')
    if (!file.type) image = { ...image, file: new File([file], file.name, { type: mime }) }
  }
  return uploadParts(convId, image, signal, part =>
    mediaRequest(() => plugin.request('chat.uploadSticker', part, options), signal))
}

export function sendImageMessage(plugin: PluginBridgeApi, convId: string, payload: UserMessage, signal: AbortSignal) {
  return mediaRequest(() => plugin.request('chat.sendMessage', { convId, payload }, options), signal)
}
