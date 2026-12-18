import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'orca/testing'
import type { PluginBridgeApi } from 'orca/host'
import { imageMessage, type Attachment } from './chat-attachments.ts'
import { imageChunk, imageFilename, stickerLimit, type ImagePart, type ImageUpload } from './chat-protocol.ts'
import { chatFailure } from './chat-errors.ts'
import { ChatImages } from './chat-images.ts'
import { sendImageMessage, uploadAttachment, uploadSticker } from './chat-upload.ts'
import { Http } from './sdk/http.ts'
import type { PuresoftUserClient } from './sdk/user.ts'
import type { MediaObject } from './sdk/types.ts'

const png = Buffer.from('89504e470d0a1a0a', 'hex')
const file = new File([png, Buffer.alloc(200_000)], '', { type: 'image/png' })

test('clipboard and file uploads through the panel use JSON below 64 KiB, without an AbortSignal, then post once', async () => {
  const { signal } = new AbortController()
  const uploads: Buffer[] = []
  const images = new ChatImages({
    async uploadMedia(meta: { filename: string }, bytes: Buffer) {
      assert.equal(meta.filename, 'clipboard.png')
      uploads.push(bytes)
      return { id: 'media-' + uploads.length }
    },
  } as unknown as PuresoftUserClient, signal, async () => [{ bytes: png, filename: ' ', preview: 'no-original-bytes' }])
  const [native] = await images.readClipboard(1)
  const parts: ImagePart[] = []
  const messages: unknown[] = []
  const plugin = {
    async request(name: string, input: ImagePart | { clipboardId: string }, options: unknown) {
      assert.deepEqual(options, { timeoutMs: 120000 })
      const frame = { kind: 'req', id: 1, method: 'plugin.request', params: { name, input, ...options as object } }
      const json = JSON.stringify(frame)
      assert.deepEqual(JSON.parse(json), frame)
      assert.ok(Buffer.byteLength(json) < 64 * 1024)
      if (name === 'chat.sendMessage') { messages.push(input); return { id: 'posted' } }
      assert.equal(name, 'chat.uploadAttachment')
      if ('clipboardId' in input) assert.deepEqual(input, { clipboardId: native.clipboardId })
      else parts.push(input)
      return images.uploadAttachment(input)
    },
  } as PluginBridgeApi
  const draft: Attachment[] = [native, { file, preview: '' }]
  const payload = await imageMessage(draft, '配文', 'batch', 'original', image => uploadAttachment(plugin, 'c', image, signal))
  assert.deepEqual(uploads, [png, Buffer.from(await file.arrayBuffer())])
  assert.ok(parts.length > 2)
  assert.ok(parts.every((part, i) => part.offset === i * imageChunk * 3 / 4 && part.final === (i === parts.length - 1)))
  assert.equal(new Set(parts.map(p => p.uploadId)).size, 1)
  assert.equal((await sendImageMessage(plugin, 'c', payload, signal)).id, 'posted')
  assert.deepEqual(messages, [{ convId: 'c', payload: {
    type: 'image', media_ids: ['media-1', 'media-2'], client_msg_id: 'batch', content: '配文', reply_to_id: 'original',
  } }])
  assert.equal(imageFilename('a'.repeat(256), 'image/jpeg'), 'clipboard.jpeg')
})

test('sticker file and clipboard paths preserve animated bytes, respect the RPC budget and return a saved row', async () => {
  const { signal } = new AbortController()
  const samples = [
    ['image/gif', Buffer.from('GIF89a')],
    ['image/webp', Buffer.from('RIFF0000WEBP')],
    ['image/png', png],
    ['image/jpeg', Buffer.from('ffd8ff', 'hex')],
  ] as const
  for (const [mime, header] of samples) {
    const bytes = Buffer.concat([header, Buffer.alloc(mime === 'image/gif' ? stickerLimit - header.length : 50000)])
    let saves = 0
    const images = new ChatImages({
      async uploadMedia(input: { kind: string; mime_type: string }, data: Buffer) {
        assert.equal(input.kind, 'sticker')
        assert.equal(input.mime_type, mime)
        assert.deepEqual(data, bytes)
        return { id: 'media' }
      },
      async saveSticker(mediaId: string) {
        assert.equal(mediaId, 'media')
        saves++
        return { sticker: { id: 'saved', media_id: mediaId } }
      },
      async downloadMedia() { return header },
    } as unknown as PuresoftUserClient, signal, async () => [{ bytes, filename: 'x', preview: 'thumb' }])
    const plugin = {
      async request(name: string, input: ImageUpload, options: unknown) {
        assert.equal(name, 'chat.uploadSticker')
        assert.ok(Buffer.byteLength(JSON.stringify({ name, input, options })) < 64 * 1024)
        return images.uploadSticker(input)
      },
    } as PluginBridgeApi
    const source = new File([bytes], '动'.repeat(255), { type: mime })
    const [native] = await images.readClipboard(1)
    for (const image of [{ file: source, preview: '' }, native]) {
      assert.deepEqual(await uploadSticker(plugin, 'chat', image, signal), { id: 'saved', media_id: 'media' })
    }
    assert.equal(saves, 2)
    assert.equal((await images.get('media')).data, 'data:' + mime + ';base64,' + header.toString('base64'))
  }
})

