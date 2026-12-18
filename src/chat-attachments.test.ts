import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'orca/testing'
import { imageMessage, normalizeFile, pasteImages, prepareAttachments, type Attachment } from './chat-attachments.ts'
import { pasteboardReader } from './chat-clipboard.ts'
import { ChatImages } from './chat-images.ts'
import { imageMime, type ClipboardImage } from './chat-protocol.ts'
import type { PuresoftUserClient } from './sdk/user.ts'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAAEklEQVR4nGNoWL0MD2IYlcaGAPMNtaW1v1hDAAAAAElFTkSuQmCC'
const file = new File([Buffer.from(png, 'base64')], 'shot.png')
const native: ClipboardImage = { clipboardId: 'native', preview: 'data:image/png;base64,' + png }

function paste(items: File[], files: File[], text = '', types: string[] = []) {
  let prevented = false
  const calls: { files: File[]; fallback: boolean }[] = []
  const data = {
    items: items.map(image => ({ kind: 'file', getAsFile: () => image })),
    files, types, getData: (type: string) => type === 'text/plain' ? text : '',
  }
  pasteImages({
    clipboardData: data as unknown as DataTransfer,
    preventDefault() { prevented = true },
  }, (files, fallback) => calls.push({ files, fallback }))
  return { prevented, calls }
}

test('paste captures items and files synchronously, deduplicates both views and leaves plain text alone', () => {
  const copy = new File([file], file.name, { lastModified: file.lastModified + 5 })
  const second = new File([file], 'another.png')
  assert.deepEqual(paste([file], []).calls[0].files, [file])
  assert.deepEqual(paste([], [file]).calls[0].files, [file])
  const both = paste([file], [copy, second], 'filename')
  assert.equal(both.prevented, true)
  assert.deepEqual(both.calls[0].files.map(f => f.name), ['shot.png', 'another.png'])
  for (const value of ['normal text', '  ', 'shot.png']) {
    assert.deepEqual(paste([], [], value, ['text/plain']), { prevented: false, calls: [] })
  }
})

test('empty clipboard events and Finder filename placeholders use the worker fallback without uploading', async () => {
  let reads = 0
  for (const event of [paste([], []), paste([], [], 'shot.png', ['Files'])]) {
    const [{ files, fallback }] = event.calls
    const images = await prepareAttachments(files, fallback, 4, async limit => {
      reads++
      assert.equal(limit, 4)
      return [native]
    }, assert.fail)
    assert.deepEqual(images, [native])
  }
  assert.equal(reads, 2)
  let warning = ''
  assert.deepEqual(await prepareAttachments([], true, 0, async () => assert.fail(), s => { warning = s }), [])
  assert.match(warning, /9/)
})

