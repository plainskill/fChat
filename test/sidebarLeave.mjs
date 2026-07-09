import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import './helpers.mjs'

import {
  getRooms,
  removeRoom,
} from '../src/identity.js'
import { LocalStorageMock } from './helpers.mjs'

describe('sidebar leave flow', () => {
  beforeEach(() => {
    globalThis.localStorage = new LocalStorageMock()
  })

  function makeRooms(count) {
    return Array.from({ length: count }, (_, i) => ({
      code: `test_${i}`,
      name: `Test Room ${i}`,
      lastSeen: Date.now() - i * 1000,
      status: i === 0 ? 'pending' : 'active',
    }))
  }

  it('removeRoom deletes the target room so getRooms no longer returns it', async () => {
    const rooms = makeRooms(3)
    globalThis.localStorage.setItem('fchat_rooms', JSON.stringify(rooms))

    assert.strictEqual(getRooms().length, 3)
    assert.ok(getRooms().some(r => r.code === 'test_1'))

    await removeRoom('test_1')

    const remaining = getRooms()
    assert.strictEqual(remaining.length, 2)
    assert.ok(!remaining.some(r => r.code === 'test_1'))
    assert.ok(remaining.some(r => r.code === 'test_0'))
    assert.ok(remaining.some(r => r.code === 'test_2'))
  })

  it('removeRoom with unknown code leaves room list unchanged', async () => {
    const rooms = makeRooms(2)
    globalThis.localStorage.setItem('fchat_rooms', JSON.stringify(rooms))

    await removeRoom('nonexistent')

    assert.strictEqual(getRooms().length, 2)
  })

  it('removeRoom then re-read matches the sidebar leave invariant: left room absent', async () => {
    const rooms = makeRooms(2)
    globalThis.localStorage.setItem('fchat_rooms', JSON.stringify(rooms))

    // Sidebar leave handler does: await removeRoom(code) then renderSidebar(identity, getRooms())
    // We verify the invariant that getRooms() reflects the removal without a page refresh.
    await removeRoom('test_0')

    const rendered = getRooms()
    assert.strictEqual(rendered.length, 1)
    assert.strictEqual(rendered[0].code, 'test_1')
    assert.ok(!rendered.some(r => r.code === 'test_0'))
  })

  it('multiple sequential removeRoom calls prune incrementally', async () => {
    const rooms = makeRooms(4)
    globalThis.localStorage.setItem('fchat_rooms', JSON.stringify(rooms))

    await removeRoom('test_0')
    assert.strictEqual(getRooms().length, 3)

    await removeRoom('test_2')
    assert.strictEqual(getRooms().length, 2)
    assert.ok(!getRooms().some(r => r.code === 'test_0'))
    assert.ok(!getRooms().some(r => r.code === 'test_2'))
    assert.ok(getRooms().some(r => r.code === 'test_1'))
    assert.ok(getRooms().some(r => r.code === 'test_3'))
  })
})