test('sticker validation rejects mismatched, unsupported, oversized and mixed-kind uploads before presigning', async () => {
  const { signal } = new AbortController()
  const heic = Buffer.from('0000ftypheic')
  const oversized = Buffer.concat([png, Buffer.alloc(stickerLimit + 1 - png.length)])
  let attempts = 0
  const images = new ChatImages({
    async uploadMedia() { attempts++; throw new Error('unexpected upload') },
  } as unknown as PuresoftUserClient, signal, async () =>
    [heic, oversized].map(bytes => ({ bytes, filename: 'x.png', preview: '' })))
  for (const image of await images.readClipboard(2)) await assert.rejects(images.uploadSticker(image))
  const part = { convId: 'c', uploadId: 'x', filename: 'x.png', mimeType: 'image/png', offset: 0, final: true,
    data: png.toString('base64') }
  await assert.rejects(images.uploadSticker({ ...part, mimeType: 'image/heic', data: heic.toString('base64') }))
  await assert.rejects(images.uploadSticker({ ...part, mimeType: 'image/gif' }), /不匹配/)
  await assert.rejects(images.uploadSticker({ ...part, data: 'A'.repeat(imageChunk + 4) }))
  await images.uploadAttachment({ ...part, final: false })
  await assert.rejects(images.uploadSticker({ ...part, offset: png.length }))
  const step = imageChunk * 3 / 4
  for (let offset = 0; offset < oversized.length; offset += step) {
    const final = offset + step >= oversized.length
    const result = images.uploadSticker({ ...part, uploadId: 'large', final, offset,
      data: oversized.subarray(offset, offset + step).toString('base64') })
    if (final) await assert.rejects(result, /5 MiB/)
    else assert.equal(await result, null)
  }
  assert.equal(attempts, 0)
})

test('ending a session while a sticker PUT is pending prevents the subsequent save', async () => {
  const controller = new AbortController()
  let saves = 0
  const images = new ChatImages({
    async uploadMedia() { controller.abort(); return { id: 'late' } },
    async saveSticker() { saves++ },
  } as unknown as PuresoftUserClient, controller.signal)
  await assert.rejects(images.uploadSticker({
    convId: 'c', uploadId: 'x', filename: 'x.png', mimeType: 'image/png', offset: 0, final: true,
    data: png.toString('base64'),
  }), { name: 'AbortError' })
  assert.equal(saves, 0)
})

test('local cancellation stops queued chunks and ignores a completed RPC after logout', async () => {
  for (const item of [{ file, preview: '' }, { clipboardId: 'native', preview: '' }]) {
    const controller = new AbortController()
    let calls = 0
    const plugin = {
      async request() { calls++; controller.abort(); return 'late' },
    } as unknown as PluginBridgeApi
    await assert.rejects(uploadAttachment(plugin, 'c', item, controller.signal), { name: 'AbortError' })
    await assert.rejects(sendImageMessage(plugin, 'c', {}, controller.signal), { name: 'AbortError' })
    assert.equal(calls, 1)
  }
  assert.equal(chatFailure({ code: 'too_large', message: 'tok_secret' }), '请求过大')
  assert.equal(chatFailure({ name: 'DataCloneError' }), '请求序列化失败')
  assert.equal(chatFailure({ code: 'psc_demo_secret', message: 'https://x?signature' }), '未识别的错误')
})

test('Node fetch sends Buffer and Uint8Array slices to a signed PUT with the correct length, content type and no bearer', async () => {
  const received: Array<{ length?: string; type?: string; auth?: string; bytes: Buffer }> = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    received.push({
      length: req.headers['content-length'], type: req.headers['content-type'],
      auth: req.headers.authorization, bytes: Buffer.concat(chunks),
    })
    res.writeHead(req.method === 'PUT' ? 200 : 405).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const base = 'http://127.0.0.1:' + address.port
    const http = new Http(base, {})
    const padded = Buffer.concat([Buffer.from('junk'), png, Buffer.from('padding')])
    for (const view of [padded.subarray(4, 12), new Uint8Array(padded).subarray(4, 12)]) {
      const metadata = { kind: 'image' as const, filename: 'test.png', mime_type: 'image/png' }
      await http.uploadMedia({
        async presignMedia(input) {
          assert.deepEqual(input, { ...metadata, size_bytes: png.length })
          return { media_id: 'img', upload_url: base + '/put?signature=test', expires_in: 600,
            upload_headers: { 'Content-Type': 'image/png', Authorization: 'Bearer fake' } }
        },
        async completeMedia(id) { return { id } as MediaObject },
        async getMediaUrl() { throw new Error() },
      }, metadata, view)
    }
    assert.deepEqual(received, Array(2).fill({ type: 'image/png', length: '8', bytes: png, auth: undefined }))
  } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
})
