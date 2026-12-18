import { renderMarkdown } from './chat-markdown.ts'

export function get<T extends HTMLElement = HTMLElement>(selector: string) {
  return document.querySelector<T>(selector)!
}

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text) node.textContent = text
  return node
}

const sidebar = 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM9 4v16'
const paths: Record<string, string> = {
  sidebar, chevron: 'M8 5l7 7-7 7', close: 'M6 6l12 12M6 18L18 6',
  collapse: sidebar + 'M16 9l-3 3 3 3', expand: sidebar + 'M14 9l3 3-3 3',
  members: 'M3 20v-2a4 4 0 0 1 4-4h5a4 4 0 0 1 4 4v2M9.5 3a4 4 0 1 0 .01 0M16 3.4a4 4 0 0 1 0 7.2M18 14a4 4 0 0 1 3 4v2',
  group: 'M15 20v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2M9 4a3.5 3.5 0 1 0 .01 0M19 7v6M16 10h6',
  search: 'M10.5 3a7.5 7.5 0 1 0 .01 0M16 16l5 5',
  logout: 'M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5M10 12h11m-4-4 4 4-4 4',
  image: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM3 17l5-5 4 4 5-6 4 5M8 8h.1',
  branch: 'M6 3v12M6 16a2.5 2.5 0 1 0 .01 0M18 3a2.5 2.5 0 1 0 .01 0M18 8q0 7-10 9',
  at: 'M16 12a4 4 0 1 1-4-4q4 0 4 4v2a2.5 2.5 0 0 0 5 0v-2a9 9 0 1 0-4.5 7.8',
  send: 'M12 20V4m-7 7 7-7 7 7', play: 'M6 4l13 8-13 8Z',
  smile: 'M12 2.5a9.5 9.5 0 1 0 .01 0ZM8.5 9.5h.1M15.4 9.5h.1M8 14q4 5 8 0',
  saveSticker: 'M20.5 12v-5a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v9a4 4 0 0 0 4 4h5M8.5 9h.1M14.5 9h.1M8 13q2 3 5 1M18 15v7M14.5 18.5h7',
  remove: 'M4 12h16', plus: 'M4 12h16M12 4v16',
}

export function icon(name: string) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add('icon')
  path.setAttribute('d', paths[name])
  svg.append(path)
  return svg
}

document.querySelectorAll<HTMLButtonElement>('button[data-icon]').forEach(button => {
  button.prepend(icon(button.dataset.icon!))
  if (button.title) button.setAttribute('aria-label', button.title)
})

let toastTimer = 0
export function toast(text: string) {
  const notice = get('#notice')
  // A modal is in the browser's top layer, above every z-index in the page.
  const layer = document.querySelector('dialog[open]') ?? document.body
  layer.append(notice)
  notice.textContent = text
  notice.hidden = false
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => { notice.hidden = true }, 2800)
}

export function action(label: string, click: () => void | Promise<unknown>, cls = 'soft', glyph?: string) {
  const button = element('button', cls, glyph ? '' : label)
  button.type = 'button'
  if (glyph) {
    button.title = label
    button.setAttribute('aria-label', label)
    button.append(icon(glyph))
  }
  button.onclick = async () => {
    button.disabled = true
    try { await click() }
    catch { toast('操作失败，请稍后重试') }
    finally { button.disabled = false }
  }
  return button
}

export function avatar(name: string, bot = false, online?: boolean) {
  const node = element('span', 'avatar' + (bot ? ' bot' : ''), Array.from(name.trim())[0]?.toUpperCase() || '·')
  if (online) node.classList.add('online')
  return node
}

const sheet = get<HTMLDialogElement>('#sheet')
get('#sheet header button').onclick = () => sheet.close()
export function showSheet(title: string, ...nodes: HTMLElement[]) {
  get('#sheetTitle').textContent = title
  get('#sheetContent').replaceChildren(...nodes)
  sheet.showModal()
}

export function confirmAction(title: string, text: string, confirm: string, run: () => Promise<void>) {
  const yes = action(confirm, async () => { sheet.close(); await run() }, 'primary danger')
  showSheet(title, element('p', '', text), yes)
}

export async function copyText(text: string) {
  // Isolated frames may lack the asynchronous clipboard API.
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); toast('已复制'); return }
    catch { /* Try the selection-based command in the same user gesture. */ }
  }
  const previous = document.activeElement
  const input = element('textarea')
  input.style.cssText = 'position:fixed;opacity:0;inset:0;pointer-events:none'
  input.value = text
  document.body.append(input)
  try {
    input.select()
    toast(document.execCommand('copy') ? '已复制' : '无法复制，请选中文字手动复制')
  } finally {
    input.remove()
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true })
  }
}

export async function openExternal(link: string) {
  const url = new URL(link)
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('链接无效')
  if (!window.orca.shell) { toast('请在 Orca 桌面端打开链接'); return }
  await window.orca.shell.openExternal(url.href)
}

export function markdown(value: string) {
  return renderMarkdown(value, {
    createLink(url) {
      const link = action('', () => openExternal(url), 'link')
      link.title = url
      return link
    },
  })
}
