export let currentRoom = null
export let connectedPeers = new Map()
export let relayWs = null
export let selfId = null

const APP_ID = 'fchat-v0.1'
const TRACKERS = [
  'wss://tracker.btorrent.xyz',
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.webtorrent.dev'
]
let trysteroRoom = null
let sendFn = null
let onPeerJoinCb = null
let onPeerLeaveCb = null

export async function joinRoom(code, topic, onPeerMessage, onPeerJoin, onPeerLeave) {
  const trystero = await import('trystero/torrent')
  selfId = trystero.selfId || crypto.randomUUID()
  const config = { appId: APP_ID, relayUrls: TRACKERS }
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

export async function connectRelay(url, roomCode, onMessage) {
  return new Promise((resolve, reject) => {
    try {
      const ws = new WebSocket(url)
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'subscribe', roomId: roomCode }))
        relayWs = ws
        resolve(ws)
      }
      ws.onmessage = (e) => {
        try { onMessage(JSON.parse(e.data)) } catch {}
      }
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
