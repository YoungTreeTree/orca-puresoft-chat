import type { OrcaWorkerApi } from 'orca/worker'
import { startChatWorker } from './chat-worker.ts'

let stopChat: (() => void) | undefined

export default function activate(orca: OrcaWorkerApi) {
  stopChat = startChatWorker(orca)
}

export function deactivate() {
  stopChat?.()
  stopChat = undefined
}
