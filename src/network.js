import { getTorrentTrackers, getNostrRelays, getIpfsNodes } from './identity.js'

export let currentRoom = null
export let connectedPeers = new Map()
export let relayWs = null
export let selfId = null

const APP_ID = 'fchat-v0.1'
let trysteroRoom = null
let sendFn = null
let onPeerJoinCb = null
let onPeerLeaveCb = null

export async function joinRoom(code, topic, onPeerMessage, onPeerJoin, onPeerLeave) {
  selfId = crypto.randomUUID()
  
  // Get configured signaling servers
  const nostrRelays = getNostrRelays()
  const torrentTrackers = getTorrentTrackers()
  const ipfsNodes = getIpfsNodes()
  
  // Try all three strategies in parallel for maximum reliability
  let nostrRoom = null, torrentRoom = null, ipfsRoom = null, primarySend = null
  
  // Try Nostr (decentralized, increasingly popular)
  try {
    const trysteroNostr = await import('@trystero-p2p/nostr')
    nostrRoom = trysteroNostr.joinRoom(
      { appId: APP_ID, relayConfig: { urls: nostrRelays } },
      topic
    )
    const [send, onMessage] = nostrRoom.makeAction('msg')
    primarySend = send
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
  
  // Try Torrent (decentralized, battle-tested)
  try {
    const trysteroTorrent = await import('@trystero-p2p/torrent')
    torrentRoom = trysteroTorrent.joinRoom(
      { appId: APP_ID, relayConfig: { urls: torrentTrackers } },
      topic
    )
    
    if (!primarySend) {
      const [send, onMessage] = torrentRoom.makeAction('msg')
      primarySend = send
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
    } else {
      // Also listen on torrent for extra peer discovery
      const [, onMessage] = torrentRoom.makeAction('msg')
      onMessage(onPeerMessage)
      torrentRoom.onPeerJoin(peerId => {
        if (!connectedPeers.has(peerId)) {
          connectedPeers.set(peerId, { id: peerId, joinedAt: Date.now(), via: 'torrent' })
          if (onPeerJoinCb) onPeerJoinCb(peerId)
        }
      })
    }
  } catch (e) {
    console.warn('Torrent signaling unavailable:', e.message)
  }
  
  // Try IPFS (decentralized, well-established)
  try {
    const trysteroIpfs = await import('@trystero-p2p/ipfs')
    ipfsRoom = trysteroIpfs.joinRoom(
      { appId: APP_ID, relayConfig: { urls: ipfsNodes } },
      topic
    )
    
    if (!primarySend) {
      const [send, onMessage] = ipfsRoom.makeAction('msg')
      primarySend = send
      onMessage(onPeerMessage)
      
      ipfsRoom.onPeerJoin(peerId => {
        if (!connectedPeers.has(peerId)) {
          connectedPeers.set(peerId, { id: peerId, joinedAt: Date.now(), via: 'ipfs' })
          if (onPeerJoinCb) onPeerJoinCb(peerId)
        }
      })
      ipfsRoom.onPeerLeave(peerId => {
        connectedPeers.delete(peerId)
        if (onPeerLeaveCb) onPeerLeaveCb(peerId)
      })
    } else {
      // Also listen on IPFS for extra peer discovery
      const [, onMessage] = ipfsRoom.makeAction('msg')
      onMessage(onPeerMessage)
      ipfsRoom.onPeerJoin(peerId => {
        if (!connectedPeers.has(peerId)) {
          connectedPeers.set(peerId, { id: peerId, joinedAt: Date.now(), via: 'ipfs' })
          if (onPeerJoinCb) onPeerJoinCb(peerId)
        }
      })
    }
  } catch (e) {
    console.warn('IPFS signaling unavailable:', e.message)
  }
  
  if (!primarySend) {
    throw new Error('No signaling available - check network settings')
  }
  
  sendFn = primarySend
  trysteroRoom = nostrRoom || torrentRoom || ipfsRoom
  currentRoom = code
  
  return trysteroRoom
}

export async function leaveRoom() {
  if (trysteroRoom) {
    trysteroRoom.leave()
    trysteroRoom = null
  }
  sendFn = null
  onPeerJoinCb = null
  onPeerLeaveCb = null
  connectedPeers.clear()
  currentRoom = null
  disconnectRelay()
}

export function broadcast(data) {
  if (!sendFn || !trysteroRoom) return
  sendFn(data)
}

export function sendToPeer(peerId, data) {
  if (!sendFn || !trysteroRoom) return
  sendFn(data, peerId)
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
