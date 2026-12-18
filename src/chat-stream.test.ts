import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'orca/testing'
import type { ConversationMember, Message } from './sdk/types.ts'
import { bindDisclosure, groupTurns, receipt } from './chat-turns.ts'
import { attachmentName, bindMediaMode } from './chat-media-mode.ts'

function row(seq: number, at: string, overrides: Partial<Message> = {}) {
  return { message: {
    seq, sender_id: 'alice', created_at: '2026-12-18T' + at, status: 'normal', type: 'text', ...overrides,
  } satisfies Partial<Message> }
}

test('turns join adjacent messages in sequence order through five minutes, across text, stickers and streams', () => {
  const rows = [
    row(1, '14:00:00'), row(2, '14:05:00', { type: 'image' }), row(3, '14:05:30', { type: 'sticker' }),
    row(4, '14:10:31'), row(5, '14:11:00', { sender_id: 'bot' }),
    row(6, '14:12:00', { sender_id: 'bot', status: 'streaming' }), row(7, '14:13:00'),
  ]
  const groups = groupTurns(rows.reverse())
  assert.deepEqual(groups.map(group => group.map(r => r.message.seq)), [[1, 2, 3], [4], [5, 6], [7]])
})

test('notices, recalls, missing history, local midnight and invalid times interrupt a turn', () => {
  const rows = [
    row(1, '23:58:00'), row(2, '23:58:10', { type: 'system' }), row(3, '23:58:20'),
    row(4, '23:58:30', { status: 'recalled' }), row(5, '23:59:00'), row(7, '23:59:30'),
    row(8, '', { created_at: '2026-12-19T00:00:10' }), row(9, 'invalid'),
  ]
  assert.equal(groupTurns(rows).length, rows.length)
})

function button() {
  const attributes = new Map<string, string>()
  const node = {
    textContent: '', title: '', onclick: undefined as (() => void | Promise<void>) | undefined,
    setAttribute(key: string, value: string) { attributes.set(key, value) },
  }
  return { node: node as unknown as HTMLButtonElement, attributes, click: () => node.onclick!() }
}

test('folding one turn survives a fresh render, prepend, append and split without hiding a neighbor', () => {
  const folded = new Set<string>()
  function render(...ids: string[]) {
    const header = button()
    const items = { hidden: false } as HTMLElement
    const hint = { textContent: '' } as HTMLElement
    bindDisclosure(header.node, items, hint, ids, folded)
    return { ...header, items, hint }
  }
  const group = render('b', 'c')
  assert.equal(group.attributes.get('aria-expanded'), 'true')
  group.click()
  assert.equal(group.attributes.get('aria-expanded'), 'false')
  assert.ok(group.items.hidden)
  assert.equal(group.hint.textContent, '2 条已收起')
  assert.equal(render('other').items.hidden, false)
  const joined = render('a', 'b', 'c', 'd')
  assert.equal(joined.hint.textContent, '4 条已收起')
  assert.equal(joined.attributes.get('aria-expanded'), 'false')
  const afterRecall = render('c', 'd')
  assert.ok(afterRecall.items.hidden)
  afterRecall.click()
  assert.equal(afterRecall.attributes.get('aria-expanded'), 'true')
  assert.equal(afterRecall.hint.textContent, '')
  assert.equal(render('c', 'd').items.hidden, false)
  assert.equal(render('a').items.hidden, true)
})

test('own turn receipts count other members who have read the last message', () => {
  const members = [12, 8, 9, 10].map((seq, i) => ({ user_id: String(i), last_read_seq: seq } as ConversationMember))
  assert.equal(receipt({ type: 'group', members }, '0', 9), '2 人已读')
  assert.equal(receipt({ type: 'group', members }, '0', 11), '已发送')
  assert.equal(receipt({ type: 'dm', members: members.slice(0, 2) }, '0', 8), '已读')
})

test('attachment tiles show filenames, default to compact and remember the inline choice', async () => {
  assert.equal(attachmentName({ filename: 'input-0.png', mime_type: 'image/png', kind: 'image' }), 'input-0.png')
  assert.equal(attachmentName({ filename: '', mime_type: 'image/webp', kind: 'sticker' }), 'sticker.webp')
  assert.equal(attachmentName({ filename: ' ', mime_type: 'video/mp4', kind: 'video' }), 'video.mp4')
  const saved = new Map<string, boolean>()
  const storage = {
    async get(key: string) { return saved.get(key) ?? null },
    async set(key: string, value: unknown) { saved.set(key, value === true) },
  }
  const changes: boolean[] = []
  const first = button()
  await bindMediaMode(first.node, storage, on => changes.push(on))
  assert.equal(first.node.textContent, '附件缩略')
  assert.equal(first.attributes.get('aria-pressed'), 'false')
  await first.click()
  assert.equal(first.node.textContent, '显示原图')
  const reopened = button()
  await bindMediaMode(reopened.node, storage, on => changes.push(on))
  assert.equal(reopened.attributes.get('aria-pressed'), 'true')
  await reopened.click()
  assert.equal(reopened.node.textContent, '附件缩略')
  assert.deepEqual(changes, [true, true, false])
})

test('a pending preference read and failed writes preserve the last local switch', async () => {
  const toggle = button()
  const ready = bindMediaMode(toggle.node, {
    get: async () => false, set: async () => { throw new Error('unavailable') },
  }, () => {})
  await toggle.click()
  await ready
  assert.equal(toggle.node.textContent, '显示原图')
  assert.equal(toggle.attributes.get('aria-pressed'), 'true')
})

test('the stream uses plain right-aligned own text, a rotating disclosure and compact file tiles', () => {
  const css = readFileSync(new URL('./chat.css', import.meta.url), 'utf8')
  const room = readFileSync(new URL('./chat-room.ts', import.meta.url), 'utf8')
  const html = readFileSync(new URL('./chat.html', import.meta.url), 'utf8')
  assert.doesNotMatch(room, /\bavatar\b|\bbubble\b/)
  assert.doesNotMatch(css, /\.bubble\b|article \.avatar/)
  assert.match(css, /\.turn\.mine\s*\{[^}]*max-width: 88%[^}]*align-items: flex-end[^}]*text-align: right/)
  assert.doesNotMatch(css, /(?:\.turn\.mine|\.mine article|\.body)\s*\{[^}]*(background|border):/)
  assert.match(css, /\.body\s*\{[^}]*14px\/1\.68 var\(--sans\)/)
  assert.match(css, /\.meta\[aria-expanded=true\] \.icon\s*\{[^}]*rotate\(90deg\)/)
  assert.match(css, /\.fileTile\s*\{[^}]*width: 68px; height: 64px/)
  assert.match(css, /\.fileTile span\s*\{[^}]*text-overflow: ellipsis/)
  assert.match(html, /id="mediaMode"[^>]*>附件缩略<\/button>\s*<button [^>]*id="send"/)
})
