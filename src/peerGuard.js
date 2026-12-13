// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 plainskill
const peerEvents = new Map()
const authorChatEvents = new Map()
const authorProposalLastTs = new Map()
const authorVoteEvents = new Map()

const PEER_RATE_LIMIT = { maxEvents: 30, windowMs: 5000 }
const VOTE_RATE_LIMIT = { maxVotes: 15, windowMs: 10000 }
const TIMESTAMP_TOLERANCE_MS = 120000

// Proof-of-work for join_request anti-Sybil gating
// 16 bits = ~65K hashes average to solve (~1s desktop), 1 hash to verify
export const POW_BITS = 16
const POW_YIELD_INTERVAL = 4096
const encoder = new TextEncoder()

// Test whether the top `bits` of a SHA-256 digest are zero.
// Uses raw byte comparison to avoid expensive hex conversion in the hot loop.
function powPrefixMatch(arr, bits) {
  const fullBytes = bits >> 3
  for (let i = 0; i < fullBytes; i++) {
    if (arr[i] !== 0) return false
  }
  const remBits = bits & 7
  if (remBits > 0) {
    // top `remBits` bits of the next byte must be zero
    if (arr[fullBytes] >= (1 << (8 - remBits))) return false
  }
  return true
}

function hashToHex(arr) {
  return Array.from(new Uint8Array(arr))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')
}

export async function solvePow(input, bits = POW_BITS) {
  let nonce = 0
  let iter = 0
  while (true) {
    const data = encoder.encode(input + ':' + nonce.toString(16))
    const hashBuf = await crypto.subtle.digest('SHA-256', data)
    const arr = new Uint8Array(hashBuf)
    if (powPrefixMatch(arr, bits)) {
      return { nonce, hash: hashToHex(arr) }
    }
    nonce++
    iter++
    if (iter % POW_YIELD_INTERVAL === 0) {
      await new Promise(r => setTimeout(r, 0))
    }
  }
}

export async function checkPow(input, nonce, bits = POW_BITS) {
  const data = encoder.encode(input + ':' + (typeof nonce === 'number' ? nonce.toString(16) : nonce))
  const hashBuf = await crypto.subtle.digest('SHA-256', data)
  return powPrefixMatch(new Uint8Array(hashBuf), bits)
}

const MAX_TRACKED_PEERS = 500
const MAX_TRACKED_AUTHORS = 500

function pruneOld(arr, windowMs) {
  const cutoff = Date.now() - windowMs
  while (arr.length > 0 && arr[0] < cutoff) arr.shift()
}

function enforceMapLimit(map, maxSize) {
  if (map.size > maxSize) {
    let toDelete = map.size - maxSize
    for (const key of map.keys()) {
      map.delete(key)
      if (--toDelete <= 0) break
    }
  }
}

export function checkPeerEventRate(peerId) {
  if (peerId === 'relay') return true
  if (!peerEvents.has(peerId)) peerEvents.set(peerId, [])
  const events = peerEvents.get(peerId)
  pruneOld(events, PEER_RATE_LIMIT.windowMs)
  // Do not record over-limit events: pushing unconditionally let a flooder
  // grow the array without bound inside the window.
  if (events.length >= PEER_RATE_LIMIT.maxEvents) return false
  events.push(Date.now())
  enforceMapLimit(peerEvents, MAX_TRACKED_PEERS)
  return true
}

export function checkChatRateLimit(pubkey, roomConfig) {
  const limit = roomConfig?.message_rate_limit || { count: 10, window_ms: 10000 }
  if (!authorChatEvents.has(pubkey)) authorChatEvents.set(pubkey, [])
  const events = authorChatEvents.get(pubkey)
  pruneOld(events, limit.window_ms)
  if (events.length >= limit.count) return false
  events.push(Date.now())
  enforceMapLimit(authorChatEvents, MAX_TRACKED_AUTHORS)
  return true
}

export function checkProposalCooldown(pubkey, roomConfig) {
  const cooldown = roomConfig?.proposal_cooldown || 0
  if (cooldown <= 0) return true
  const lastTs = authorProposalLastTs.get(pubkey) || 0
  const now = Date.now()
  if (now - lastTs < cooldown) return false
  authorProposalLastTs.set(pubkey, now)
  enforceMapLimit(authorProposalLastTs, MAX_TRACKED_AUTHORS)
  return true
}

export function checkVoteRateLimit(pubkey) {
  if (!authorVoteEvents.has(pubkey)) authorVoteEvents.set(pubkey, [])
  const events = authorVoteEvents.get(pubkey)
  pruneOld(events, VOTE_RATE_LIMIT.windowMs)
  if (events.length >= VOTE_RATE_LIMIT.maxVotes) return false
  events.push(Date.now())
  enforceMapLimit(authorVoteEvents, MAX_TRACKED_AUTHORS)
  return true
}

export function validateTimestamp(ts) {
  if (typeof ts !== 'number') return false
  return Math.abs(Date.now() - ts) <= TIMESTAMP_TOLERANCE_MS
}

export function cleanupPeer(peerId, pubkey) {
  peerEvents.delete(peerId)
  if (pubkey) {
    authorChatEvents.delete(pubkey)
    authorProposalLastTs.delete(pubkey)
    authorVoteEvents.delete(pubkey)
  }
}

export function reset() {
  peerEvents.clear()
  authorChatEvents.clear()
  authorProposalLastTs.clear()
  authorVoteEvents.clear()
}
