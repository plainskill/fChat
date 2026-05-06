export let currentRoom = null
export let connectedPeers = new Map()
export let relayWs = null
export let selfId = null

const APP_ID = 'fchat-v0.1'

// Multiple signaling strategies for reliability
const SIGNALING_CONFIG = {
  // WebTorrent trackers (decentralized, but unreliable)
  torrent: [
    'wss://tracker.openwebtorrent.com',
    'wss://tracker.btorrent.xyz',
    'wss://tracker.webtorrent.dev',
    'wss://tracker.fastcast.nz',
    'wss://tracker.sloppyta.co',
    'wss://tracker.novage.com.ua'
  ],
  // MQTT brokers (more reliable, centralized)
  mqtt: [
    'wss://mqtt.citadel.tech:8883/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://test.mosquitto.org:8884/mqtt'
  ]
}
let trysteroRoom = null
let sendFn = null
let onPeerJoinCb = null
let onPeerLeaveCb = null

export async function joinRoom(code, topic, onPeerMessage, onPeerJoin, onPeerLeave) {
  selfId = crypto.randomUUID()
  
  // Try to join with both torrent and MQTT for redundancy
  let torrentRoom = null, mqttRoom = null, primarySend = null
  
  // Start with MQTT (more reliable)
  try {
    const trysteroMqtt = await import('trystero/mqtt')
    mqttRoom = trysteroMqtt.joinRoom(
      { appId: APP_ID, relayUrls: SIGNALING_CONFIG.mqtt },
      topic
    )
    const [send, onMessage] = mqttRoom.makeAction('msg')
    primarySend = send
    onMessage(onPeerMessage)
    
    mqttRoom.onPeerJoin(peerId => {
      if (!connectedPeers.has(peerId)) {
        connectedPeers.set(peerId, { id: peerId, joinedAt: Date.now(), via: 'mqtt' })
        if (onPeerJoinCb) onPeerJoinCb(peerId)
      }
    })
    mqttRoom.onPeerLeave(peerId => {
      connectedPeers.delete(peerId)
      if (onPeerLeaveCb) onPeerLeaveCb(peerId)
    })
  } catch (e) {
    console.warn('MQTT signaling unavailable:', e.message)
  }
  
  // Also try torrent (decentralized)
  try {
    const trysteroTorrent = await import('trystero/torrent')
    torrentRoom = trysteroTorrent.joinRoom(
      { appId: APP_ID, relayUrls: SIGNALING_CONFIG.torrent },
      topic
    )
    
    // If no MQTT, use torrent for messaging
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
      // Both available - listen on torrent too for extra peer discovery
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
  
  if (!primarySend) {
    throw new Error('No signaling available')
  }
  
  sendFn = primarySend
  trysteroRoom = mqttRoom || torrentRoom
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
