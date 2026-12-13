// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 plainskill
import { getTorrentTrackers, getNostrRelays, getNostrOverride, getTorrentOverride, getStunServers, getStunOverride, getTurnServers, getTurnOverride } from './identity.js'
import { enqueue as enqueueRelay, flush as flushRelayQueue, clear as clearRelayQueue, queueSize as getRelayQueueSize, initRelayQueue } from './relayQueue.js'
import { signatureToDerBase64 } from './crypto.js'

export let currentRoom = null
export let connectedPeers = new Map()
export let activeRelay = null
const relayStates = new Set()
let relayConnectionState = null
const RELAY_CONNECT_TIMEOUT_MS = 10000
const RELAY_MAX_FRAME_BYTES = 1024 * 1024

const RELAY_RECONNECT_BASE = 500
const RELAY_RECONNECT_MAX = 15000
export let selfId = null
let heartbeatTimer = null
let reconnectTimer = null
let isReconnecting = false
let lastPeerActivity = Date.now()
let everHadPeers = false
let nostrModuleRef = null

// True when no signaling sockets exist to retry against yet (module not
// loaded) — treated as healthy so solo rooms don't churn. When the nostr
// module is present, healthy means at least one relay socket is open or
// connecting.
function signalingHealthy() {
  try {
    const socks = nostrModuleRef?.getRelaySockets?.()
    if (!socks) return true
    const vals = Object.values(socks)
    if (!vals.length) return false
    return vals.some(s => s?.readyState === WebSocket.OPEN || s?.readyState === WebSocket.CONNECTING)
  } catch { return true }
}
let lastJoinedTopics = null
let reconnectAttempts = 0
let roomCode = null
let roomTopic = null
let onPeerMessageCb = null
let onPeerJoinCb = null
let onPeerLeaveCb = null
let onReconnectCb = null
const MAX_RAPID_RECONNECTS = 5
const RAPID_RECONNECT_INTERVAL = 1000
const BACKOFF_DELAY = 10000

const APP_ID = 'fchat-v0.2'

// Fallback signaling defaults when the user disables custom signaling.
// Mirrors identity.js's curated lists (verified reachable, accept
// Trystero ephemeral signaling events; excludes big social relays that
// rate-limit/block them, and dead relays that spam the console).
const DEFAULT_NOSTR_RELAYS = [
  'wss://purplerelay.com',
  'wss://nostr.data.haus',
  'wss://relay.artio.inf.unibe.ch',
  'wss://nostr.islandarea.net',
  'wss://relay.froth.zone',
  'wss://nostr.vulpem.com',
  'wss://relay.agorist.space'
]
const DEFAULT_TORRENT_TRACKERS = [
  'wss://tracker.webtorrent.dev',
  'wss://tracker.files.fm',
  'wss://tracker.openwebtorrent.com'
]

const DEFAULT_STUN_SERVERS = [
  'stun:stun.l.google.com:19302',
  'stun:stun.cloudflare.com:3478',
  'stun:stun.twilio.com:3478',
  'stun:stun.1und1.de:3478',
  'stun:stun.mixer.com:3478'
]

function buildIceServers() {
  const servers = []

  const stunServers = getStunServers()
  const stunOverride = getStunOverride()

  const turnServers = getTurnServers()
  const turnOverride = getTurnOverride()

  if (stunOverride && stunServers.length > 0) {
    for (const url of stunServers) {
      servers.push({ urls: url })
    }
  } else if (!stunOverride) {
    for (const url of DEFAULT_STUN_SERVERS) {
      servers.push({ urls: url })
    }
  }

  if (turnOverride && turnServers.length > 0) {
    for (const turnServer of turnServers) {
      const url = typeof turnServer === 'string' ? turnServer : turnServer?.url
      if (!url) continue
      const server = { urls: url }
      if (turnServer?.username) server.username = turnServer.username
      if (turnServer?.credential) server.credential = turnServer.credential
      servers.push(server)
    }
  }

  return servers
}

let nostrRoom = null
let torrentRoom = null
let nostrSend = null
let torrentSend = null
let trysteroRoom = null

function startHeartbeat() {
  stopHeartbeat()
  heartbeatTimer = setInterval(() => {
    const now = Date.now()
    if (connectedPeers.size > 0) {
      lastPeerActivity = now
      reconnectAttempts = 0
      everHadPeers = true
    }
    // Solo rooms are legitimate (everything local); churn-reconnect only
    // when we previously had peers and lost them, or when signaling itself
    // is dead (initial join failed transiently) so we don't stick forever.
    if (connectedPeers.size === 0 && (now - lastPeerActivity) > 4000 && (everHadPeers || !signalingHealthy())) {
      if (!isReconnecting && lastJoinedTopics) {
        if (reconnectAttempts >= MAX_RAPID_RECONNECTS) {
          if (!reconnectTimer) {
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null
              reconnectAttempts = 0
              attemptReconnect()
            }, BACKOFF_DELAY)
          }
        } else {
          attemptReconnect()
        }
      } else {
        lastPeerActivity = now
      }
    }
  }, 1000)
}

