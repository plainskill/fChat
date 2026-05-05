import { generateMnemonic, validateMnemonic, wordsFromInput } from './bip39.js'
import { generateKeyPair, importFromMnemonic, importFromJWK, exportKeyJWK, getPubKeyHex, sign as cryptoSign, signatureToBase64 } from './crypto.js'
import { pubKeyShort } from './utils.js'

const IDENTITY_KEY = 'fchat_identity'
const ROOMS_KEY = 'fchat_rooms'
const RELAYS_KEY = 'fchat_relays'

let currentIdentity = null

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

export function updateUsername(username) {
  if (!currentIdentity) return
  currentIdentity.username = username.trim().substring(0, 32)
  localStorage.setItem(IDENTITY_KEY, JSON.stringify(currentIdentity))
}

export function getRooms() {
  try { return JSON.parse(localStorage.getItem(ROOMS_KEY) || '[]') } catch { return [] }
}

export function addRoom(code, name) {
  const rooms = getRooms()
  if (rooms.find(r => r.code === code)) return
  rooms.push({ code, name, joined: Date.now(), lastSeen: Date.now() })
  localStorage.setItem(ROOMS_KEY, JSON.stringify(rooms))
}

export function removeRoom(code) {
  const rooms = getRooms().filter(r => r.code !== code)
  localStorage.setItem(ROOMS_KEY, JSON.stringify(rooms))
}

export function updateRoomLastSeen(code) {
  const rooms = getRooms()
  const room = rooms.find(r => r.code === code)
  if (room) { room.lastSeen = Date.now() }
  localStorage.setItem(ROOMS_KEY, JSON.stringify(rooms))
}

export function getRelays(roomCode) {
  try {
    const all = JSON.parse(localStorage.getItem(RELAYS_KEY) || '{}')
    return all[roomCode] || []
  } catch { return [] }
}

export function setRelays(roomCode, urls) {
  const all = JSON.parse(localStorage.getItem(RELAYS_KEY) || '{}')
  if (urls.length === 0) { delete all[roomCode] }
  else { all[roomCode] = urls }
  localStorage.setItem(RELAYS_KEY, JSON.stringify(all))
}

export function clearAllData() {
  localStorage.removeItem(IDENTITY_KEY)
  localStorage.removeItem(ROOMS_KEY)
  localStorage.removeItem(RELAYS_KEY)
  indexedDB.databases?.().then(dbs => {
    dbs.forEach(db => { if (db.name?.startsWith('fchat_')) indexedDB.deleteDatabase(db.name) })
  })
  currentIdentity = null
}
