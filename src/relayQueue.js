// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 plainskill
const MAX_QUEUE_SIZE = 100
const QUEUE_TTL_MS = 300000

let queue = []
let sendFn = null
let isConnectedFn = null

export function initRelayQueue(send, isConnected) {
  sendFn = send
  isConnectedFn = isConnected
  // Deliberately do NOT clear the queue: init runs on every (re)connect,
  // and clearing here discarded messages queued while offline at exactly
  // the moment flushRelayQueue() was about to send them.
}

export function enqueue(payload) {
  const now = Date.now()
  queue = queue.filter(e => now - e.ts < QUEUE_TTL_MS)
  if (queue.length >= MAX_QUEUE_SIZE) queue.shift()
  queue.push({ payload, ts: now })
}

export function flush() {
  if (!isConnectedFn || !isConnectedFn()) return
  const now = Date.now()
  const valid = queue.filter(e => now - e.ts < QUEUE_TTL_MS)
  queue = []
  const failed = []
  for (const entry of valid) {
    try { sendFn(entry.payload) } catch { failed.push(entry) }
  }
  // Transient send failures keep their messages for the next flush
  // instead of being silently dropped.
  if (failed.length) queue = [...failed, ...queue]
}

export function queueSize() {
  const now = Date.now()
  return queue.filter(e => now - e.ts < QUEUE_TTL_MS).length
}

export function clear() {
  queue = []
}

export function getQueueForTesting() {
  return queue
}

export const MAX_QUEUE_SIZE_FOR_TESTING = MAX_QUEUE_SIZE
export const QUEUE_TTL_MS_FOR_TESTING = QUEUE_TTL_MS
