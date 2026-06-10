const peerEvents = new Map()
const authorChatEvents = new Map()
const authorProposalLastTs = new Map()
const authorVoteEvents = new Map()

const PEER_RATE_LIMIT = { maxEvents: 30, windowMs: 5000 }
const VOTE_RATE_LIMIT = { maxVotes: 15, windowMs: 10000 }
const TIMESTAMP_TOLERANCE_MS = 120000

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
  events.push(Date.now())
  pruneOld(events, PEER_RATE_LIMIT.windowMs)
  enforceMapLimit(peerEvents, MAX_TRACKED_PEERS)
  return events.length <= PEER_RATE_LIMIT.maxEvents
}

export function checkChatRateLimit(pubkey, roomConfig) {
  const limit = roomConfig?.message_rate_limit || { count: 10, window_ms: 10000 }
  if (!authorChatEvents.has(pubkey)) authorChatEvents.set(pubkey, [])
  const events = authorChatEvents.get(pubkey)
  events.push(Date.now())
  pruneOld(events, limit.window_ms)
  enforceMapLimit(authorChatEvents, MAX_TRACKED_AUTHORS)
  return events.length <= limit.count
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
  events.push(Date.now())
  pruneOld(events, VOTE_RATE_LIMIT.windowMs)
  enforceMapLimit(authorVoteEvents, MAX_TRACKED_AUTHORS)
  return events.length <= VOTE_RATE_LIMIT.maxVotes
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
