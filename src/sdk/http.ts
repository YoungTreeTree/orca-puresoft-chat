import type { MediaInput, MediaObject, MediaUrl, PresignedMedia, PresignRequest } from './types.ts'

export const DEFAULT_SERVER = 'https://kr.puresoft.dpdns.org/chat'

export class PuresoftError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'PuresoftError'
  }
}

export function serverBase(value = DEFAULT_SERVER): string {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash) throw new TypeError('Expected an HTTP(S) base URL without credentials, query or fragment')
  return url.origin + url.pathname.replace(/\/+$/, '')
}

export function segment(id: string): string {
  if (!id || id === '.' || id === '..') throw new TypeError('Invalid resource ID')
  return encodeURIComponent(id)
}

interface MediaApi {
  presignMedia(input: PresignRequest): Promise<PresignedMedia>
  completeMedia(id: string): Promise<MediaObject>
  getMediaUrl(id: string, signal?: AbortSignal): Promise<MediaUrl>
}

export class Http {
  readonly #fetch: typeof fetch
  readonly #signal?: AbortSignal

  constructor(readonly base: string, options: { fetch?: typeof fetch; signal?: AbortSignal }) {
    this.#fetch = options.fetch ?? globalThis.fetch
    this.#signal = options.signal
  }

  #requestSignal(signal?: AbortSignal) {
    if (!signal || signal === this.#signal) return this.#signal
    return this.#signal ? AbortSignal.any([this.#signal, signal]) : signal
  }

  async request<T>(path: string, token?: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
    const headers = new Headers()
    if (token) headers.set('Authorization', 'Bearer ' + token)
    if (body !== undefined) headers.set('Content-Type', 'application/json; charset=utf-8')
    const request = this.#requestSignal(signal)
    const response = await this.#fetch(this.base + path, {
      method, headers, body: JSON.stringify(body), signal: request, redirect: 'error',
    })
    if (response.status === 204) return undefined as T
    // The media URL request can also stall after headers. Use the same cancellable reader as the signed GET.
    const data = signal
      ? this.#read(response, 1024 * 1024, request).then(bytes => JSON.parse(bytes.toString('utf8')))
      : response.json()
    if (!response.ok) {
      const { error } = await data.catch(() => ({})) ?? {}
      request?.throwIfAborted()
      throw new PuresoftError(response.status, error?.code ?? 'HTTP_ERROR',
        error?.message ?? `HTTP ${response.status}${response.statusText ? ' ' + response.statusText : ''}`)
    }
    return data
  }

  // Keep signed transfers completely separate from authenticated API calls.
  async #transfer(url: string, bytes?: Uint8Array, signedHeaders?: Record<string, string>, signal = this.#signal) {
    const headers = new Headers(signedHeaders)
    headers.delete('Authorization')
    const response = await this.#fetch(url, {
      method: bytes ? 'PUT' : 'GET', headers, body: bytes as BodyInit | undefined,
      credentials: 'omit', redirect: 'error', signal,
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      throw new PuresoftError(response.status, 'STORAGE_ERROR', 'Signed media transfer failed')
    }
    return response
  }

  async uploadMedia(api: MediaApi, input: MediaInput, bytes: Uint8Array, thumbnail?: { bytes: Uint8Array; mime_type: string }) {
    const signed = await api.presignMedia({
      ...input, size_bytes: bytes.byteLength,
      ...(thumbnail && { has_thumbnail: true, thumbnail_mime_type: thumbnail.mime_type }),
    })
    await this.#transfer(signed.upload_url, bytes, signed.upload_headers)
    if (thumbnail) {
      if (!signed.thumbnail_upload_url) throw new Error('Missing signed thumbnail URL')
      await this.#transfer(signed.thumbnail_upload_url, thumbnail.bytes, signed.thumbnail_upload_headers ?? {})
    }
    return api.completeMedia(signed.media_id)
  }

  async downloadMedia(api: MediaApi, id: string, maxBytes = 200 * 1024 * 1024, signal?: AbortSignal): Promise<Uint8Array> {
    const { url } = await api.getMediaUrl(id, signal)
    const transfer = this.#requestSignal(signal)
    const response = await this.#transfer(url, undefined, undefined, transfer)
    return this.#read(response, maxBytes, transfer)
  }

  async #read(response: Response, maxBytes: number, transfer?: AbortSignal) {
    const reader = response.body?.getReader()
    if (!reader) throw new Error('Empty media response')
    // A fetch can resolve after headers and then stall partway through the body.
    const cancel = () => { void reader.cancel().catch(() => {}) }
    transfer?.addEventListener('abort', cancel, { once: true })
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      if (transfer?.aborted) {
        cancel()
        transfer.throwIfAborted()
      }
      if (Number(response.headers.get('content-length')) > maxBytes) {
        cancel()
        throw new RangeError('Media exceeds download limit')
      }
      for (;;) {
        const { value, done } = await reader.read()
        transfer?.throwIfAborted()
        if (done) break
        size += value.byteLength
        if (size > maxBytes) {
          cancel()
          throw new RangeError('Media exceeds download limit')
        }
        chunks.push(value)
      }
      return Buffer.concat(chunks, size)
    } finally {
      transfer?.removeEventListener('abort', cancel)
    }
  }
}