function stopHeartbeat() {
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
}

function stopReconnect() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
}

async function attemptReconnect() {
  if (!lastJoinedTopics || isReconnecting) return
  isReconnecting = true
  reconnectAttempts++
  try {
    const { code, topic } = lastJoinedTopics
    const msgCb = onPeerMessageCb
    const joinCb = onPeerJoinCb
    const leaveCb = onPeerLeaveCb
    const reconnCb = onReconnectCb
    await leaveRoom()
    if (typeof reconnCb === 'function') {
      try { reconnCb(code) } catch (e) { console.warn('Reconnect callback error:', e) }
    }
    await joinRoom(code, topic, msgCb, joinCb, leaveCb, reconnCb)
  } catch (e) {
    console.warn('Reconnect attempt failed:', e.message || e)
  } finally {
    isReconnecting = false
  }
}

export function getConnectionHealth() {
  return {
    connected: connectedPeers.size > 0,
    peerCount: connectedPeers.size,
    hasNostr: !!nostrRoom,
    hasTorrent: !!torrentRoom
  }
}

// Adapt both Trystero APIs: <=0.24 makeAction() returned [send, onMessage]
// and handlers received a bare peerId; >=0.27 returns an action object
// {send(data,{target}), onMessage((data,ctx))} and join/leave handlers
// receive context objects. Our bundled dependency is 0.27, but supporting
// both keeps this resilient to either resolution.
function adaptTrysteroRoom(room) {
  const action = room.makeAction('msg')
  let send, onMessage
  if (Array.isArray(action)) {
    ;[send, onMessage] = action
  } else {
    send = (data, peerId) => action.send(data, peerId ? { target: peerId } : undefined)
    onMessage = (cb) => action.onMessage((data, ctx) => cb(data, ctx?.peerId))
  }
  const peerIdOf = (ctx) => (typeof ctx === 'string' ? ctx : ctx?.peerId)
  return {
    send,
    onMessage,
    onPeerJoin: (cb) => room.onPeerJoin((ctx) => cb(peerIdOf(ctx))),
    onPeerLeave: (cb) => room.onPeerLeave((ctx) => cb(peerIdOf(ctx)))
  }
}

