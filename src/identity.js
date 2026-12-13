// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 plainskill
import { generateMnemonic, validateMnemonic, wordsFromInput } from './bip39.js'
import { generateKeyPair, importFromMnemonic, importFromJWK, exportKeyJWK, getPubKeyHex, sign as cryptoSign, signatureToBase64 } from './crypto.js'
import { pubKeyShort } from './utils.js'
import { encryptForStorage, decryptFromStorage, deriveStorageKey, isSecretcodeEnabled, setSecretcodeEnabled, clearSecretcodeState, getSecretcodeSalt, setSecretcodeSalt, setStorageKey, getIdentityEncryptionKey } from './storage.js'
import { migrateE2EEData } from './e2ee.js'

const IDENTITY_KEY = 'fchat_identity'
const ROOMS_KEY = 'fchat_rooms'
const RELAYS_KEY = 'fchat_relays'
const RELAY_USAGE_KEYS = 'fchat_relay_usage_keys'
const TORRENT_TRACKERS_KEY = 'fchat_torrent_trackers'
const NOSTR_RELAYS_KEY = 'fchat_nostr_relays'
const NOSTR_OVERRIDE_KEY = 'fchat_nostr_override'
const TORRENT_OVERRIDE_KEY = 'fchat_torrent_override'
const ACCENT_COLOR_KEY = 'fchat_accent'
const CUSTOM_ACCENTS_KEY = 'fchat_custom_accents'
const STUN_SERVERS_KEY = 'fchat_stun_servers'
const STUN_OVERRIDE_KEY = 'fchat_stun_override'
const TURN_SERVERS_KEY = 'fchat_turn_servers'
const TURN_OVERRIDE_KEY = 'fchat_turn_override'
const BUBBLE_MODE_KEY = 'fchat_bubble_mode'
const PING_ENABLED_KEY = 'fchat_ping_enabled'
const IMGBB_KEY = 'fchat_imgbb_key'
const SLINK_KEY = 'fchat_slink_key'
const SLINK_URL_KEY = 'fchat_slink_url'
const SLINK_DEFAULT_URL = 'https://img.plainskill.net'

const DEFAULT_ACCENT = '#9d8ec7'

let currentIdentity = null
let roomsLock = Promise.resolve()

export async function createIdentity(username, secretcode = null) {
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

  // Derive storage encryption key
  let stored
  if (secretcode) {
    setSecretcodeEnabled(true)
    const salt = getSecretcodeSalt() || crypto.getRandomValues(new Uint8Array(16))
    if (!getSecretcodeSalt()) setSecretcodeSalt(salt)
    const key = await deriveStorageKey(secretcode, null)
    await setStorageKey(key)
    const encData = await encryptForStorage(JSON.stringify({ privateJwk, mnemonic }), 'identity')
    stored = {
      username,
      pubkey,
      publicJwk,
      created: identity.created,
      _enc: Array.from(encData.ct),
      _encIv: Array.from(encData.iv)
    }
  } else {
    // Non-secretcode: use legacy random key from IndexedDB
    // (deriving from mnemonic creates a chicken-and-egg problem on load
    // since the mnemonic itself is encrypted with the storage key)
    setSecretcodeEnabled(false)
    clearSecretcodeState()
    const encData = await encryptForStorage(JSON.stringify({ privateJwk, mnemonic }), 'identity')
    stored = {
      username,
      pubkey,
      publicJwk,
      created: identity.created,
      _enc: Array.from(encData.ct),
      _encIv: Array.from(encData.iv)
    }
  }

  localStorage.setItem(IDENTITY_KEY, JSON.stringify(stored))
  currentIdentity = identity
  return identity
}

