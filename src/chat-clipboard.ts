import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import { attachmentLimit, imageMime, uploadLimit } from './chat-protocol.ts'

// No shell or panel-supplied paths. Only file URLs published by Finder and native raster data
// qualify. Tiny ImageIO previews keep even nine images within a single panel response.
export const pasteboardReader = String.raw`
ObjC.import('AppKit')
ObjC.import('ImageIO')
function clipboardImages(board, limit) {
  const rows = []
  function png(rep) { return rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, {}) }
  function base64(data) { return ObjC.unwrap(data.base64EncodedStringWithOptions(0)) }
  function add(source, entry) {
    if (!source) return
    const thumb = $.CGImageSourceCreateThumbnailAtIndex(source, 0, {
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: 80
    })
    if (!thumb) return
    entry.preview = base64(png($.NSBitmapImageRep.alloc.initWithCGImage(thumb)))
    if (entry.preview.length <= 65536) rows.push(entry)
  }
  const items = board.pasteboardItems
  let files = false
  for (let i = 0; i < items.count && rows.length < limit; i++) {
    const value = items.objectAtIndex(i).stringForType('public.file-url')
    if (value.isNil()) continue
    files = true
    const url = $.NSURL.URLWithString(value)
    if (!url.isFileURL || !['', 'localhost'].includes(ObjC.unwrap(url.host) || '')) continue
    const path = ObjC.unwrap(url.path)
    if (!/\.(png|jpe?g|webp|gif|heic)$/i.test(path) || rows.some(row => row.path === path)) continue
    const info = $.NSFileManager.defaultManager.attributesOfItemAtPathError(url.path, null)
    if (info.isNil() || ObjC.unwrap(info.fileType) !== 'NSFileTypeRegular' || info.fileSize > ${uploadLimit}) continue
    add($.CGImageSourceCreateWithURL(url, null), { path })
  }
  if (!files) {
    // Some apps offer a still PNG alongside the original animation.
    let data = board.dataForType('com.compuserve.gif')
    if (data.isNil()) data = board.dataForType('org.webmproject.webp')
    if (data.isNil()) data = board.dataForType('public.png')
    if (data.isNil()) data = board.dataForType('public.jpeg')
    if (data.isNil()) {
      const tiff = board.dataForType('public.tiff')
      if (!tiff.isNil()) {
        const bitmap = $.NSBitmapImageRep.imageRepWithData(tiff)
        if (!bitmap.isNil()) data = png(bitmap)
      }
    }
    if (!data.isNil() && data.length && data.length <= ${uploadLimit}) {
      add($.CGImageSourceCreateWithData(data, null), { data: base64(data) })
    }
  }
  return JSON.stringify(rows)
}
`

export type ClipboardSource = { bytes: Buffer; filename: string; preview: string }

async function readFileImage(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (info.isFile() && info.size > 0 && info.size <= uploadLimit) return await file.readFile()
  } finally { await file.close() }
}

export async function readClipboardImages(limit: number, signal: AbortSignal) {
  if (process.platform !== 'darwin' || !Number.isInteger(limit) || limit < 1 || limit > attachmentLimit) return []
  const script = pasteboardReader + `\nclipboardImages($.NSPasteboard.generalPasteboard, ${limit})`
  const { stdout } = await promisify(execFile)('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], {
    signal, timeout: 15000, maxBuffer: 22 * 1024 * 1024,
  })
  const rows: { path?: string; data?: string; preview: string }[] = JSON.parse(stdout)
  const images: ClipboardSource[] = []
  for (const row of rows) {
    signal.throwIfAborted()
    const bytes = row.path ? await readFileImage(row.path).catch(() => undefined) : Buffer.from(row.data ?? '', 'base64')
    if (!bytes || bytes.length > uploadLimit) continue
    const mime = imageMime(bytes)
    if (!mime) continue
    const filename = row.path ? basename(row.path) : 'clipboard.' + mime.slice(6)
    images.push({ bytes, filename, preview: 'data:image/png;base64,' + row.preview })
  }
  return images
}