export async function joinRoom(code, topic, onPeerMessage, onPeerJoin, onPeerLeave, onReconnect) {
  selfId = crypto.randomUUID()
  onPeerMessageCb = onPeerMessage
  onPeerJoinCb = onPeerJoin
  onPeerLeaveCb = onPeerLeave
  onReconnectCb = onReconnect
  roomCode = code
  roomTopic = topic
  lastJoinedTopics = { code, topic }
  everHadPeers = false
  lastPeerActivity = Date.now()
  stopHeartbeat()
  stopReconnect()
  isReconnecting = false
  reconnectAttempts = 0

  if (nostrRoom) { try { nostrRoom.leave() } catch {} nostrRoom = null }
  if (torrentRoom) { try { torrentRoom.leave() } catch {} torrentRoom = null }
  nostrSend = null
  torrentSend = null
  connectedPeers.clear()

  const rtcConfig = {
    iceServers: buildIceServers(),
    bundlePolicy: 'max-bundle',
    iceTransportPolicy: 'all'
  }

  const nostrOverride = getNostrOverride()
  const torrentOverride = getTorrentOverride()
  const customNostrRelays = nostrOverride ? getNostrRelays() : []
  const customTorrentTrackers = torrentOverride ? getTorrentTrackers() : []

  // Parallel Nostr join
  const nostrPromise = (async () => {
    try {
      const trysteroNostr = await import('@trystero-p2p/nostr')
      const config = { appId: APP_ID, rtcConfig }
      {
        const urls = customNostrRelays.length > 0 ? customNostrRelays : DEFAULT_NOSTR_RELAYS
        config.relayConfig = { urls, redundancy: Math.min(urls.length, 6) }
      }
      nostrModuleRef = trysteroNostr
      nostrRoom = trysteroNostr.joinRoom(config, topic)
      const adapted = adaptTrysteroRoom(nostrRoom)
      nostrSend = adapted.send
      adapted.onMessage(onPeerMessage)

      adapted.onPeerJoin(peerId => {
        if (!connectedPeers.has(peerId)) {
          connectedPeers.set(peerId, { id: peerId, joinedAt: Date.now(), via: 'nostr' })
          if (onPeerJoinCb) onPeerJoinCb(peerId)
        }
      })
      adapted.onPeerLeave(peerId => {
        connectedPeers.delete(peerId)
        if (onPeerLeaveCb) onPeerLeaveCb(peerId)
      })
      return true
    } catch (e) {
      console.warn('Nostr signaling unavailable:', e?.message || e)
      return false
    }
  })()

  // Parallel Torrent join
  const torrentPromise = (async () => {
    try {
      const trysteroTorrent = await import('@trystero-p2p/torrent')
      const config = { appId: APP_ID, rtcConfig }
      config.relayConfig = { urls: customTorrentTrackers.length > 0 ? customTorrentTrackers : DEFAULT_TORRENT_TRACKERS }
      torrentRoom = trysteroTorrent.joinRoom(config, topic)
      const adapted = adaptTrysteroRoom(torrentRoom)
      torrentSend = adapted.send
      adapted.onMessage(onPeerMessage)

      adapted.onPeerJoin(peerId => {
        if (!connectedPeers.has(peerId)) {
          connectedPeers.set(peerId, { id: peerId, joinedAt: Date.now(), via: 'torrent' })
          if (onPeerJoinCb) onPeerJoinCb(peerId)
        }
      })
      adapted.onPeerLeave(peerId => {
        connectedPeers.delete(peerId)
        if (onPeerLeaveCb) onPeerLeaveCb(peerId)
      })
      return true
    } catch (e) {
      console.warn('Torrent signaling unavailable:', e?.message || e)
      return false
    }
  })()

  const [nostrOk, torrentOk] = await Promise.all([nostrPromise, torrentPromise])

  if (!nostrOk && !torrentOk) {
    throw new Error('No signaling available - check network settings')
  }

  trysteroRoom = nostrRoom || torrentRoom
  currentRoom = code
  startHeartbeat()

  return trysteroRoom
}

export async function leaveRoom() {
  stopHeartbeat()
  stopReconnect()
  isReconnecting = false
  reconnectAttempts = 0
  everHadPeers = false
  lastJoinedTopics = null
  roomCode = null
  roomTopic = null
  onPeerMessageCb = null
  onPeerJoinCb = null
  onPeerLeaveCb = null
  onReconnectCb = null
  if (nostrRoom) {
    try { nostrRoom.leave() } catch (e) { console.warn('Nostr leave error:', e?.message) }
    nostrRoom = null
  }
  if (torrentRoom) {
    try { torrentRoom.leave() } catch (e) { console.warn('Torrent leave error:', e?.message) }
    torrentRoom = null
  }
  nostrSend = null
  torrentSend = null
  trysteroRoom = null
  connectedPeers.clear()
  currentRoom = null
  disconnectRelay()

  if (typeof window !== 'undefined' && window.__fChatClearConfigTimer) {
    window.__fChatClearConfigTimer()
  }
}

export function broadcast(data) {
  if (nostrSend && nostrRoom) nostrSend(data)
  if (torrentSend && torrentRoom) torrentSend(data)
}

export function sendToPeer(peerId, data) {
  const peerInfo = connectedPeers.get(peerId)
  if (!peerInfo) {
    if (nostrSend) nostrSend(data, peerId)
    if (torrentSend) torrentSend(data, peerId)
    return
  }
  if (peerInfo.via === 'nostr' && nostrSend) {
    nostrSend(data, peerId)
  } else if (peerInfo.via === 'torrent' && torrentSend) {
    torrentSend(data, peerId)
  } else {
    if (nostrSend) nostrSend(data, peerId)
    if (torrentSend) torrentSend(data, peerId)
  }
}

export function getPeerCount() {
  return connectedPeers.size
}

export function getPeerIds() {
  return [...connectedPeers.keys()]
}