test('binary signatures override MIME metadata and decoded bitmaps produce bounded PNG thumbnails', async () => {
  for (const [header, mime] of [
    ['ffd8ff', 'image/jpeg'], ['474946383961', 'image/gif'], ['524946460000000057454250', 'image/webp'],
    ['000000006674797068656963', 'image/heic'],
  ]) assert.equal(imageMime(Buffer.from(header, 'hex')), mime)
  assert.equal(imageMime(Buffer.from('<svg/>')), undefined)
  const draws: number[][] = []
  const canvas = {
    width: 0, height: 0,
    getContext() { return { drawImage: () => draws.push([this.width, this.height]) } },
    toDataURL: () => native.preview,
    toBlob: (done: (image: Blob) => void) => done(file),
  }
  const globals = Object.getOwnPropertyDescriptors(globalThis)
  Object.assign(globalThis, {
    createImageBitmap: async () => ({ width: 600, height: 300, close() {} }),
    document: { createElement: () => ({ ...canvas }) },
  })
  try {
    const images = await prepareAttachments([file, new File([file], 'test.jpeg', { type: 'image/jpg' })], true, 9,
      async () => assert.fail('no fallback when the browser supplied an image'), assert.fail)
    assert.deepEqual(images.map(image => 'file' in image && image.file.type), ['image/png', 'image/png'])
    assert.deepEqual(images.map(image => image.preview), [native.preview, native.preview])
    const bmp = await normalizeFile(new File(['BM'], 'scan.bmp', { type: 'image/bmp' }))
    assert.ok('file' in bmp)
    assert.equal(bmp.file.type, 'image/png')
    assert.equal(bmp.file.name, 'scan.png')
    assert.deepEqual(draws, [[100, 50], [100, 50], [600, 300], [100, 50]])
    await assert.rejects(normalizeFile(new File(['<svg/>'], 'a.svg')))
  } finally {
    for (const key of ['createImageBitmap', 'document'] as const) {
      if (globals[key]) Object.defineProperty(globalThis, key, globals[key])
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})

test('draft retries retain uploads, caption, reply and order in one message, including image-only sends', async () => {
  const images: Attachment[] = [{ file, preview: native.preview }, { ...native }]
  const make = (upload: (image: Attachment, index: number) => Promise<string>) =>
    imageMessage(images, '更新截图', 'client', 'quote', upload)
  await assert.rejects(make(async (_, i) => { if (i) throw new Error('offline'); return 'one' }))
  assert.equal(images.length, 2)
  const payload = await make(async (_, i) => { assert.equal(i, 1); return 'two' })
  assert.deepEqual(payload, {
    type: 'image', content: '更新截图', client_msg_id: 'client', reply_to_id: 'quote', media_ids: ['one', 'two'],
  })
  images.splice(0, 1)
  const only = await imageMessage(images, '', 'new', undefined, async () => assert.fail())
  assert.deepEqual(only, { type: 'image', content: '', client_msg_id: 'new', media_ids: ['two'] })
  await assert.rejects(imageMessage(Array(10).fill(native), '', 'x', undefined, async () => 'too many'))
})

test('native previews expose no paths or original bytes and staged uploads survive failure until discarded', async () => {
  const bytes = Buffer.from(png, 'base64')
  let attempts = 0
  const client = {
    async uploadMedia(input: unknown, image: Buffer) {
      assert.deepEqual(input, { kind: 'image', filename: 'private.png', mime_type: 'image/png' })
      assert.deepEqual(image, bytes)
      if (++attempts === 1) throw new Error('offline')
      return { id: 'media' }
    },
  } as unknown as PuresoftUserClient
  const images = new ChatImages(client, new AbortController().signal, async () => [
    { bytes, filename: 'private.png', preview: 'thumbnail' },
  ])
  const [pending] = await images.readClipboard(1)
  assert.equal(attempts, 0)
  assert.deepEqual(pending, { clipboardId: pending.clipboardId, preview: 'thumbnail' })
  await assert.rejects(images.uploadAttachment(pending), /offline/)
  assert.equal(await images.uploadAttachment(pending), 'media')
  images.discard([pending.clipboardId])
  await assert.rejects(images.uploadAttachment(pending))
  assert.equal(attempts, 2)
})

if (process.platform === 'darwin') test('AppKit reads PNG, TIFF, original GIFs and file URLs from a private pasteboard only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'puresoft-paste-'))
  try {
    const path = join(dir, 'shot.png')
    await writeFile(path, Buffer.from(png, 'base64'))
    const gif = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
    const script = pasteboardReader + `
      const board = $.NSPasteboard.pasteboardWithUniqueName
      const file = $.NSURL.fileURLWithPath(${JSON.stringify(path)})
      const data = $.NSData.dataWithContentsOfURL(file)
      function capture(type) {
        board.clearContents
        if (type === 'com.compuserve.gif') {
          board.setDataForType(data, 'public.png')
          board.setDataForType($.NSData.alloc.initWithBase64EncodedStringOptions('${gif}', 0), type)
        } else if (type === 'public.png') board.setDataForType(data, type)
        else if (type === 'public.tiff') board.setDataForType($.NSBitmapImageRep.imageRepWithData(data).TIFFRepresentation, type)
        else board.setStringForType(file.absoluteString, type)
        return JSON.parse(clipboardImages(board, 9))
      }
      try { JSON.stringify(['public.utf8-plain-text', 'public.png', 'public.tiff', 'public.file-url', 'com.compuserve.gif'].map(capture)) }
      finally { board.releaseGlobally }
    `
    const result = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], {
      encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const [text, raw, tiff, finder, animated] = JSON.parse(result)
    assert.deepEqual(text, [])
    assert.equal(raw[0].data, png)
    assert.equal(imageMime(Buffer.from(tiff[0].data, 'base64')), 'image/png')
    assert.equal(animated[0].data, gif)
    assert.equal(finder[0].path, path)
    for (const rows of [raw, tiff, finder]) assert.equal(imageMime(Buffer.from(rows[0].preview, 'base64')), 'image/png')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
