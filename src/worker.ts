import type { OrcaWorkerApi } from 'orca/worker'
import { startChatWorker } from './chat-worker.ts'

let stopChat: ReturnType<typeof startChatWorker> | undefined

export default function activate(orca: OrcaWorkerApi) {
  stopChat = startChatWorker(orca)
}

export async function deactivate() {
  const closed = stopChat?.()
  stopChat = undefined
  await closed
}