export function connectRelay(url, roomCode, onMessage, getIdentity, signFn, usageKey) {
  const state = {
    url,
    roomCode,
    onMessage,
    getIdentity,
    signFn,
    usageKey,
    ws: null,
    authenticated: false,
    attempts: 0,
    timer: null,
    closed: false,
    _connectTimer: null
  }
  relayStates.add(state)
  relayConnectionState = state
  initRelayQueue(
    (payload) => { if (activeRelay && activeRelay.readyState === WebSocket.OPEN) activeRelay.send(payload) },
    () => activeRelay && activeRelay.readyState === WebSocket.OPEN
  )

  return new Promise((resolve, reject) => {
    let settled = false
    const settle = (fn, val) => {
      if (settled) return
      settled = true
      if (state._connectTimer) { clearTimeout(state._connectTimer); state._connectTimer = null }
      fn(val)
    }
    try {
      const ws = new WebSocket(url)
      state.ws = ws
      // A relay that accepts the socket but never challenges must not
      // leave enterRoom awaiting forever.
      state._connectTimer = setTimeout(() => {
        try { ws.close() } catch {}
        settle(reject, new Error('Relay connection timed out'))
      }, RELAY_CONNECT_TIMEOUT_MS)

      ws.onmessage = (e) => {
        // Bound work before parsing: oversized frames are dropped unparsed.
        if (typeof e.data === 'string' && e.data.length > RELAY_MAX_FRAME_BYTES) return
        let data
        try { data = JSON.parse(e.data) } catch { return }

        if (data.type === 'challenge' && !state.authenticated) {
          const identity = state.getIdentity()
          if (!identity) { try { ws.close() } catch {} settle(reject, new Error('No identity')); return }
          // Domain-separated payload: the relay can no longer harvest a
          // signature over a bare nonce for replay as another protocol
          // message. Convert raw P1363 -> DER (low-S) for the Go verifier.
          state.signFn('fchat-relay-auth-v1\n' + data.nonce).then(rawSig => {
            let sig = rawSig
            try { sig = signatureToDerBase64(rawSig) } catch {}
            const authMsg = {
              type: 'auth',
              pubkey: identity.pubkey,
              username: identity.username,
              sig,
              nonce: data.nonce,
              usageKey: state.usageKey || ''
            }
            ws.send(JSON.stringify(authMsg))
          }).catch(() => { try { ws.close() } catch {} })
          return
        }

        if (data.type === 'auth_ok') {
          state.authenticated = true
          state.attempts = 0
          ws.send(JSON.stringify({ type: 'subscribe', roomId: state.roomCode }))
          activeRelay = ws
          flushRelayQueue()
          settle(resolve, ws)
          return
        }

        if (data.type === 'auth_fail') {
          settle(reject, new Error('Auth failed: ' + (data.reason || 'unknown')))
          try { ws.close() } catch {}
          return
        }

        if (data.type === 'rate_limited') {
          return
        }

        if (state.authenticated) {
          try { state.onMessage(data) } catch {}
        }
      }

      ws.onerror = () => settle(reject, new Error('Relay connection failed'))
      ws.onclose = () => {
        if (activeRelay === ws) activeRelay = null
        if (state.authenticated && !state.closed) {
          scheduleRelayReconnect(state)
        }
      }
    } catch (e) {
      settle(reject, e)
    }
  })
}

function scheduleRelayReconnect(state) {
  if (!state || state.closed || state.timer || !relayStates.has(state)) return
  const delay = Math.min(RELAY_RECONNECT_BASE * Math.pow(2, state.attempts), RELAY_RECONNECT_MAX)
  state.attempts++
  state.timer = setTimeout(async () => {
    state.timer = null
    if (state.closed || !relayStates.has(state)) return
    try {
      await connectRelay(state.url, state.roomCode, state.onMessage, state.getIdentity, state.signFn, state.usageKey)
      relayStates.delete(state)
    } catch {
      scheduleRelayReconnect(state)
    }
  }, delay)
}

export function disconnectRelay() {
  for (const state of relayStates) {
    state.closed = true
    if (state.timer) { clearTimeout(state.timer); state.timer = null }
    if (state._connectTimer) { clearTimeout(state._connectTimer); state._connectTimer = null }
    if (state.ws) { try { state.ws.close() } catch {} }
  }
  relayStates.clear()
  relayConnectionState = null
  clearRelayQueue()
  activeRelay = null
}

export function sendToRelay(data) {
  const payload = JSON.stringify({ type: 'message', message: data })
  if (activeRelay && activeRelay.readyState === WebSocket.OPEN) {
    activeRelay.send(payload)
  } else {
    enqueueRelay(payload)
  }
}

export function sendToRelayRaw(data) {
  const payload = JSON.stringify(data)
  if (activeRelay && activeRelay.readyState === WebSocket.OPEN) {
    activeRelay.send(payload)
  } else {
    enqueueRelay(payload)
  }
}

export function requestRelaySync(roomCode, sinceTs) {
  const payload = JSON.stringify({ type: 'sync_request', roomId: roomCode, since: sinceTs })
  if (activeRelay && activeRelay.readyState === WebSocket.OPEN) {
    activeRelay.send(payload)
  } else {
    enqueueRelay(payload)
  }
}

export { getRelayQueueSize, clearRelayQueue }
