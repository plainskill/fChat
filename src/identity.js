import { generateMnemonic, validateMnemonic, wordsFromInput } from './bip39.js'
import { generateKeyPair, importFromMnemonic, importFromJWK, exportKeyJWK, getPubKeyHex, sign as cryptoSign, signatureToBase64 } from './crypto.js'
import { pubKeyShort } from './utils.js'

const IDENTITY_KEY = 'fchat_identity'
const ROOMS_KEY = 'fchat_rooms'
const RELAYS_KEY = 'fchat_relays'
const RELAY_USAGE_KEYS = 'fchat_relay_usage_keys'
const TORRENT_TRACKERS_KEY = 'fchat_torrent_trackers'
const NOSTR_RELAYS_KEY = 'fchat_nostr_relays'
const IPFS_NODES_KEY = 'fchat_ipfs_nodes'

let currentIdentity = null
let roomsLock = Promise.resolve()

export async function createIdentity(username) {
  const mnemonic = await generateMnemonic()
  const keyPair = await importFromMnemonic(mnemonic)
  const privateJwk = await exportKeyJWK(keyPair.privateKey)
  const publicJwk = await exportKeyJWK(keyPair.publicKey)
  const pubkey = getPubKeyHex(publicJwk)

  const identity = {
    username,
    pubkey,
    mnemonic,
    privateJwk,
    publicJwk,
    created: Date.now()
  }

  localStorage.setItem(IDENTITY_KEY, JSON.stringify(identity))
  currentIdentity = identity
  return identity
}

export async function restoreIdentity(words) {
  if (!(await validateMnemonic(words))) throw new Error('Invalid recovery phrase')

  const keyPair = await importFromMnemonic(words)
  const privateJwk = await exportKeyJWK(keyPair.privateKey)
  const publicJwk = await exportKeyJWK(keyPair.publicKey)
  const pubkey = getPubKeyHex(publicJwk)

  const identity = {
    username: 'user_' + pubkey.slice(0, 6),
    pubkey,
    mnemonic: words,
    privateJwk,
    publicJwk,
    created: Date.now()
  }

  localStorage.setItem(IDENTITY_KEY, JSON.stringify(identity))
  currentIdentity = identity
  return identity
}

export async function loadIdentity() {
  const raw = localStorage.getItem(IDENTITY_KEY)
  if (!raw) return null

  try {
    const data = JSON.parse(raw)
    const privateKey = await importFromJWK(data.privateJwk)
    const publicJwk = data.publicJwk || await exportKeyJWK(privateKey.publicKey || privateKey)
    currentIdentity = { ...data, _privateKey: privateKey }
    return currentIdentity
  } catch (e) {
    console.error('Failed to load identity:', e)
    return null
  }
}

export function getIdentity() {
  return currentIdentity
}

export async function getPrivateKey() {
  if (!currentIdentity) return null
  if (currentIdentity._privateKey) return currentIdentity._privateKey
  const pk = await importFromJWK(currentIdentity.privateJwk)
  currentIdentity._privateKey = pk
  return pk
}

export async function sign(data) {
  const pk = await getPrivateKey()
  if (!pk) throw new Error('No private key')
  const key = pk.privateKey || pk
  const sig = await cryptoSign(key, data)
  return signatureToBase64(sig)
}

export async function updateUsername(username) {
  if (!currentIdentity) return
  currentIdentity.username = username.trim().substring(0, 32)
  try {
    localStorage.setItem(IDENTITY_KEY, JSON.stringify(currentIdentity))
  } catch (e) {
    if (e.name === 'QuotaExceededError') {
      console.warn('localStorage quota exceeded')
    }
  }
}

export function getRooms() {
  try { return JSON.parse(localStorage.getItem(ROOMS_KEY) || '[]') } catch { return [] }
}

export async function addRoom(code, name, status = 'active') {
  await roomsLock
  roomsLock = (async () => {
    try {
      const rooms = getRooms()
      const existing = rooms.find(r => r.code === code)
      if (existing) {
        existing.name = name
        existing.status = status
        existing.lastSeen = Date.now()
      } else {
        rooms.push({ code, name, status, joined: Date.now(), lastSeen: Date.now() })
      }
      localStorage.setItem(ROOMS_KEY, JSON.stringify(rooms))
    } catch (e) {
      if (e.name === 'QuotaExceededError') {
        console.warn('localStorage quota exceeded - room not saved')
      }
    }
  })()
  await roomsLock
}

export async function removeRoom(code) {
  await roomsLock
  roomsLock = (async () => {
    try {
      const rooms = getRooms().filter(r => r.code !== code)
      localStorage.setItem(ROOMS_KEY, JSON.stringify(rooms))
    } catch (e) {
      if (e.name === 'QuotaExceededError') {
        console.warn('localStorage quota exceeded')
      }
    }
  })()
  await roomsLock
  // Clean up IndexedDB
  try {
    await (await import('./storage.js')).deleteRoomData(code)
  } catch (e) {
    console.error('Failed to delete IndexedDB for room:', code, e)
  }
}

export async function updateRoomLastSeen(code) {
  await roomsLock
  roomsLock = (async () => {
    try {
      const rooms = getRooms()
      const room = rooms.find(r => r.code === code)
      if (room) {
        room.lastSeen = Date.now()
        localStorage.setItem(ROOMS_KEY, JSON.stringify(rooms))
      }
    } catch (e) {
      if (e.name === 'QuotaExceededError') {
        console.warn('localStorage quota exceeded')
      }
    }
  })()
  await roomsLock
}

