import assert from 'node:assert/strict'
import { test } from 'orca/testing'
import { transform } from './chat-lightbox.ts'

const initial = { x: 0, y: 0, scale: 1 }
const frame = { width: 320, height: 640 }
const image = { width: 320, height: 200 }

test('lightbox clamps zoom and resets both offsets after a drag', () => {
  const zoom = transform(initial, 9, image, frame, { x: 80, y: -30 })
  assert.deepEqual(zoom, { x: -240, y: 80, scale: 4 })
  assert.deepEqual(transform(zoom, .2, image, frame), initial)
})

test('lightbox tracks the moving pinch center and bounds each axis independently', () => {
  const zoom = transform(initial, 2, image, frame, { x: 30, y: 0 }, { x: 55, y: 22 })
  assert.deepEqual(zoom, { x: -5, y: 0, scale: 2 })
  const edge = transform(zoom, 2, image, frame, { x: 0, y: 0 }, { x: -520, y: 420 })
  assert.deepEqual(edge, { x: -160, y: 0, scale: 2 })
  const wide = { width: 420, height: 640 }
  assert.deepEqual(transform(edge, 2, image, wide), { x: -110, y: 0, scale: 2 })
})

test('a double-click zoom on a 360px sidebar preview permits a pan and restores the full image', () => {
  const photo = { width: 360, height: 230 }
  const sidebar = { width: 360, height: 746 }
  const zoom = transform(initial, 2.2, photo, sidebar)
  const pan = transform(zoom, 2.2, photo, sidebar, { x: -30, y: 0 }, { x: 30, y: 22 })
  assert.deepEqual(pan, { x: 60, y: 0, scale: 2.2 })
  assert.deepEqual(transform(pan, 1, photo, sidebar), initial)
})
