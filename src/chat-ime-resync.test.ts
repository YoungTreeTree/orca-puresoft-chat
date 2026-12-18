import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'orca/testing'
import { attachComposerImeResync } from './chat-ime-resync.ts'

function emit(target: EventTarget, type: string, key?: string, modifiers: KeyboardEventInit = {}) {
  target.dispatchEvent(Object.assign(new Event(type), { key }, modifiers))
}

function tapShift(composer: EventTarget) {
  emit(composer, 'keydown', 'Shift')
  emit(composer, 'keyup', 'Shift')
}

function setup() {
  let now = 0
  let nextId = 0
  const timers = new Map<number, { at: number; callback: () => void }>()
  function tick(ms: number) {
    const end = now + ms
    while (timers.size) {
      const [id, task] = Array.from(timers).sort((a, b) => a[1].at - b[1].at)[0]
      if (task.at > end) break
      timers.delete(id)
      now = task.at
      task.callback()
    }
    now = end
  }

  const win = new EventTarget()
  const doc = Object.assign(new EventTarget(), {
    body: {}, documentElement: {}, activeElement: null as object | null,
    visibilityState: 'visible', hasFocus: (): boolean => true,
  })
  const calls: unknown[] = []
  const composer = Object.assign(new EventTarget(), {
    value: 'hello world', disabled: false, readOnly: false, dataset: {} as DOMStringMap,
    selectionStart: 0, selectionEnd: 0, selectionDirection: 'none',
    blur() {
      calls.push('blur')
      doc.activeElement = doc.body
      emit(composer, 'blur')
    },
    focus(options: FocusOptions) {
      calls.push(['focus', options])
      focusComposer()
    },
    setSelectionRange(...range: unknown[]) { calls.push(range) },
  })
  function focusComposer() {
    doc.activeElement = composer
    emit(composer, 'focus')
  }
  function returnFromHost() {
    emit(win, 'blur')
    focusComposer()
  }
  const detach = attachComposerImeResync(composer as unknown as HTMLTextAreaElement, {
    win, doc: doc as unknown as Document, now: () => now,
    setTimeout(callback, delay) {
      const id = nextId++
      timers.set(id, { at: now + delay, callback })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
  })
  return { win, doc, composer, calls, tick, timers, focusComposer, returnFromHost, detach }
}

const roundTrip = ['blur', ['focus', { preventScroll: true }], [0, 0, 'none']]

test('pointer release settles for 20ms, then a 40ms blur preserves the final selection exactly once', () => {
  const { win, doc, composer, calls, tick, returnFromHost, focusComposer } = setup()
  composer.addEventListener('blur', () => {
    doc.hasFocus = () => false
    emit(win, 'blur')
    doc.hasFocus = () => true
  })
  returnFromHost()
  tick(175)
  composer.selectionStart = 2
  composer.selectionEnd = 8
  composer.selectionDirection = 'backward'
  emit(win, 'pointerup')
  tick(19)
  emit(win, 'pointerup')
  assert.deepEqual(calls, [])
  tick(1)
  assert.deepEqual(calls, ['blur'])
  assert.equal(composer.dataset.imeResyncing, '1')
  composer.selectionStart = composer.selectionEnd = 0
  composer.selectionDirection = 'none'
  tick(39)
  assert.deepEqual(calls, ['blur'])
  tick(1)
  assert.deepEqual(calls, ['blur', ['focus', { preventScroll: true }], [2, 8, 'backward']])
  assert.equal(composer.dataset.imeResyncing, undefined)
  focusComposer()
  emit(win, 'focus')
  tick(500)
  assert.equal(calls.length, 3)
})

test('late window focus does not restart the pointer delay or resync twice', () => {
  const { win, calls, tick, returnFromHost } = setup()
  returnFromHost()
  emit(win, 'pointerup')
  tick(15)
  emit(win, 'focus')
  tick(5)
  assert.deepEqual(calls, ['blur'])
  tick(500)
  assert.deepEqual(calls, roundTrip)
})

test('window focus before textarea focus waits for the composer and falls back after 180ms', () => {
  const { win, composer, calls, tick, focusComposer } = setup()
  emit(win, 'blur')
  emit(win, 'focus')
  emit(win, 'pointerup')
  tick(50)
  focusComposer()
  for (const key of ['Shift', 'Control', 'Alt', 'Meta']) emit(composer, 'keydown', key)
  tick(179)
  assert.deepEqual(calls, [])
  tick(1)
  assert.deepEqual(calls, ['blur'])
  emit(win, 'pointerup')
  tick(39)
  assert.deepEqual(calls, ['blur'])
  tick(1)
  assert.deepEqual(calls, roundTrip)
})

test('visible and window focus on return to a hidden panel arm only once', () => {
  const { win, doc, calls, tick, focusComposer } = setup()
  focusComposer()
  doc.visibilityState = 'hidden'
  emit(doc, 'visibilitychange')
  doc.visibilityState = 'visible'
  emit(doc, 'visibilitychange')
  emit(win, 'focus')
  tick(220)
  assert.deepEqual(calls, roundTrip)
})

test('internal focus changes never arm a resync', () => {
  const { win, doc, composer, calls, tick, focusComposer } = setup()
  focusComposer()
  tick(500)
  doc.activeElement = {}
  emit(composer, 'blur')
  focusComposer()
  emit(win, 'pointerup')
  tick(500)
  tapShift(composer)
  assert.deepEqual(calls, [])
})

for (const signal of ['focus', 'visibilitychange']) {
  test(signal + ' recovers a missed window blur, debounced for 300ms after refocus', () => {
    const { win, doc, composer, calls, timers, tick, focusComposer } = setup()
    const notify = () => emit(signal === 'focus' ? win : doc, signal)
    notify()
    focusComposer()
    tick(500)
    assert.deepEqual(calls, [])
    notify()
    tick(179)
    assert.deepEqual(calls, [])
    notify()
    tick(41)
    assert.deepEqual(calls, roundTrip)
    tick(299)
    notify()
    assert.equal(timers.size, 0)
    tick(2)
    notify()
    tick(220)
    assert.deepEqual(calls, [...roundTrip, ...roundTrip])
    tapShift(composer)
    tick(40)
    assert.deepEqual(calls, [...roundTrip, ...roundTrip, ...roundTrip])
  })
}

for (const event of ['input', 'keydown', 'compositionstart']) {
  test(event + ' cancels both pending paths immediately, even if window focus arrives later', () => {
    for (const released of [false, true]) {
      const { win, composer, calls, tick, timers, returnFromHost } = setup()
      returnFromHost()
      if (released) emit(win, 'pointerup')
      emit(composer, event, 'a')
      if (event === 'compositionstart') emit(composer, 'compositionend')
      assert.equal(timers.size, 0)
      assert.equal(getEventListeners(win, 'pointerup').length, 0)
      emit(win, 'focus')
      emit(win, 'pointerup')
      tick(500)
      assert.deepEqual(calls, [])
      returnFromHost()
      tick(220)
      assert.deepEqual(calls, roundTrip)
    }
  })
}

test('an ongoing composition survives a return from the host', () => {
  const { win, doc, composer, calls, timers, tick, returnFromHost } = setup()
  emit(composer, 'compositionstart')
  returnFromHost()
  tick(500)
  emit(win, 'focus')
  emit(doc, 'visibilitychange')
  assert.equal(timers.size, 0)
  assert.deepEqual(calls, [])
  emit(composer, 'compositionend')
  returnFromHost()
  tick(220)
  assert.deepEqual(calls, roundTrip)
})

test('one lone Shift immediately repeats the 40ms blur and restores selection without a focus loop', () => {
  const { win, composer, calls, tick, timers, returnFromHost } = setup()
  returnFromHost()
  tick(600)
  assert.deepEqual(calls, roundTrip)
  composer.selectionStart = 1
  composer.selectionEnd = 6
  composer.selectionDirection = 'forward'
  composer.addEventListener('focus', () => emit(win, 'focus'))
  emit(composer, 'keydown', 'Shift')
  assert.deepEqual(calls, roundTrip)
  emit(composer, 'keyup', 'Shift')
  assert.deepEqual(calls, [...roundTrip, 'blur'])
  assert.equal(composer.dataset.imeResyncing, '1')
  tick(39)
  assert.deepEqual(calls, [...roundTrip, 'blur'])
  tick(1)
  assert.deepEqual(calls, [...roundTrip, 'blur', ['focus', { preventScroll: true }], [1, 6, 'forward']])
  assert.equal(composer.dataset.imeResyncing, undefined)
  assert.equal(timers.size, 0)
  tapShift(composer)
  tick(500)
  assert.equal(calls.length, 6)
})

test('the Shift deadline includes 2000ms from arming and is checked again on release', () => {
  for (const releaseAt of [2000, 2001]) {
    const { composer, calls, tick, returnFromHost } = setup()
    returnFromHost()
    tick(1999)
    emit(composer, 'keydown', 'Shift')
    tick(releaseAt - 1999)
    emit(composer, 'keyup', 'Shift')
    tick(40)
    tapShift(composer)
    tick(500)
    assert.deepEqual(calls, releaseAt === 2000 ? [...roundTrip, ...roundTrip] : roundTrip)
  }
})

test('Shift during the initial wait neither stacks a resync nor consumes the fallback', () => {
  const { composer, calls, tick, timers, returnFromHost } = setup()
  returnFromHost()
  tick(100)
  tapShift(composer)
  assert.deepEqual(calls, [])
  assert.equal(timers.size, 1)
  tick(120)
  assert.deepEqual(calls, roundTrip)
  tapShift(composer)
  tick(40)
  assert.deepEqual(calls, [...roundTrip, ...roundTrip])
})

test('Shift+A, input and composition invalidate both a held Shift and later taps', () => {
  for (const event of ['keydown', 'input', 'compositionstart']) {
    const { composer, calls, tick, returnFromHost } = setup()
    returnFromHost()
    tick(220)
    emit(composer, 'keydown', 'Shift')
    emit(composer, event, 'A', { shiftKey: true })
    if (event === 'compositionstart') emit(composer, 'compositionend')
    emit(composer, 'keyup', 'Shift')
    tapShift(composer)
    tick(500)
    assert.deepEqual(calls, roundTrip, event)
  }
})

test('repeat and modifier chords do not count as lone Shift or close the fallback window', () => {
  const { composer, calls, tick, returnFromHost } = setup()
  returnFromHost()
  tick(220)
  for (const modifiers of [{ repeat: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
    emit(composer, 'keydown', 'Shift', modifiers)
    emit(composer, 'keyup', 'Shift')
  }
  for (const key of ['Control', 'Alt', 'Meta']) {
    emit(composer, 'keydown', 'Shift')
    emit(composer, 'keydown', key)
    emit(composer, 'keyup', key)
    emit(composer, 'keyup', 'Shift')
  }
  assert.deepEqual(calls, roundTrip)
  tapShift(composer)
  tick(40)
  assert.deepEqual(calls, [...roundTrip, ...roundTrip])
})

test('leaving clears a held Shift and every return grants a fresh fallback', () => {
  const { win, composer, calls, tick, returnFromHost } = setup()
  returnFromHost()
  tick(220)
  emit(composer, 'keydown', 'Shift')
  emit(win, 'blur')
  emit(composer, 'keyup', 'Shift')
  tapShift(composer)
  assert.deepEqual(calls, roundTrip)
  for (let i = 0; i < 2; i++) {
    calls.length = 0
    returnFromHost()
    tick(220)
    tapShift(composer)
    tick(40)
    assert.deepEqual(calls, [...roundTrip, ...roundTrip])
  }
})

test('Shift rechecks the draft and editability and never steals focus from another control', () => {
  const { doc, composer, calls, tick, returnFromHost } = setup()
  returnFromHost()
  tick(220)
  composer.value = 'new draft'
  tapShift(composer)
  composer.value = 'hello world'
  composer.disabled = true
  tapShift(composer)
  composer.disabled = false
  composer.readOnly = true
  tapShift(composer)
  composer.readOnly = false
  doc.activeElement = {}
  tapShift(composer)
  assert.deepEqual(calls, roundTrip)
  doc.activeElement = composer
  tapShift(composer)
  doc.activeElement = {}
  tick(40)
  assert.deepEqual(calls, [...roundTrip, 'blur'])
})

test('changed text, disabled or read-only state and loss of focus skip the round trip', () => {
  for (const change of ['value', 'disabled', 'readOnly', 'focus']) {
    const { win, doc, composer, calls, tick, returnFromHost, focusComposer } = setup()
    returnFromHost()
    if (change === 'value') composer.value = 'new draft'
    if (change === 'disabled') composer.disabled = true
    if (change === 'readOnly') composer.readOnly = true
    if (change === 'focus') doc.activeElement = {}
    emit(win, 'focus')
    tick(220)
    composer.disabled = composer.readOnly = false
    focusComposer()
    tick(220)
    assert.deepEqual(calls, [], change)
  }
})

test('another control, a new caret or a window losing focus during the blur prevents refocus', () => {
  for (const change of ['button', 'composer', 'window']) {
    const { doc, composer, calls, tick, returnFromHost } = setup()
    returnFromHost()
    tick(180)
    if (change === 'button') doc.activeElement = {}
    if (change === 'composer') doc.activeElement = composer
    if (change === 'window') doc.hasFocus = () => false
    tick(40)
    assert.deepEqual(calls, ['blur'], change)
    assert.equal(composer.dataset.imeResyncing, undefined)
  }
})

test('null or document root focus permits restoration and selection errors are harmless', () => {
  for (const root of [false, true]) {
    const { doc, composer, calls, tick, returnFromHost } = setup()
    returnFromHost()
    tick(180)
    doc.activeElement = root ? doc.documentElement : null
    composer.setSelectionRange = () => { throw new Error('selection unavailable') }
    tick(40)
    assert.deepEqual(calls, ['blur', ['focus', { preventScroll: true }]])
  }
})

test('another departure cancels pending work and only the next return can resync', () => {
  for (const event of ['blur', 'visibilitychange']) {
    const { win, doc, calls, tick, returnFromHost, focusComposer } = setup()
    returnFromHost()
    emit(win, 'pointerup')
    emit(win, 'blur')
    tick(250)
    assert.deepEqual(calls, [])
    focusComposer()
    tick(180)
    if (event === 'blur') {
      doc.hasFocus = () => false
      emit(win, 'blur')
    } else {
      doc.visibilityState = 'hidden'
      emit(doc, 'visibilitychange')
    }
    tick(40)
    assert.deepEqual(calls, ['blur'])
    doc.visibilityState = 'visible'
    doc.hasFocus = () => true
    focusComposer()
    tick(220)
    assert.deepEqual(calls, ['blur', ...roundTrip])
  }
})

test('detach clears every listener, timer and focus marker at any stage', () => {
  for (const phase of ['fallback', 'pointer', 'blur']) {
    const { win, doc, composer, calls, timers, tick, returnFromHost, detach } = setup()
    returnFromHost()
    if (phase !== 'fallback') emit(win, 'pointerup')
    if (phase === 'blur') tick(20)
    detach()
    detach()
    assert.equal(timers.size, 0)
    assert.equal(composer.dataset.imeResyncing, undefined)
    for (const type of ['blur', 'focus', 'pointerup']) assert.equal(getEventListeners(win, type).length, 0)
    assert.equal(getEventListeners(doc, 'visibilitychange').length, 0)
    for (const type of ['focus', 'input', 'keydown', 'keyup', 'compositionstart', 'compositionend']) {
      assert.equal(getEventListeners(composer, type).length, 0)
    }
    returnFromHost()
    emit(win, 'pointerup')
    tick(500)
    assert.deepEqual(calls, phase === 'blur' ? ['blur'] : [])
  }
})
