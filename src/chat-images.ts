import { randomUUID } from 'node:crypto'
import {
  attachmentLimit, checkSticker, imageChunk, imageDownloadChunk, imageFilename, imageMime, imageTypes,
  stickerLimit, stickerTypes, uploadLimit,
  type ClipboardImage, type ImagePart, type ImageUpload,
} from './chat-protocol.ts'
import { readClipboardImages, type ClipboardSource } from './chat-clipboard.ts'
import type { PuresoftUserClient } from './sdk/user.ts'

const maxImage = 25 * 1024 * 1024
// Leave space for two concurrent full-size downloads after base64 encoding.
const cacheBudget = 72 * 1024 * 1024

type Kind = 'image' | 'sticker'
type Upload = Pick<ImagePart, 'convId' | 'filename' | 'mimeType'> & {
  kind: Kind
  chunks: Buffer[]
  size: number
  touched: number
}

/** All cached data and unfinished uploads are scoped to a single login. */
export class ChatImages {
  private readonly uploads = new Map<string, Upload>()
  private readonly clipboard = new Map<string, ClipboardSource>()
  private readonly cache = new Map<string, string>()
  private readonly pending = new Map<string, Promise<string>>()
  private size = 0

  constructor(
    private readonly client: PuresoftUserClient,
    private readonly signal: AbortSignal,
    private readonly readImages = readClipboardImages,
  ) {}

  async readClipboard(limit: number) {
    const images = await this.readImages(limit, this.signal)
    this.signal.throwIfAborted()
    const result: ClipboardImage[] = []
    let total = 0
    for (const image of [...this.clipboard.values(), ...images]) total += image.bytes.length
    if (total > attachmentLimit * uploadLimit || this.clipboard.size + images.length > 64) {
      throw new Error('请先发送或移除待发图片')
    }
    for (const image of images) {
      const clipboardId = randomUUID()
      this.clipboard.set(clipboardId, image)
      result.push({ clipboardId, preview: image.preview })
    }
    return result
  }

  discard(ids: string[]) {
    for (const id of ids) this.clipboard.delete(id)
    return null
  }

  private async sendImage(bytes: Buffer, filename: string, mime: string, kind: Kind) {
    this.signal.throwIfAborted()
    if (kind === 'sticker') checkSticker(mime, bytes.length)
    const media = await this.client.uploadMedia({
      kind, mime_type: mime, filename: imageFilename(filename, mime),
    }, bytes)
    this.signal.throwIfAborted()
    return media.id
  }

  async uploadSticker(input: ImageUpload) {
    const id = await this.uploadAttachment(input, 'sticker')
    if (!id) return null
    this.signal.throwIfAborted()
    return (await this.client.saveSticker(id)).sticker
  }

  async uploadAttachment(input: ImageUpload, kind: Kind = 'image') {
    if (!('clipboardId' in input)) return this.upload(input, kind)
    const image = this.clipboard.get(input.clipboardId)
    if (!image) throw new Error('请重新粘贴图片')
    const { bytes, filename } = image
    const mime_type = imageMime(bytes)
    if (!mime_type) throw new Error('图片格式不支持')
    return this.sendImage(bytes, filename, mime_type, kind)
  }

  private async upload({ uploadId, convId, offset, data, final, mimeType, filename }: ImagePart, kind: Kind) {
    const now = Date.now()
    for (const [id, upload] of this.uploads) {
      if (now - upload.touched > 90_000) this.uploads.delete(id)
    }
    const allowed = kind === 'sticker' ? stickerTypes : imageTypes
    if (!allowed.includes(mimeType) || !uploadId || uploadId.length > 64 || typeof filename !== 'string' ||
        !Number.isSafeInteger(offset) || offset < 0 || typeof final !== 'boolean' ||
        !data || data.length > imageChunk || data.length % 4 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)) {
      throw new Error('无效图片')
    }
    if (!offset && this.uploads.size < 2) {
      this.uploads.set(uploadId, { kind, convId, mimeType, filename, chunks: [], size: 0, touched: now })
    }
    const upload = this.uploads.get(uploadId)
    if (!upload || upload.kind !== kind || upload.convId !== convId || upload.mimeType !== mimeType ||
        upload.filename !== filename || offset !== upload.size) throw new Error('请重新发送图片')
    const bytes = Buffer.from(data, 'base64')
    upload.size += bytes.length
    if (upload.size > (kind === 'sticker' ? stickerLimit : uploadLimit)) {
      this.uploads.delete(uploadId)
      throw new Error(kind === 'sticker' ? '表情包不能超过 5 MiB' : '图片超过 15 MiB')
    }
    upload.chunks.push(bytes)
    upload.touched = now
    if (!final) return null
    this.uploads.delete(uploadId)
    const image = Buffer.concat(upload.chunks, upload.size)
    if (imageMime(image) !== mimeType) throw new Error('图片类型不匹配')
    return this.sendImage(image, filename, mimeType, kind)
  }

  private async download(id: string) {
    const bytes = Buffer.from(await this.client.downloadMedia(id, maxImage))
    const mime = imageMime(bytes)
    if (!mime) throw new Error('图片格式不支持')
    const url = 'data:' + mime + ';base64,' + bytes.toString('base64')
    while (this.cache.size >= 64 || this.size + url.length > cacheBudget) {
      const oldest = this.cache.keys().next().value!
      this.size -= this.cache.get(oldest)!.length
      this.cache.delete(oldest)
    }
    this.cache.set(id, url)
    this.size += url.length
    return url
  }

  async get(id: string, offset = 0) {
    let url = this.cache.get(id)
    if (url) {
      this.cache.delete(id)
      this.cache.set(id, url)
    } else {
      if (!this.pending.has(id)) {
        this.pending.set(id, this.download(id).finally(() => this.pending.delete(id)))
      }
      url = await this.pending.get(id)!
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= url.length) throw new Error('图片读取失败')
    return { data: url.slice(offset, offset + imageDownloadChunk), total: url.length }
  }
}
