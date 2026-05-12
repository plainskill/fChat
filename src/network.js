import { getTorrentTrackers, getNostrRelays, getNostrOverride, getTorrentOverride, getStunServers, getStunOverride, getTurnServers, getTurnOverride } from './identity.js'

export let currentRoom = null
export let connectedPeers = new Map()
export let relayWs = null
export let selfId = null

const APP_ID = 'fchat-v0.1'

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
    servers.push({ urls: 'stun:stun.l.google.com:19302' })
    servers.push({ urls: 'stun:stun1.l.google.com:19302' })
    servers.push({ urls: 'stun:stun2.l.google.com:19302' })
    servers.push({ urls: 'stun:stun3.l.google.com:19302' })
    servers.push({ urls: 'stun:stun4.l.google.com:19302' })
    servers.push({ urls: 'stun:stun.stunprotocol.org:3478' })
    servers.push({ urls: 'stun:stun.nextcloud.com:443' })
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
let onPeerJoinCb = null
let onPeerLeaveCb = null

export async function joinRoom(code, topic, onPeerMessage, onPeerJoin, onPeerLeave) {
  selfId = crypto.randomUUID()
  onPeerJoinCb = onPeerJoin
  onPeerLeaveCb = onPeerLeave

  if (nostrRoom) { try { nostrRoom.leave() } catch {} nostrRoom = null }
  if (torrentRoom) { try { torrentRoom.leave() } catch {} torrentRoom = null }
  nostrSend = null
  torrentSend = null
  connectedPeers.clear()

  const rtcConfig = { iceServers: buildIceServers() }

  const nostrOverride = getNostrOverride()
  const torrentOverride = getTorrentOverride()
  const customNostrRelays = nostrOverride ? getNostrRelays() : []
  const customTorrentTrackers = torrentOverride ? getTorrentTrackers() : []

  try {
    const trysteroNostr = await import('@trystero-p2p/nostr')
    const config = { appId: APP_ID, rtcConfig }
    if (customNostrRelays.length > 0) {
      config.relayConfig = { urls: customNostrRelays }
    }
    nostrRoom = trysteroNostr.joinRoom(config, topic)
    const [send, onMessage] = nostrRoom.makeAction('msg')
    nostrSend = send
    onMessage(onPeerMessage)

    nostrRoom.onPeerJoin(peerId => {
      if (!connectedPeers.has(peerId)) {
        connectedPeers.set(peerId, { id: peerId, joinedAt: Date.now(), via: 'nostr' })
        if (onPeerJoinCb) onPeerJoinCb(peerId)
      }
    })
    nostrRoom.onPeerLeave(peerId => {
      connectedPeers.delete(peerId)
      if (onPeerLeaveCb) onPeerLeaveCb(peerId)
    })
  } catch (e) {
    console.warn('Nostr signaling unavailable:', e.message)
  }

  try {
    const trysteroTorrent = await import('@trystero-p2p/torrent')
    const config = { appId: APP_ID, rtcConfig }
    if (customTorrentTrackers.length > 0) {
      config.relayConfig = { urls: customTorrentTrackers }
    }
    torrentRoom = trysteroTorrent.joinRoom(config, topic)
    const [send, onMessage] = torrentRoom.makeAction('msg')
    torrentSend = send
    onMessage(onPeerMessage)

    torrentRoom.onPeerJoin(peerId => {
      if (!connectedPeers.has(peerId)) {
        connectedPeers.set(peerId, { id: peerId, joinedAt: Date.now(), via: 'torrent' })
        if (onPeerJoinCb) onPeerJoinCb(peerId)
      }
    })
    torrentRoom.onPeerLeave(peerId => {
      connectedPeers.delete(peerId)
      if (onPeerLeaveCb) onPeerLeaveCb(peerId)
    })
  } catch (e) {
    console.warn('Torrent signaling unavailable:', e.message)
  }

  if (!nostrSend && !torrentSend) {
    throw new Error('No signaling available - check network settings')
  }

  trysteroRoom = nostrRoom || torrentRoom
  currentRoom = code

  return trysteroRoom
}

export async function leaveRoom() {
  if (nostrRoom) {
    try { nostrRoom.leave() } catch {}
    nostrRoom = null
  }
  if (torrentRoom) {
    try { torrentRoom.leave() } catch {}
    torrentRoom = null
  }
  nostrSend = null
  torrentSend = null
  trysteroRoom = null
  onPeerJoinCb = null
  onPeerLeaveCb = null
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
  return new Promise((resolve, reject) => {
    try {
      const ws = new WebSocket(url)
      let authenticated = false

      ws.onmessage = (e) => {
        let data
        try { data = JSON.parse(e.data) } catch { return }

        if (data.type === 'challenge' && !authenticated) {
          const identity = getIdentity()
          if (!identity) { ws.close(); reject(new Error('No identity')); return }
          signFn(data.nonce).then(sig => {
            const authMsg = {
              type: 'auth',
              pubkey: identity.pubkey,
              username: identity.username,
              sig,
              nonce: data.nonce,
              usageKey: usageKey || ''
            }
            ws.send(JSON.stringify(authMsg))
          })
          return
        }

        if (data.type === 'auth_ok') {
          authenticated = true
          ws.send(JSON.stringify({ type: 'subscribe', roomId: roomCode }))
          relayWs = ws
          resolve(ws)
          return
        }

        if (data.type === 'auth_fail') {
          reject(new Error('Auth failed: ' + (data.reason || 'unknown')))
          ws.close()
          return
        }

        if (data.type === 'rate_limited') {
          return
        }

        if (authenticated) {
          try { onMessage(data) } catch {}
        }
      }

      ws.onopen = () => {}
      ws.onerror = () => reject(new Error('Relay connection failed'))
      ws.onclose = () => { relayWs = null }
    } catch (e) {
      reject(e)
    }
  })
}

export function disconnectRelay() {
  if (relayWs) { relayWs.close(); relayWs = null }
}

export function sendToRelay(data) {
  if (relayWs && relayWs.readyState === WebSocket.OPEN) {
    relayWs.send(JSON.stringify({ type: 'message', message: data }))
  }
}

export function requestRelaySync(roomCode, sinceTs) {
  if (relayWs && relayWs.readyState === WebSocket.OPEN) {
    relayWs.send(JSON.stringify({ type: 'sync_request', roomId: roomCode, since: sinceTs }))
  }
}
