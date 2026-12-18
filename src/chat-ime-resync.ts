type ResyncOptions = {
  win?: EventTarget
  doc?: Document
  setTimeout?: (callback: () => void, delay: number) => number
  clearTimeout?: (id: number) => void
}

// Electron GuestView can miss the textarea's input type while switching first responder.
// On return from the host, give it a separate frame with no text input before refocusing.
export function attachComposerImeResync(composer: HTMLTextAreaElement, options: ResyncOptions = {}) {
  const { win = window, doc = document } = options
  const schedule = options.setTimeout ?? ((callback, delay) => window.setTimeout(callback, delay))
  const cancel = options.clearTimeout ?? (id => window.clearTimeout(id))
  let timer: number | undefined
  let cameFromOutside = false
  let armed = false
  let resyncing = false
  let isComposing = false
  let userInteractedSinceFocus = false
  let snapshotValue = ''

  function reset() {
    if (timer !== undefined) cancel(timer)
    timer = undefined
    win.removeEventListener('pointerup', onPointerUp)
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
  }

  function onWindowBlur() {
    // composer.blur() runs synchronously before the refocus timer is set.
    if (resyncing && (timer === undefined || doc.hasFocus?.() !== false)) return
    leave()
  }

  function onVisibilityChange() {
    if (doc.visibilityState === 'hidden') leave()
  }

  function onInteraction() {
    userInteractedSinceFocus = true
    if (cameFromOutside) reset()
  }

  function onKeyDown(event: KeyboardEvent) {
    if (!['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) onInteraction()
  }

  function onCompositionStart() {
    isComposing = true
    onInteraction()
  }

  function onCompositionEnd() {
    isComposing = false
  }

  function runResync() {
    if (!armed) return
    reset()
    if (doc.activeElement !== composer || isComposing || userInteractedSinceFocus ||
      composer.value !== snapshotValue || composer.disabled || composer.readOnly) return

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
    }, 24)
  }

  function onPointerUp() {
    // Replace the fallback so even a late release gets the full settling delay.
    if (timer !== undefined) cancel(timer)
    timer = schedule(runResync, 20)
  }

  function arm() {
    if (!cameFromOutside || armed) return
    armed = true
    userInteractedSinceFocus = false
    snapshotValue = composer.value
    win.addEventListener('pointerup', onPointerUp, { once: true })
    timer = schedule(runResync, 110)
  }

  function onWindowFocus() {
    if (doc.activeElement === composer) arm()
  }

  win.addEventListener('blur', onWindowBlur)
  win.addEventListener('focus', onWindowFocus)
  doc.addEventListener('visibilitychange', onVisibilityChange)
  composer.addEventListener('focus', arm)
  composer.addEventListener('input', onInteraction)
  composer.addEventListener('keydown', onKeyDown)
  composer.addEventListener('compositionstart', onCompositionStart)
  composer.addEventListener('compositionend', onCompositionEnd)

  return function detach() {
    reset()
    win.removeEventListener('blur', onWindowBlur)
    win.removeEventListener('focus', onWindowFocus)
    doc.removeEventListener('visibilitychange', onVisibilityChange)
    composer.removeEventListener('focus', arm)
    composer.removeEventListener('input', onInteraction)
    composer.removeEventListener('keydown', onKeyDown)
    composer.removeEventListener('compositionstart', onCompositionStart)
    composer.removeEventListener('compositionend', onCompositionEnd)
  }
}