let relaysLock = Promise.resolve()

export function getRelays(roomCode) {
  try {
    const all = JSON.parse(localStorage.getItem(RELAYS_KEY) || '{}')
    return all[roomCode] || []
  } catch { return [] }
}

export async function setRelays(roomCode, urls) {
  await relaysLock
  relaysLock = (async () => {
    try {
      const all = JSON.parse(localStorage.getItem(RELAYS_KEY) || '{}')
      if (urls.length === 0) { delete all[roomCode] }
      else { all[roomCode] = urls }
      localStorage.setItem(RELAYS_KEY, JSON.stringify(all))
    } catch (e) {
      if (e.name === 'QuotaExceededError') {
        console.warn('localStorage quota exceeded')
      }
    }
  })()
  await relaysLock
}

export function getRelayUsageKey(url) {
  try {
    const all = JSON.parse(localStorage.getItem(RELAY_USAGE_KEYS) || '{}')
    return all[url] || ''
  } catch { return '' }
}

let relayUsageLock = Promise.resolve()

export async function setRelayUsageKey(url, key) {
  await relayUsageLock
  relayUsageLock = (async () => {
    try {
      const all = JSON.parse(localStorage.getItem(RELAY_USAGE_KEYS) || '{}')
      if (key) { all[url] = key } else { delete all[url] }
      localStorage.setItem(RELAY_USAGE_KEYS, JSON.stringify(all))
    } catch (e) {
      if (e.name === 'QuotaExceededError') {
        console.warn('localStorage quota exceeded')
      }
    }
  })()
  await relayUsageLock
}

export function clearAllData() {
  localStorage.removeItem(IDENTITY_KEY)
  localStorage.removeItem(ROOMS_KEY)
  localStorage.removeItem(RELAYS_KEY)
  localStorage.removeItem(RELAY_USAGE_KEYS)
  const keysToRemove = []
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (key && key.startsWith('fchat_voted_')) keysToRemove.push(key)
  }
  keysToRemove.forEach(k => localStorage.removeItem(k))
  indexedDB.databases?.().then(dbs => {
    dbs.forEach(db => { if (db.name?.startsWith('fchat_')) indexedDB.deleteDatabase(db.name) })
  })
  currentIdentity = null
}

export async function syncRoomsFromIndexedDB() {
  const rooms = getRooms()
  const storage = await import('./storage.js')
  const updated = []
  
  for (const room of rooms) {
    try {
      const config = await storage.getConfig(room.code)
      if (config && config.name && room.name !== config.name) {
        room.name = config.name
        updated.push(room.code)
      }
    } catch (e) {
      console.warn('Failed to sync config for room:', room.code, e)
    }
  }
  
  if (updated.length > 0) {
    try {
      localStorage.setItem(ROOMS_KEY, JSON.stringify(rooms))
    } catch (e) {
      if (e.name === 'QuotaExceededError') {
        console.warn('localStorage quota exceeded')
      }
    }
  }
  
  return rooms
}

// Default signaling servers
const DEFAULT_TORRENT_TRACKERS = [
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.btorrent.xyz',
  'wss://tracker.webtorrent.dev',
  'wss://tracker.fastcast.nz',
  'wss://tracker.sloppyta.co',
  'wss://tracker.novage.com.ua'
]

const DEFAULT_NOSTR_RELAYS = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.nostr.band'
]

const DEFAULT_IPFS_NODES = [
  'wss://node1.dnode.org',
  'wss://node2.dnode.org',
  'wss://node3.dnode.org'
]

export function getTorrentTrackers() {
  try {
    const stored = JSON.parse(localStorage.getItem(TORRENT_TRACKERS_KEY))
    return stored && stored.length > 0 ? stored : DEFAULT_TORRENT_TRACKERS
  } catch {
    return DEFAULT_TORRENT_TRACKERS
  }
}

export async function setTorrentTrackers(trackers) {
  try {
    localStorage.setItem(TORRENT_TRACKERS_KEY, JSON.stringify(trackers))
  } catch (e) {
    if (e.name === 'QuotaExceededError') {
      console.warn('localStorage quota exceeded')
    }
  }
}

export function getNostrRelays() {
  try {
    const stored = JSON.parse(localStorage.getItem(NOSTR_RELAYS_KEY))
    return stored && stored.length > 0 ? stored : DEFAULT_NOSTR_RELAYS
  } catch {
    return DEFAULT_NOSTR_RELAYS
  }
}

export async function setNostrRelays(relays) {
  try {
    localStorage.setItem(NOSTR_RELAYS_KEY, JSON.stringify(relays))
  } catch (e) {
    if (e.name === 'QuotaExceededError') {
      console.warn('localStorage quota exceeded')
    }
  }
}

export function getIpfsNodes() {
  try {
    const stored = JSON.parse(localStorage.getItem(IPFS_NODES_KEY))
    return stored && stored.length > 0 ? stored : DEFAULT_IPFS_NODES
  } catch {
    return DEFAULT_IPFS_NODES
  }
}

export async function setIpfsNodes(nodes) {
  try {
    localStorage.setItem(IPFS_NODES_KEY, JSON.stringify(nodes))
  } catch (e) {
    if (e.name === 'QuotaExceededError') {
      console.warn('localStorage quota exceeded')
    }
  }
}
