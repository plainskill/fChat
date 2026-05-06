export let currentRoom = null
export let connectedPeers = new Map()
export let relayWs = null
export let selfId = null

const APP_ID = 'fchat-v0.1'
const TRACKERS = [
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.btorrent.xyz',
  'wss://tracker.webtorrent.dev',
  'wss://tracker.fastcast.nz'
]
let trysteroRoom = null
let sendFn = null
let onPeerJoinCb = null
let onPeerLeaveCb = null

export async function joinRoom(code, topic, onPeerMessage, onPeerJoin, onPeerLeave) {
  const trystero = await import('trystero/torrent')
  selfId = trystero.selfId || crypto.randomUUID()
  const config = { appId: APP_ID, relayUrls: TRACKERS }
  
  try {
    trysteroRoom = trystero.joinRoom(config, topic)
    
    const [send, onMessage] = trysteroRoom.makeAction('msg')
    sendFn = send
    onMessage(onPeerMessage)

    onPeerJoinCb = onPeerJoin
    onPeerLeaveCb = onPeerLeave

    trysteroRoom.onPeerJoin(peerId => {
      connectedPeers.set(peerId, { id: peerId, joinedAt: Date.now() })
      if (onPeerJoinCb) onPeerJoinCb(peerId)
    })
    trysteroRoom.onPeerLeave(peerId => {
      connectedPeers.delete(peerId)
      if (onPeerLeaveCb) onPeerLeaveCb(peerId)
    })
  } catch (e) {
    console.warn('P2P connection failed - relay will be used for messaging', e)
  }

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
