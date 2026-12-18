import type { StorageApi } from 'orca'
import type { ConversationSummary } from './sdk/types.ts'

const key = 'chat:sidebarCollapsed'

export function createSidebar(main: HTMLElement, storage: Pick<StorageApi, 'get' | 'set'>) {
  const collapse = main.querySelector<HTMLButtonElement>('#collapseList')!
  const expand = main.querySelectorAll<HTMLButtonElement>('.expandList')
  let saving: Promise<void> | undefined

  async function restore() {
    try {
      const saved = await storage.get(key)
      // A slow initial read must not undo a click.
      if (!saving) main.classList.toggle('collapsed', saved === true)
    } catch { /* Keep the default layout when storage is unavailable. */ }
  }

  function setCollapsed(collapsed: boolean) {
    main.classList.toggle('collapsed', collapsed)
    const next = collapsed ? main.querySelector<HTMLButtonElement>('section:not([hidden]) .expandList') : collapse
    next?.focus()
    // Apply immediately, but persist rapid toggles in order.
    saving = (saving ?? Promise.resolve()).then(() => storage.set(key, collapsed)).catch(() => {})
    return saving
  }
  collapse.onclick = () => setCollapsed(true)
  expand.forEach(button => { button.onclick = () => setCollapsed(false) })

  function updateUnread(conversations: Pick<ConversationSummary, 'id' | 'unread_count'>[], activeId?: string) {
    const unread = conversations.some(c => c.id !== activeId && c.unread_count > 0)
    expand.forEach(button => {
      button.toggleAttribute('data-unread', unread)
      button.setAttribute('aria-label', button.title + (unread ? '，有未读消息' : ''))
    })
  }

  return { restore, updateUnread }
}
