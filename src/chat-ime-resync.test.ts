import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'orca/testing'
import { attachComposerImeResync } from './chat-ime-resync.ts'

function emit(target: EventTarget, type: string, key?: string) {
  target.dispatchEvent(Object.assign(new Event(type), { key }))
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
    win, doc: doc as unknown as Document,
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

test('pointer release settles for 20ms, then a 24ms blur preserves the final selection exactly once', () => {
  const { win, doc, composer, calls, tick, returnFromHost, focusComposer } = setup()
  composer.addEventListener('blur', () => {
    doc.hasFocus = () => false
    emit(win, 'blur')
    doc.hasFocus = () => true
  })
  returnFromHost()
  tick(105)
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
  tick(23)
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

test('window focus before textarea focus waits for the composer and falls back after 110ms', () => {
  const { win, composer, calls, tick, focusComposer } = setup()
  emit(win, 'blur')
  emit(win, 'focus')
  emit(win, 'pointerup')
  tick(50)
  focusComposer()
  for (const key of ['Shift', 'Control', 'Alt', 'Meta']) emit(composer, 'keydown', key)
  tick(109)
  assert.deepEqual(calls, [])
  tick(1)
  assert.deepEqual(calls, ['blur'])
  emit(win, 'pointerup')
  tick(500)
  assert.deepEqual(calls, roundTrip)
})

test('returning to a hidden panel with the composer still active needs only window focus', () => {
  const { win, doc, calls, tick, focusComposer } = setup()
  focusComposer()
  doc.visibilityState = 'hidden'
  emit(doc, 'visibilitychange')
  doc.visibilityState = 'visible'
  emit(doc, 'visibilitychange')
  emit(win, 'focus')
  tick(134)
  assert.deepEqual(calls, roundTrip)
})

test('internal focus changes never arm a resync', () => {
  const { win, doc, composer, calls, tick, focusComposer } = setup()
  focusComposer()
  doc.activeElement = {}
  emit(composer, 'blur')
  emit(doc, 'visibilitychange')
  focusComposer()
  emit(win, 'focus')
  emit(win, 'pointerup')
  tick(500)
  assert.deepEqual(calls, [])
})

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
      tick(134)
      assert.deepEqual(calls, roundTrip)
    }
  })
}

test('an ongoing composition survives a return from the host', () => {
  const { composer, calls, tick, returnFromHost } = setup()
  emit(composer, 'compositionstart')
  returnFromHost()
  tick(500)
  assert.deepEqual(calls, [])
  emit(composer, 'compositionend')
  returnFromHost()
  tick(134)
  assert.deepEqual(calls, roundTrip)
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
    tick(134)
    composer.disabled = composer.readOnly = false
    focusComposer()
    tick(134)
    assert.deepEqual(calls, [], change)
  }
})

test('another control, a new caret or a window losing focus during the blur prevents refocus', () => {
  for (const change of ['button', 'composer', 'window']) {
    const { doc, composer, calls, tick, returnFromHost } = setup()
    returnFromHost()
    tick(110)
    if (change === 'button') doc.activeElement = {}
    if (change === 'composer') doc.activeElement = composer
    if (change === 'window') doc.hasFocus = () => false
    tick(24)
    assert.deepEqual(calls, ['blur'], change)
    assert.equal(composer.dataset.imeResyncing, undefined)
  }
})

test('null or document root focus permits restoration and selection errors are harmless', () => {
  for (const root of [false, true]) {
    const { doc, composer, calls, tick, returnFromHost } = setup()
    returnFromHost()
    tick(110)
    doc.activeElement = root ? doc.documentElement : null
    composer.setSelectionRange = () => { throw new Error('selection unavailable') }
    tick(24)
    assert.deepEqual(calls, ['blur', ['focus', { preventScroll: true }]])
  }
})

test('another departure cancels pending work and only the next return can resync', () => {
  for (const event of ['blur', 'visibilitychange']) {
    const { win, doc, calls, tick, returnFromHost, focusComposer } = setup()
    returnFromHost()
    emit(win, 'pointerup')
    emit(win, 'blur')
    tick(150)
    assert.deepEqual(calls, [])
    focusComposer()
    tick(110)
    if (event === 'blur') {
      doc.hasFocus = () => false
      emit(win, 'blur')
    } else {
      doc.visibilityState = 'hidden'
      emit(doc, 'visibilitychange')
    }
    tick(24)
    assert.deepEqual(calls, ['blur'])
    doc.visibilityState = 'visible'
    doc.hasFocus = () => true
    focusComposer()
    tick(134)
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
    for (const type of ['focus', 'input', 'keydown', 'compositionstart', 'compositionend']) {
      assert.equal(getEventListeners(composer, type).length, 0)
    }
    returnFromHost()
    emit(win, 'pointerup')
    tick(500)
    assert.deepEqual(calls, phase === 'blur' ? ['blur'] : [])
  }
})
