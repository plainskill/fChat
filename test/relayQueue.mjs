import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  initRelayQueue, enqueue, flush, queueSize, clear,
  getQueueForTesting, MAX_QUEUE_SIZE_FOR_TESTING, QUEUE_TTL_MS_FOR_TESTING
} from '../src/relayQueue.js'

describe('relayQueue', () => {
  let sent
  let connected

  beforeEach(() => {
    sent = []
    connected = false
    clear()
    initRelayQueue(
      (payload) => sent.push(payload),
      () => connected
    )
  })

  it('enqueues when disconnected', () => {
    enqueue('msg1')
    enqueue('msg2')
    assert.equal(queueSize(), 2)
    assert.deepEqual(sent, [])
  })

  it('flushes all queued messages on reconnect', () => {
    enqueue('msg1')
    enqueue('msg2')
    connected = true
    flush()
    assert.equal(queueSize(), 0)
    assert.deepEqual(sent, ['msg1', 'msg2'])
  })

  it('does not flush when still disconnected', () => {
    enqueue('msg1')
    flush()
    assert.equal(queueSize(), 1)
    assert.deepEqual(sent, [])
  })

  it('clears queue on clear()', () => {
    enqueue('msg1')
    enqueue('msg2')
    clear()
    assert.equal(queueSize(), 0)
  })

  it('evicts oldest when queue exceeds max size', () => {
    for (let i = 0; i < MAX_QUEUE_SIZE_FOR_TESTING + 5; i++) {
      enqueue(`msg-${i}`)
    }
    assert.equal(queueSize(), MAX_QUEUE_SIZE_FOR_TESTING)
    const q = getQueueForTesting()
    assert.equal(q[0].payload, `msg-5`)
  })

  it('expires entries older than TTL', () => {
    const old = Date.now() - QUEUE_TTL_MS_FOR_TESTING - 1000
    const q = getQueueForTesting()
    q.push({ payload: 'expired', ts: old })
    enqueue('fresh')
    assert.equal(queueSize(), 1)
    assert.equal(getQueueForTesting()[0].payload, 'fresh')
  })

  it('flush skips expired entries', () => {
    const old = Date.now() - QUEUE_TTL_MS_FOR_TESTING - 1000
    const q = getQueueForTesting()
    q.push({ payload: 'expired', ts: old })
    q.push({ payload: 'fresh', ts: Date.now() })
    connected = true
    flush()
    assert.deepEqual(sent, ['fresh'])
    assert.equal(queueSize(), 0)
  })

  it('requeues messages when send fails', () => {
    initRelayQueue(
      () => { throw new Error('boom') },
      () => true
    )
    enqueue('msg1')
    enqueue('msg2')
    flush()
    // Failed sends are retained for the next flush, not silently dropped.
    assert.equal(queueSize(), 2)
    // And they deliver once the sender recovers.
    initRelayQueue((payload) => sent.push(payload), () => true)
    flush()
    assert.deepEqual(sent, ['msg1', 'msg2'])
    assert.equal(queueSize(), 0)
  })

  it('re-init preserves queue (reconnect must not wipe offline messages)', () => {
    enqueue('old')
    initRelayQueue(
      (p) => sent.push(p),
      () => connected
    )
    assert.equal(queueSize(), 1)
  })
})
