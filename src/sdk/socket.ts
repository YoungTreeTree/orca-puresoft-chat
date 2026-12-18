import { openSocket } from './transport.ts'
import type { ConnectionState, SocketError } from './types.ts'

export interface SocketOptions {
  socketFactory?: (url: string) => WebSocket
  heartbeatMs?: number
  reconnectMs?: number
  maxReconnectMs?: number
}

type SocketEvents = { state: ConnectionState; error: SocketError }
type Listener<T> = (payload: T) => unknown

export abstract class ChatSocket<E extends SocketEvents> {
  readonly #listeners: { [K in keyof E]?: Set<Listener<E[K]>> } = Object.create(null)
  #socket?: WebSocket
  #retry?: ReturnType<typeof setTimeout>
  #heartbeat?: ReturnType<typeof setInterval>
  #attempt = 0
  #state: ConnectionState = 'disconnected'
  readonly #options: Required<SocketOptions>

  constructor(options: SocketOptions) {
    for (const interval of [options.heartbeatMs, options.reconnectMs, options.maxReconnectMs]) {
      if (interval !== undefined && (!Number.isSafeInteger(interval) || interval < 1 || interval > 2_147_483_647)) {
        throw new RangeError('Invalid WebSocket interval')
      }
    }
    this.#options = {
      socketFactory: options.socketFactory ?? openSocket,
      heartbeatMs: options.heartbeatMs ?? 25_000,
      reconnectMs: options.reconnectMs ?? 1_000,
      maxReconnectMs: options.maxReconnectMs ?? 30_000,
    }
  }

  get state(): ConnectionState { return this.#state }

  on<K extends keyof E>(event: K, listener: Listener<E[K]>): () => void {
    const callbacks = this.#listeners[event] ??= new Set<Listener<E[K]>>()
    callbacks.add(listener)
    return () => callbacks.delete(listener)
  }

  protected emit<K extends keyof E>(event: K, payload: E[K]): void {
    const failed = () => {
      if (event !== 'error') this.emit('error', { code: 'CALLBACK_ERROR', message: String(event) })
    }
    for (const fn of this.#listeners[event] ?? []) {
      try { void Promise.resolve(fn(payload)).catch(failed) } catch { failed() }
    }
  }

  #setState(state: ConnectionState): void {
    if (this.#state === state) return
    this.#state = state
    this.emit('state', state)
  }

  connect(): void {
    if (this.#state !== 'disconnected') return
    this.#setState('connecting')
    this.#open()
  }

  disconnect(): void {
    clearTimeout(this.#retry)
    this.#attempt = 0
    this.#close()
    this.#setState('disconnected')
  }

  #close(): void {
    clearInterval(this.#heartbeat)
    const old = this.#socket
    this.#socket = undefined
    old?.close()
  }

  #reconnect(): void {
    this.#close()
    const { reconnectMs, maxReconnectMs } = this.#options
    const delay = Math.min(maxReconnectMs, reconnectMs * 2 ** this.#attempt++)
    this.#retry = setTimeout(() => this.#open(), delay)
    this.#setState('reconnecting')
    this.onSocketFailure?.()
  }

  protected onSocketFailure?(): void
  protected abstract socketUrl(): string
  protected abstract receive(event: string, data: unknown): void

  protected connected(): void {
    this.#attempt = 0
    this.#setState('connected')
  }

  protected send(frame: object): boolean {
    if (this.#state !== 'connected' || this.#socket?.readyState !== 1) return false
    try {
      this.#socket.send(JSON.stringify(frame))
      return true
    } catch {
      this.#reconnect()
      return false
    }
  }

  #open(): void {
    if (this.#state === 'disconnected' || this.#socket) return
    let socket: WebSocket
    try {
      socket = this.#socket = this.#options.socketFactory(this.socketUrl())
    } catch {
      this.#reconnect()
      this.emit('error', { code: 'WS_CONNECT', message: 'Unable to create WebSocket' })
      return
    }
    let awaitingPong = false
    socket.onclose = () => {
      if (this.#socket === socket) this.#reconnect()
    }
    socket.onerror = () => {
      if (this.#socket !== socket) return
      this.#reconnect()
      this.emit('error', { code: 'WS_ERROR', message: 'WebSocket connection failed' })
    }
    socket.onmessage = ({ data }) => {
      if (this.#socket !== socket) return
      try {
        const frame = JSON.parse(data)
        if (frame.event === 'pong') awaitingPong = false
        else this.receive(frame.event, frame.data)
      } catch {
        this.emit('error', { code: 'WS_FRAME', message: 'Malformed WebSocket event' })
      }
    }
    // Cover stalled handshakes as well as lost connections.
    this.#heartbeat = setInterval(() => {
      if (this.#socket !== socket) return
      if (awaitingPong || socket.readyState !== 1) {
        this.#reconnect()
        return
      }
      awaitingPong = true
      try { socket.send(JSON.stringify({ op: 'ping', ts: Date.now() })) }
      catch { this.#reconnect() }
    }, this.#options.heartbeatMs)
  }
}
