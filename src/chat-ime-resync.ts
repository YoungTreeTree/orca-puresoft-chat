type ResyncOptions = {
  win?: EventTarget
  doc?: Document
  now?: () => number
  setTimeout?: (callback: () => void, delay: number) => number
  clearTimeout?: (id: number) => void
}

// Electron GuestView can miss the textarea's input type while switching first responder.
// On return from the host, give it a separate frame with no text input before refocusing.
export function attachComposerImeResync(composer: HTMLTextAreaElement, options: ResyncOptions = {}) {
  const { win = window, doc = document, now = Date.now } = options
  const schedule = options.setTimeout ?? ((callback, delay) => window.setTimeout(callback, delay))
  const cancel = options.clearTimeout ?? (id => window.clearTimeout(id))
  let timer: number | undefined
  let cameFromOutside = false
  let armed = false
  let resyncing = false
  let isComposing = false
  let userInteractedSinceFocus = false
  let snapshotValue = ''
  let ignoreUnpairedFocusUntil = 0
  let shiftFallbackDeadline = 0
  let shiftFallbackUsed = false
  let pendingLoneShift = false

  function reset() {
    if (timer !== undefined) cancel(timer)
    timer = undefined
    win.removeEventListener('pointerup', onPointerUp)
    // Ignore late focus notifications after a completed or cancelled return.
    // A real departure still lets the next return through immediately.
    ignoreUnpairedFocusUntil = now() + 300
    armed = false
    cameFromOutside = false
    if (resyncing) {
      delete composer.dataset.imeResyncing
      resyncing = false
    }
  }

  function leave() {
    reset()
    cameFromOutside = true
    pendingLoneShift = false
    shiftFallbackDeadline = 0
  }

  function onWindowBlur() {
    // composer.blur() runs synchronously before the refocus timer is set.
    if (resyncing && (timer === undefined || doc.hasFocus?.() !== false)) return
    leave()
  }

  function onVisibilityChange() {
    if (doc.visibilityState === 'hidden') leave()
    else if (doc.visibilityState === 'visible') onWindowFocus()
  }

  function onInteraction() {
    userInteractedSinceFocus = true
    pendingLoneShift = false
    shiftFallbackDeadline = 0
    if (armed || cameFromOutside) reset()
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'Shift') {
      pendingLoneShift = !event.repeat && !event.ctrlKey && !event.altKey && !event.metaKey &&
        !isComposing && !userInteractedSinceFocus && shiftFallbackDeadline > 0 && now() <= shiftFallbackDeadline
      return
    }
    pendingLoneShift = false
    if (!['Control', 'Alt', 'Meta'].includes(event.key)) onInteraction()
  }

  function onKeyUp(event: KeyboardEvent) {
    if (event.key !== 'Shift' || !pendingLoneShift) return
    pendingLoneShift = false
    if (now() > shiftFallbackDeadline || shiftFallbackUsed || armed || resyncing || !canResync()) return
    shiftFallbackUsed = true
    blurAndRestore()
  }

  function onCompositionStart() {
    isComposing = true
    onInteraction()
  }

  function onCompositionEnd() {
    isComposing = false
  }

  function canResync() {
    return doc.activeElement === composer && !isComposing && !userInteractedSinceFocus &&
      composer.value === snapshotValue && !composer.disabled && !composer.readOnly
  }

  function blurAndRestore() {
    const { selectionStart, selectionEnd, selectionDirection } = composer
    resyncing = true
    composer.dataset.imeResyncing = '1'
    composer.blur()
    if (!resyncing) return
    timer = schedule(() => {
      reset()
      const active = doc.activeElement
      if (active !== null && active !== doc.body && active !== doc.documentElement) return
      if (doc.hasFocus?.() === false) return
      composer.focus({ preventScroll: true })
      try { composer.setSelectionRange(selectionStart, selectionEnd, selectionDirection) } catch {}
    }, 40)
  }

  function runResync() {
    if (!armed) return
    reset()
    if (canResync()) blurAndRestore()
  }

  function onPointerUp() {
    // Replace the fallback so even a late release gets the full settling delay.
    if (timer !== undefined) cancel(timer)
    timer = schedule(runResync, 20)
  }

  function arm() {
    if (armed || resyncing) return
    cameFromOutside = false
    if (isComposing) return
    armed = true
    userInteractedSinceFocus = false
    snapshotValue = composer.value
    shiftFallbackDeadline = now() + 2000
    shiftFallbackUsed = false
    pendingLoneShift = false
    win.addEventListener('pointerup', onPointerUp, { once: true })
    timer = schedule(runResync, 180)
  }

  function onWindowFocus() {
    // Electron may omit window.blur across apps. Only window/document signals
    // can infer a return, never a focus change between controls in this panel.
    if (doc.activeElement === composer && (cameFromOutside || now() >= ignoreUnpairedFocusUntil)) arm()
  }

  function onComposerFocus() {
    if (cameFromOutside) arm()
  }

  win.addEventListener('blur', onWindowBlur)
  win.addEventListener('focus', onWindowFocus)
  doc.addEventListener('visibilitychange', onVisibilityChange)
  composer.addEventListener('focus', onComposerFocus)
  composer.addEventListener('input', onInteraction)
  composer.addEventListener('keydown', onKeyDown)
  composer.addEventListener('keyup', onKeyUp)
  composer.addEventListener('compositionstart', onCompositionStart)
  composer.addEventListener('compositionend', onCompositionEnd)

  return function detach() {
    reset()
    win.removeEventListener('blur', onWindowBlur)
    win.removeEventListener('focus', onWindowFocus)
    doc.removeEventListener('visibilitychange', onVisibilityChange)
    composer.removeEventListener('focus', onComposerFocus)
    composer.removeEventListener('input', onInteraction)
    composer.removeEventListener('keydown', onKeyDown)
    composer.removeEventListener('keyup', onKeyUp)
    composer.removeEventListener('compositionstart', onCompositionStart)
    composer.removeEventListener('compositionend', onCompositionEnd)
  }
}