export async function restoreIdentity(words, secretcode = null) {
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

  let stored
  if (secretcode) {
    setSecretcodeEnabled(true)
    const salt = getSecretcodeSalt() || crypto.getRandomValues(new Uint8Array(16))
    if (!getSecretcodeSalt()) setSecretcodeSalt(salt)
    const key = await deriveStorageKey(secretcode, null)
    await setStorageKey(key)
    const encData = await encryptForStorage(JSON.stringify({ privateJwk, mnemonic: words }), 'identity')
    stored = {
      username: identity.username,
      pubkey,
      publicJwk,
      created: identity.created,
      _enc: Array.from(encData.ct),
      _encIv: Array.from(encData.iv)
    }
  } else {
    // Non-secretcode: use legacy random key from IndexedDB
    setSecretcodeEnabled(false)
    clearSecretcodeState()
    const encData = await encryptForStorage(JSON.stringify({ privateJwk, mnemonic: words }), 'identity')
    stored = {
      username: identity.username,
      pubkey,
      publicJwk,
      created: identity.created,
      _enc: Array.from(encData.ct),
      _encIv: Array.from(encData.iv)
    }
  }

  localStorage.setItem(IDENTITY_KEY, JSON.stringify(stored))
  currentIdentity = identity
  return identity
}

