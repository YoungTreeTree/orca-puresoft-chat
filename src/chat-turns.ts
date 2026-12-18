import type { ConversationSummary, Message } from './sdk/types.ts'

type TurnMessage = Pick<Message, 'seq' | 'sender_id' | 'created_at' | 'status' | 'type'>

export function isNotice(message: TurnMessage) {
  return message.status === 'recalled' || message.type === 'system'
}

function continues(previous: TurnMessage, next: TurnMessage) {
  if (isNotice(previous) || isNotice(next) || previous.sender_id !== next.sender_id ||
      previous.seq + 1 !== next.seq) return false
  const start = new Date(previous.created_at)
  const end = new Date(next.created_at)
  const gap = end.getTime() - start.getTime()
  return gap >= 0 && gap <= 5 * 60_000 && start.toDateString() === end.toDateString()
}

export function groupTurns<T extends { message: TurnMessage }>(rows: Iterable<T>) {
  const turns: T[][] = []
  for (const row of Array.from(rows).sort((a, b) => a.message.seq - b.message.seq)) {
    const last = turns.at(-1)
    if (last && continues(last.at(-1)!.message, row.message)) last.push(row)
    else turns.push([row])
  }
  return turns
}

export function receipt(room: Pick<ConversationSummary, 'type' | 'members'>, me: string, lastSeq: number) {
  const readers = room.members.filter(m => m.user_id !== me && m.last_read_seq >= lastSeq).length
  if (!readers) return '已发送'
  return room.type === 'dm' ? '已读' : readers + ' 人已读'
}

// Remember message IDs, since paging can change the first row and a recall can split a turn.
export function bindDisclosure(header: HTMLButtonElement, items: HTMLElement, hint: HTMLElement,
  ids: string[], folded: Set<string>) {
  function update(collapsed: boolean) {
    for (const id of ids) {
      if (collapsed) folded.add(id)
      else folded.delete(id)
    }
    items.hidden = collapsed
    header.setAttribute('aria-expanded', String(!collapsed))
    hint.textContent = collapsed ? ids.length + ' 条已收起' : ''
  }
  update(ids.some(id => folded.has(id)))
  header.onclick = () => update(!items.hidden)
}
