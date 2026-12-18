import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'orca/testing'
import { createSidebar } from './chat-sidebar.ts'

function setup(storage: Parameters<typeof createSidebar>[1]) {
  const state = { collapsed: false, inside: false, focused: '' }
  function button(name: string) {
    const attributes = new Map<string, string>()
    return {
      attributes, title: '展开会话列表',
      onclick: undefined as (() => Promise<void>) | undefined,
      focus() { state.focused = name },
      toggleAttribute(key: string, on: boolean) { if (on) attributes.set(key, ''); else attributes.delete(key) },
      setAttribute(key: string, text: string) { attributes.set(key, text) },
    }
  }
  const collapse = button('collapse')
  const empty = button('empty')
  const room = button('room')
  const main = {
    classList: { toggle(name: string, value: boolean) { assert.equal(name, 'collapsed'); state.collapsed = value } },
    querySelector(selector: string) {
      if (selector === '#collapseList') return collapse
      assert.equal(selector, 'section:not([hidden]) .expandList')
      return state.inside ? room : empty
    },
    querySelectorAll(selector: string) { assert.equal(selector, '.expandList'); return [room, empty] },
  }
  const sidebar = createSidebar(main as unknown as HTMLElement, storage)
  return { ...sidebar, state, collapse, empty, room }
}

test('collapsing and expanding from either view transfers focus and survives reopening', async () => {
  const saved = new Map<string, boolean>()
  const storage = {
    async get(key: string) { return saved.get(key) ?? null },
    async set(key: string, value: unknown) { saved.set(key, value === true) },
  }
  const first = setup(storage)
  await first.restore()
  assert.equal(first.state.collapsed, false)
  await first.collapse.onclick!()
  assert.equal(first.state.collapsed, true)
  assert.equal(first.state.focused, 'empty')
  assert.equal(saved.get('chat:sidebarCollapsed'), true)
  const next = setup(storage)
  await next.restore()
  assert.equal(next.state.collapsed, true)
  assert.equal(next.state.focused, '')
  await next.empty.onclick!()
  assert.equal(next.state.focused, 'collapse')
  assert.equal(saved.get('chat:sidebarCollapsed'), false)
  next.state.inside = true
  await next.collapse.onclick!()
  assert.equal(next.state.focused, 'room')
  await next.room.onclick!()
  assert.equal(next.state.collapsed, false)
  assert.equal(next.state.focused, 'collapse')
  assert.equal(saved.get('chat:sidebarCollapsed'), false)
})

test('rapid toggles take effect immediately and writes finish in click order', async () => {
  const writes: unknown[] = []
  let resume!: () => void
  const slow = new Promise<void>(resolve => { resume = resolve })
  const { state, collapse, empty } = setup({
    get: async () => null,
    async set(_, value) {
      if (value) await slow
      writes.push(value)
    },
  })
  void collapse.onclick!()
  const done = empty.onclick!()
  assert.equal(state.collapsed, false)
  await Promise.resolve()
  assert.deepEqual(writes, [])
  resume()
  await done
  assert.deepEqual(writes, [true, false])
})

test('late reads and unavailable storage do not override local actions', async () => {
  const late = setup({ get: async () => false, set: async () => {} })
  const read = late.restore()
  void late.collapse.onclick!()
  await read
  assert.equal(late.state.collapsed, true)
  const fail = async () => { throw new Error('unavailable') }
  const local = setup({ get: fail, set: fail })
  await local.restore()
  assert.equal(local.state.collapsed, false)
  await local.collapse.onclick!()
  assert.equal(local.state.collapsed, true)
  await local.empty.onclick!()
  assert.equal(local.state.collapsed, false)
})

test('both expand controls indicate unread messages outside the active conversation', () => {
  const { room, empty, updateUnread } = setup({ get: async () => null, set: async () => {} })
  const current = { id: 'here', unread_count: 2 }
  const other = { id: 'there', unread_count: 0 }
  function check(unread: boolean, active?: string) {
    updateUnread([current, other], active)
    for (const button of [room, empty]) {
      assert.equal(button.attributes.has('data-unread'), unread)
      assert.equal(button.attributes.get('aria-label')?.includes('有未读消息'), unread)
    }
  }
  check(true)
  check(false, current.id)
  other.unread_count++
  check(true, current.id)
  other.unread_count = 0
  check(false, current.id)
})

const css = readFileSync(new URL('./chat.css', import.meta.url), 'utf8')
const html = readFileSync(new URL('./chat.html', import.meta.url), 'utf8')

test('only wide frames honor collapse and narrow frames retain the sole back button', () => {
  const [base, responsive] = css.split('@media (width < 560px)')
  const [narrow, wide] = responsive.split('@media (min-width: 560px)')
  assert.match(base, /main\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/)
  assert.doesNotMatch(base + narrow, /\.collapsed|#back/)
  assert.match(narrow, /main\.inside aside, #emptyRoom, #collapseList, \.expandList\s*\{\s*display: none/)
  assert.match(wide, /main:not\(\.collapsed\)\s*\{\s*grid-template-columns:/)
  assert.match(wide, /#back, main\.collapsed aside, main:not\(\.collapsed\) \.expandList\s*\{\s*display: none/)
  assert.equal(html.match(/title="展开会话列表" aria-controls="sidebar" aria-expanded="false"/g)?.length, 2)
  assert.match(html, /title="收起会话列表" aria-controls="sidebar" aria-expanded="true"/)
})

test('the chat palette, fonts and radius use Orca variables in both color schemes', () => {
  for (const token of [
    'background', 'foreground', 'card', 'card-foreground', 'popover', 'popover-foreground',
    'primary', 'primary-foreground', 'secondary', 'secondary-foreground', 'muted', 'muted-foreground',
    'accent', 'accent-foreground', 'destructive', 'destructive-foreground', 'border', 'input', 'ring',
    'font-sans', 'font-mono', 'radius',
  ]) assert.ok(css.includes('var(--orca-' + token + ','), token)
  assert.match(css, /--out: color-mix\(in srgb, var\(--primary\) var\(--tint\), var\(--surface\)\)/)
  assert.match(css, /:root\.dark\s*\{[^}]*--tint: 22%/)
  assert.doesNotMatch(css.slice(css.indexOf(':root.dark')), /#[0-9a-f]{3,8}\b/i)
  assert.doesNotMatch(html, /(?:fill|stroke|stop-color)="(?:#|white|black)/)
})
