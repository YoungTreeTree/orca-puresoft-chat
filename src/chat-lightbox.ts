// The web app and Orca panel ship independently. Keep this module in sync
// between web-app/src/lightbox-gestures.ts and the panel's src/chat-lightbox.ts.
type Point = { x: number; y: number }
type View = Point & { scale: number }

const center = { x: 0, y: 0 }
const initial = { ...center, scale: 1 }
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)

// Coordinates are relative to the viewport center. Keep the image point under
// the old focal point under the new one, including when both fingers move.
export function transform(view: View, target: number, image: { width: number; height: number },
  viewport: { width: number; height: number }, from = center, to = from): View {
  const scale = Math.max(1, Math.min(4, target))
  function axis(offset: number, start: number, end: number, size: number, extent: number) {
    const limit = Math.max(0, (size * scale - extent) / 2)
    if (!limit || scale === 1) return 0
    const next = end + (offset - start) * scale / view.scale
    return Math.max(-limit, Math.min(limit, next))
  }
  return {
    scale,
    x: axis(view.x, from.x, to.x, image.width, viewport.width),
    y: axis(view.y, from.y, to.y, image.height, viewport.height),
  }
}

export function bindLightbox(dialog: HTMLDialogElement) {
  const frame = dialog.querySelector<HTMLElement>('.lightbox-frame')!
  const image = frame.querySelector('img')!
  const button = (name: string) => dialog.querySelector<HTMLButtonElement>('[data-zoom="' + name + '"]')!
  const minus = button('out'), reset = button('reset'), plus = button('in')
  const events = new AbortController()
  const { signal } = events
  const pointers = new Map<number, Point>()
  let view = initial
  let tap: Point | undefined
  let lastTouch: (Point & { time: number }) | undefined

  function update(scale: number, animate = false, from = center, to = from) {
    view = transform(view, scale, image, { width: frame.clientWidth, height: frame.clientHeight }, from, to)
    image.classList.toggle('animating', animate)
    image.classList.toggle('zoomed', view.scale > 1)
    image.style.transform = `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})`
    const percent = Math.round(view.scale * 100) + '%'
    if (reset.textContent !== percent) reset.textContent = percent
    minus.setAttribute('aria-disabled', String(view.scale === 1))
    plus.setAttribute('aria-disabled', String(view.scale === 4))
  }
  const resize = new ResizeObserver(() => update(view.scale))
  resize.observe(frame)
  resize.observe(image)
  update(1)

  const actions = {
    out: () => update(view.scale - .25, true),
    reset: () => update(1, true),
    in: () => update(view.scale + .25, true),
    close: () => dialog.close(),
  }
  for (const [name, action] of Object.entries(actions)) button(name).addEventListener('click', action, { signal })
  dialog.addEventListener('keydown', e => {
    if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return
    switch (e.key) {
      case '+': case '=': actions.in(); break
      case '-': actions.out(); break
      case '0': actions.reset(); break
      case 'Escape': actions.close(); break
      default: return
    }
    e.preventDefault()
    e.stopPropagation()
  }, { signal })

  function point(e: MouseEvent) {
    const rect = frame.getBoundingClientRect()
    return { x: e.clientX - rect.x - rect.width / 2, y: e.clientY - rect.y - rect.height / 2 }
  }
  dialog.addEventListener('wheel', e => {
    e.preventDefault()
    tap = undefined
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? frame.clientHeight : 1
    const delta = e.deltaY * unit
    const factor = Math.exp(-delta * (e.ctrlKey ? .01 : .002))
    // Ease discrete wheel ticks, but follow continuous trackpad input directly.
    update(view.scale * factor, !e.ctrlKey && Math.abs(delta) >= 48, point(e))
  }, { signal, passive: false })

  function toggle(at: Point) {
    update(view.scale > 1 ? 1 : 2.2, true, at)
  }
  image.addEventListener('dblclick', e => {
    // Touch double taps are handled below even on browsers without dblclick.
    if (lastTouch && e.timeStamp - lastTouch.time < 400) return
    toggle(point(e))
  }, { signal })

  dialog.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !(e.target instanceof HTMLElement) || e.target.closest('.lightbox-tools')) return
    e.target.setPointerCapture(e.pointerId)
    const at = point(e)
    pointers.set(e.pointerId, at)
    const canTap = e.target === image || view.scale === 1
    tap = pointers.size === 1 && canTap ? at : undefined
    if (!tap) lastTouch = undefined
  }, { signal })

  function gesture() {
    const [a, b] = pointers.values()
    return b ? { focus: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, span: Math.max(1, distance(a, b)) }
      : { focus: a, span: 1 }
  }
  dialog.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId)) return
    const at = point(e)
    if (tap && distance(tap, at) <= 5) return
    tap = lastTouch = undefined
    const before = gesture()
    pointers.set(e.pointerId, at)
    const after = gesture()
    update(view.scale * after.span / before.span, false, before.focus, after.focus)
  }, { signal })
  dialog.addEventListener('pointerup', e => {
    if (!pointers.delete(e.pointerId) || !tap || distance(tap, point(e)) > 5) return
    if (e.target !== image) {
      if (view.scale === 1) dialog.close()
    } else if (e.pointerType === 'touch') {
      if (lastTouch && e.timeStamp - lastTouch.time < 320 && distance(tap, lastTouch) < 28) toggle(tap)
      lastTouch = { ...tap, time: e.timeStamp }
    }
    tap = undefined
  }, { signal })
  function cancel(e: PointerEvent) {
    if (pointers.delete(e.pointerId)) tap = lastTouch = undefined
  }
  dialog.addEventListener('pointercancel', cancel, { signal })
  dialog.addEventListener('lostpointercapture', cancel, { signal })

  return () => {
    events.abort()
    resize.disconnect()
  }
}