export async function loadIdentity(secretcode = null) {
  const raw = localStorage.getItem(IDENTITY_KEY)
  if (!raw) return null

  try {
    const data = JSON.parse(raw)
    const needsSecretcode = isSecretcodeEnabled()

    if (needsSecretcode && !secretcode) {
      return { _needsSecretcode: true, pubkey: data.pubkey, username: data.username }
    }

    // Derive the storage key
    let key = null
    if (needsSecretcode) {
      key = await deriveStorageKey(secretcode, null)
      await setStorageKey(key)
    }
    // Non-secretcode: don't set _storageKey, let getIdentityEncryptionKey()
    // fall back to the legacy random key in IndexedDB

    let privateJwk = data.privateJwk
    let mnemonic = data.mnemonic

    if (data._enc && data._encIv && !privateJwk) {
      try {
        const ct = new Uint8Array(data._enc)
        const iv = new Uint8Array(data._encIv)
        const decrypted = await decryptFromStorage(ct, iv, 'identity')
        const parsed = JSON.parse(decrypted)
        privateJwk = parsed.privateJwk
        mnemonic = parsed.mnemonic
      } catch (e) {
        console.warn('Failed to decrypt identity:', e)
        if (needsSecretcode) {
          return { _needsSecretcode: true, _invalidSecretcode: true, pubkey: data.pubkey, username: data.username }
        }
        return null
      }
    }

    if (!privateJwk) return null
    const privateKey = await importFromJWK(privateJwk)
    const publicJwk = data.publicJwk || await exportKeyJWK(privateKey.publicKey || privateKey)
    currentIdentity = { ...data, privateJwk, mnemonic, _privateKey: privateKey }
    delete currentIdentity._enc
    delete currentIdentity._encIv
    delete currentIdentity._needsSecretcode
    delete currentIdentity._invalidSecretcode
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
    const raw = localStorage.getItem(IDENTITY_KEY)
    const data = raw ? JSON.parse(raw) : {}
    data.username = currentIdentity.username
    localStorage.setItem(IDENTITY_KEY, JSON.stringify(data))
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

export async function clearAllData() {
  // Capture room codes BEFORE wiping localStorage (needed for the
  // fallback DB-name list below).
  const knownDbNames = new Set(['fchat_identity_store', 'fchat_e2ee_store', 'fchat_kem_store'])
  try {
    for (const r of getRooms()) {
      if (r.code) knownDbNames.add('fchat_' + String(r.code).toLowerCase())
    }
  } catch {}
  const fchatKeys = []
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (key && key.startsWith('fchat_')) {
      fchatKeys.push(key)
      const voted = key.match(/^fchat_voted_([A-Za-z0-9]+)$/)
      if (voted) knownDbNames.add('fchat_' + voted[1].toLowerCase())
    }
  }
  fchatKeys.forEach(k => { try { localStorage.removeItem(k) } catch {} })
  try { sessionStorage.clear() } catch {}
  // Close our own open connections first, or every delete below blocks.
  try {
    const [{ closeAllStorageConnections, deleteDatabaseRetry }, { closeAllE2EEConnections }] = await Promise.all([
      import('./storage.js'),
      import('./e2ee.js')
    ])
    closeAllStorageConnections()
    closeAllE2EEConnections()
    try {
      const dbs = await (indexedDB.databases?.() || Promise.resolve([]))
      for (const db of dbs) if (db.name?.startsWith('fchat_')) knownDbNames.add(db.name)
    } catch {}
    // Fallback list covers browsers without indexedDB.databases(), where
    // the old code silently left every database behind.
    await Promise.all([...knownDbNames].map(name => deleteDatabaseRetry(name)))
  } catch {}
  try {
    if (caches) {
      const names = await caches.keys()
      await Promise.all(names.map(n => caches.delete(n)))
    }
  } catch {}
  currentIdentity = null
}

export function getAccentColor() {
  return localStorage.getItem(ACCENT_COLOR_KEY) || DEFAULT_ACCENT
}

export function setAccentColor(color) {
  localStorage.setItem(ACCENT_COLOR_KEY, color)
}

export function getCustomAccents() {
  try { return JSON.parse(localStorage.getItem(CUSTOM_ACCENTS_KEY)) || [] } catch { return [] }
}

export function addCustomAccent(color) {
  const list = getCustomAccents()
  if (!list.includes(color)) {
    list.push(color)
    localStorage.setItem(CUSTOM_ACCENTS_KEY, JSON.stringify(list))
  }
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

export function getNostrOverride() {
  const stored = localStorage.getItem(NOSTR_OVERRIDE_KEY)
  return stored === null ? true : stored === 'true'
}

export function setNostrOverride(enabled) {
  localStorage.setItem(NOSTR_OVERRIDE_KEY, enabled ? 'true' : 'false')
}

// Curated Nostr relays — all verified to accept Trystero's ephemeral signaling
// events (kind 20000-29999). Sized well above Trystero's default redundancy (5)
// so rate-limiting on a few relays under sustained load can't starve the pool.
// Deliberately excludes high-traffic social relays (damus, nos.lol, nostr.band,
// wellorder) that rate-limit or block Trystero traffic.
const DEFAULT_NOSTR_RELAYS = [
  'wss://purplerelay.com',
  'wss://nostr.data.haus',
  'wss://relay.artio.inf.unibe.ch',
  'wss://nostr.islandarea.net',
  'wss://relay.froth.zone',
  'wss://nostr.vulpem.com',
  'wss://relay.agorist.space'
]
// (Removed 2026-12: relay.nostrdice.com, strfry.openhoofd.nl, talon.quest,
// koru.bitcointxoko.org, chorus.pjv.me — all dead/unreachable, flooding
// consoles with WebSocket errors and slowing peer discovery.)

export function getTorrentOverride() {
  const stored = localStorage.getItem(TORRENT_OVERRIDE_KEY)
  return stored === null ? true : stored === 'true'
}

export function setTorrentOverride(enabled) {
  localStorage.setItem(TORRENT_OVERRIDE_KEY, enabled ? 'true' : 'false')
}

const DEFAULT_TORRENT_TRACKERS = [
  'wss://tracker.webtorrent.dev',
  'wss://tracker.files.fm',
  'wss://tracker.openwebtorrent.com'
]

export function getTorrentTrackers() {
  try {
    const stored = JSON.parse(localStorage.getItem(TORRENT_TRACKERS_KEY))
    return stored || DEFAULT_TORRENT_TRACKERS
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
    return stored || DEFAULT_NOSTR_RELAYS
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

export function getStunServers() {
  try {
    const stored = JSON.parse(localStorage.getItem(STUN_SERVERS_KEY))
    return stored || []
  } catch {
    return []
  }
}

export async function setStunServers(servers) {
  try {
    localStorage.setItem(STUN_SERVERS_KEY, JSON.stringify(servers))
  } catch (e) {
    if (e.name === 'QuotaExceededError') {
      console.warn('localStorage quota exceeded')
    }
  }
}

export function getStunOverride() {
  return localStorage.getItem(STUN_OVERRIDE_KEY) === 'true'
}

export function setStunOverride(enabled) {
  localStorage.setItem(STUN_OVERRIDE_KEY, enabled ? 'true' : 'false')
}

export function getTurnServers() {
  try {
    const stored = JSON.parse(localStorage.getItem(TURN_SERVERS_KEY))
    return stored || []
  } catch {
    return []
  }
}

export async function setTurnServers(servers) {
  try {
    localStorage.setItem(TURN_SERVERS_KEY, JSON.stringify(servers))
  } catch (e) {
    if (e.name === 'QuotaExceededError') {
      console.warn('localStorage quota exceeded')
    }
  }
}

export function getTurnOverride() {
  return localStorage.getItem(TURN_OVERRIDE_KEY) === 'true'
}

export function setTurnOverride(enabled) {
  localStorage.setItem(TURN_OVERRIDE_KEY, enabled ? 'true' : 'false')
}

export function getBubbleMode() {
  try { return localStorage.getItem(BUBBLE_MODE_KEY) === 'true' } catch { return false }
}

export function setBubbleMode(v) {
  try { localStorage.setItem(BUBBLE_MODE_KEY, v ? 'true' : 'false') } catch {}
}

export function getImgbbKey() {
  try { return localStorage.getItem(IMGBB_KEY) || '' } catch { return '' }
}

export function setImgbbKey(key) {
  try {
    if (key) localStorage.setItem(IMGBB_KEY, key)
    else localStorage.removeItem(IMGBB_KEY)
  } catch {  }
}

export function getSlinkKey() {
  try { return localStorage.getItem(SLINK_KEY) || '' } catch { return '' }
}

export function setSlinkKey(key) {
  try {
    if (key) localStorage.setItem(SLINK_KEY, key)
    else localStorage.removeItem(SLINK_KEY)
  } catch {  }
}

export function getSlinkUrl() {
  try { return localStorage.getItem(SLINK_URL_KEY) || SLINK_DEFAULT_URL } catch { return SLINK_DEFAULT_URL }
}

export function setSlinkUrl(url) {
  try {
    const trimmed = (url || '').trim().replace(/\/+$/, '')
    if (trimmed && trimmed !== SLINK_DEFAULT_URL) localStorage.setItem(SLINK_URL_KEY, trimmed)
    else localStorage.removeItem(SLINK_URL_KEY)
  } catch {  }
}

export function getPingEnabled() {
  try { return localStorage.getItem(PING_ENABLED_KEY) !== 'false' } catch { return true }
}

export function setPingEnabled(v) {
  try { localStorage.setItem(PING_ENABLED_KEY, v ? 'true' : 'false') } catch {}
}

// --- Secretcode management ---

export const MIN_SECRETCODE_LENGTH = 12

export async function enableSecretcode(secretcode) {
  if (!currentIdentity) throw new Error('No identity')
  if (!secretcode || secretcode.length < MIN_SECRETCODE_LENGTH) throw new Error('Secret phrase must be at least ' + MIN_SECRETCODE_LENGTH + ' characters')
  // Save old key for migration / rollback
  const oldKey = await getIdentityEncryptionKey()
  const wasEnabled = isSecretcodeEnabled()
  setSecretcodeEnabled(true)
  const salt = getSecretcodeSalt() || crypto.getRandomValues(new Uint8Array(16))
  if (!getSecretcodeSalt()) setSecretcodeSalt(salt)
  const newKey = await deriveStorageKey(secretcode, null)
  await setStorageKey(newKey)
  try {
    // Re-encrypt identity with the new key
    const encData = await encryptForStorage(JSON.stringify({ privateJwk: currentIdentity.privateJwk, mnemonic: currentIdentity.mnemonic }), 'identity')
    const raw = localStorage.getItem(IDENTITY_KEY)
    const data = raw ? JSON.parse(raw) : {}
    data._enc = Array.from(encData.ct)
    data._encIv = Array.from(encData.iv)
    localStorage.setItem(IDENTITY_KEY, JSON.stringify(data))
    // Migrate E2EE data (room keys, KEM keypairs) to new key
    await migrateE2EEData(oldKey, newKey)
  } catch (e) {
    // Roll back: never leave a wrong/partial key installed, or new data
    // gets encrypted under a key nobody can reproduce.
    await setStorageKey(oldKey)
    if (!wasEnabled) setSecretcodeEnabled(false)
    throw e
  }
}

export async function disableSecretcode(secretcode) {
  if (!currentIdentity) throw new Error('No identity')
  const prevKey = await getIdentityEncryptionKey()
  // Verify the secretcode is correct by trying to decrypt
  const oldKey = await deriveStorageKey(secretcode, null)
  await setStorageKey(oldKey)
  // Try to decrypt to verify
  const raw = localStorage.getItem(IDENTITY_KEY)
  const data = raw ? JSON.parse(raw) : {}
  if (data._enc && data._encIv) {
    try {
      const ct = new Uint8Array(data._enc)
      const iv = new Uint8Array(data._encIv)
      await decryptFromStorage(ct, iv, 'identity')
    } catch {
      // Restore the previously-active key: leaving the unverified
      // candidate installed would encrypt new data under a wrong key.
      await setStorageKey(prevKey)
      throw new Error('Incorrect secret phrase')
    }
  }
  try {
    // Switch to legacy random key from IndexedDB
    setSecretcodeEnabled(false)
    clearSecretcodeState()
    await setStorageKey(null)
    const newKey = await getIdentityEncryptionKey()
    await setStorageKey(newKey)
    // Re-encrypt identity with the legacy key
    const encData = await encryptForStorage(JSON.stringify({ privateJwk: currentIdentity.privateJwk, mnemonic: currentIdentity.mnemonic }), 'identity')
    data._enc = Array.from(encData.ct)
    data._encIv = Array.from(encData.iv)
    localStorage.setItem(IDENTITY_KEY, JSON.stringify(data))
    // Migrate E2EE data to legacy key
    await migrateE2EEData(oldKey, newKey)
  } catch (e) {
    await setStorageKey(prevKey)
    setSecretcodeEnabled(true)
    throw e
  }
}

export async function changeSecretcode(oldSecretcode, newSecretcode) {
  if (!currentIdentity) throw new Error('No identity')
  if (!newSecretcode || newSecretcode.length < MIN_SECRETCODE_LENGTH) throw new Error('New secret phrase must be at least ' + MIN_SECRETCODE_LENGTH + ' characters')
  const prevKey = await getIdentityEncryptionKey()
  // Verify old secretcode
  const oldKey = await deriveStorageKey(oldSecretcode, null)
  await setStorageKey(oldKey)
  const raw = localStorage.getItem(IDENTITY_KEY)
  const data = raw ? JSON.parse(raw) : {}
  if (data._enc && data._encIv) {
    try {
      const ct = new Uint8Array(data._enc)
      const iv = new Uint8Array(data._encIv)
      await decryptFromStorage(ct, iv, 'identity')
    } catch {
      await setStorageKey(prevKey)
      throw new Error('Incorrect current secret phrase')
    }
  }
  try {
    // Set new secretcode
    setSecretcodeEnabled(true)
    const salt = crypto.getRandomValues(new Uint8Array(16))
    setSecretcodeSalt(salt)
    const newKey = await deriveStorageKey(newSecretcode, null)
    await setStorageKey(newKey)
    // Re-encrypt identity
    const encData = await encryptForStorage(JSON.stringify({ privateJwk: currentIdentity.privateJwk, mnemonic: currentIdentity.mnemonic }), 'identity')
    data._enc = Array.from(encData.ct)
    data._encIv = Array.from(encData.iv)
    localStorage.setItem(IDENTITY_KEY, JSON.stringify(data))
    // Migrate E2EE data to new key
    await migrateE2EEData(oldKey, newKey)
  } catch (e) {
    await setStorageKey(prevKey)
    throw e
  }
}
