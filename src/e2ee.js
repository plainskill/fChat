// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 plainskill
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js'
import { extract, expand } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { getIdentityEncryptionKey, encryptForStorage, decryptFromStorage, setStorageKey } from './storage.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const E2EE_DB = 'fchat_e2ee_store'
const E2EE_STORE = 'room_keys'
const E2EE_DB_VERSION = 1

const KEM_KEYPAIRS_DB = 'fchat_kem_store'
const KEM_KEYPAIRS_STORE = 'kem_keypairs'
const KEM_DB_VERSION = 1

let sessionKEMKeyPairs = new Map()

const e2eeConnections = new Set()
function trackE2EEConnection(db) {
  e2eeConnections.add(db)
  db.onversionchange = () => {
    try { db.close() } catch {}
    e2eeConnections.delete(db)
  }
  return db
}
export function closeAllE2EEConnections() {
  for (const db of [...e2eeConnections]) {
    try { db.close() } catch {}
    e2eeConnections.delete(db)
  }
}

function openE2EEDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(E2EE_DB, E2EE_DB_VERSION)
    req.onupgradeneeded = (e) => {
      const db = e.target.result
      if (!db.objectStoreNames.contains(E2EE_STORE)) {
        db.createObjectStore(E2EE_STORE, { keyPath: 'roomCode' })
      }
    }
    req.onsuccess = () => resolve(trackE2EEConnection(req.result))
    req.onerror = () => reject(req.error)
  })
}

function openKEMDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(KEM_KEYPAIRS_DB, KEM_DB_VERSION)
    req.onupgradeneeded = (e) => {
      const db = e.target.result
      if (!db.objectStoreNames.contains(KEM_KEYPAIRS_STORE)) {
        db.createObjectStore(KEM_KEYPAIRS_STORE, { keyPath: 'roomCode' })
      }
    }
    req.onsuccess = () => resolve(trackE2EEConnection(req.result))
    req.onerror = () => reject(req.error)
  })
}

export async function generateKEMKeyPair(roomCode) {
  const keys = ml_kem768_x25519.keygen()
  const keyPair = {
    roomCode,
    publicKey: keys.publicKey,
    secretKey: keys.secretKey,
    created: Date.now()
  }
  sessionKEMKeyPairs.set(roomCode, keyPair)
  const db = await openKEMDB()
  const enc = await encryptForStorage(JSON.stringify({
    secretKey: Array.from(keys.secretKey)
  }), 'kem_key')
  return new Promise((resolve, reject) => {
    const tx = db.transaction(KEM_KEYPAIRS_STORE, 'readwrite')
    const store = tx.objectStore(KEM_KEYPAIRS_STORE)
    const storable = {
      roomCode,
      publicKey: Array.from(keys.publicKey),
      _enc: Array.from(enc.ct),
      _encIv: Array.from(enc.iv),
      created: keyPair.created
    }
    store.put(storable)
    tx.oncomplete = () => resolve(keyPair)
    tx.onerror = () => reject(tx.error)
  })
}

export async function getKEMKeyPair(roomCode) {
  if (sessionKEMKeyPairs.has(roomCode)) {
    return sessionKEMKeyPairs.get(roomCode)
  }
  const db = await openKEMDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(KEM_KEYPAIRS_STORE, 'readonly')
    const store = tx.objectStore(KEM_KEYPAIRS_STORE)
    const req = store.get(roomCode)
    req.onsuccess = async () => {
      const result = req.result
      if (result) {
        let secretKey
        if (result._enc && result._encIv) {
          try {
            const ct = new Uint8Array(result._enc)
            const iv = new Uint8Array(result._encIv)
            const decrypted = await decryptFromStorage(ct, iv, 'kem_key')
            const parsed = JSON.parse(decrypted)
            secretKey = new Uint8Array(parsed.secretKey)
          } catch {
            resolve(null)
            return
          }
        } else if (result.secretKey) {
          console.warn('Migrating legacy plaintext KEM key to encrypted storage')
          secretKey = new Uint8Array(result.secretKey)
          const enc = await encryptForStorage(JSON.stringify({ secretKey: Array.from(secretKey) }), 'kem_key')
          const tx2 = db.transaction(KEM_KEYPAIRS_STORE, 'readwrite')
          tx2.objectStore(KEM_KEYPAIRS_STORE).put({
            roomCode, publicKey: result.publicKey,
            _enc: Array.from(enc.ct), _encIv: Array.from(enc.iv),
            created: result.created || Date.now()
          })
        } else {
          resolve(null)
          return
        }
        const keyPair = {
          roomCode: result.roomCode,
          publicKey: new Uint8Array(result.publicKey),
          secretKey,
          created: result.created
        }
        sessionKEMKeyPairs.set(roomCode, keyPair)
        resolve(keyPair)
      } else {
        resolve(null)
      }
    }
    req.onerror = () => reject(req.error)
  })
}

export async function getOrInitKEMKeyPair(roomCode) {
  let keyPair = await getKEMKeyPair(roomCode)
  if (!keyPair) {
    keyPair = await generateKEMKeyPair(roomCode)
  }
  return keyPair
}

export function getKEMPublicKeySync(roomCode) {
  return sessionKEMKeyPairs.get(roomCode)?.publicKey || null
}

const peerKEMPublicKeys = new Map()

export function storePeerKEMPublicKey(peerId, kemPubKey) {
  peerKEMPublicKeys.set(peerId, new Uint8Array(kemPubKey))
}

export function getPeerKEMPublicKey(peerId) {
  return peerKEMPublicKeys.get(peerId) || null
}

export function clearPeerKEMData() {
  peerKEMPublicKeys.clear()
}

export function deletePeerKEMPublicKey(peerId) {
  peerKEMPublicKeys.delete(peerId)
}

export function getAllPeerKEMPublicKeys() {
  return new Map(peerKEMPublicKeys)
}

export async function encapsulateRoomKey(roomKeyRaw, recipientKEMPublicKey, roomCode) {
  const enc = ml_kem768_x25519.encapsulate(recipientKEMPublicKey)
  const sharedSecret = enc.sharedSecret
  const ciphertext = enc.cipherText
  const salt = new Uint8Array(32)
  crypto.getRandomValues(salt)
  const prk = extract(sha256, sharedSecret, salt)
  const wrappingKey = expand(sha256, prk, encoder.encode('fchat-room-key-wrap'), 32)
  const iv = new Uint8Array(12)
  crypto.getRandomValues(iv)
  const wrappingCryptoKey = await crypto.subtle.importKey('raw', wrappingKey, 'AES-GCM', false, ['encrypt'])
  const aad = roomCode ? encoder.encode(roomCode) : undefined
  const wrappedKey = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, wrappingCryptoKey, roomKeyRaw)
  return {
    kemCiphertext: ciphertext,
    wrapSalt: salt,
    wrapIv: iv,
    wrappedKey: new Uint8Array(wrappedKey)
  }
}

export async function decapsulateRoomKey(keyBundle, mySecretKey, roomCode) {
  const { kemCiphertext, wrapSalt, wrapIv, wrappedKey } = keyBundle
  const sharedSecret = ml_kem768_x25519.decapsulate(kemCiphertext, mySecretKey)
  const prk = extract(sha256, sharedSecret, wrapSalt)
  const wrappingKey = expand(sha256, prk, encoder.encode('fchat-room-key-wrap'), 32)
  const wrappingCryptoKey = await crypto.subtle.importKey('raw', wrappingKey, 'AES-GCM', false, ['decrypt'])
  const aad = roomCode ? encoder.encode(roomCode) : undefined
  try {
    const roomKeyRaw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: wrapIv, additionalData: aad }, wrappingCryptoKey, wrappedKey)
    return new Uint8Array(roomKeyRaw)
  } catch {
    throw new Error('Failed to decapsulate room key')
  }
}

export async function initRoomKey(roomCode) {
  // Never overwrite an existing key (a racing re-init would orphan every
  // message encrypted under the first key, both being version 1).
  const existing = await getRoomKey(roomCode)
  if (existing) return existing
  const roomKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
  const rawKey = await crypto.subtle.exportKey('raw', roomKey)
  const version = 1
  const keyData = {
    roomCode,
    rawKey: Array.from(new Uint8Array(rawKey)),
    version,
    created: Date.now()
  }
  await saveRoomKeyData(roomCode, keyData)
  roomKeyCache.set(roomCode, { key: roomKey, rawKey: new Uint8Array(rawKey), version, created: keyData.created })
  return { key: roomKey, rawKey: new Uint8Array(rawKey), version }
}

export async function rotateRoomKey(roomCode) {
  const existing = await getRoomKeyData(roomCode)
  const newVersion = existing ? existing.version + 1 : 1
  const roomKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
  const rawKey = await crypto.subtle.exportKey('raw', roomKey)
  const keyData = {
    roomCode,
    rawKey: Array.from(new Uint8Array(rawKey)),
    version: newVersion,
    created: Date.now()
  }
  await saveRoomKeyData(roomCode, keyData)
  roomKeyCache.set(roomCode, { key: roomKey, rawKey: new Uint8Array(rawKey), version: newVersion, created: keyData.created })
  return { key: roomKey, rawKey: new Uint8Array(rawKey), version: newVersion }
}

export async function removeRoomKey(roomCode) {
  roomKeyCache.delete(roomCode)
  const db = await openE2EEDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(E2EE_STORE, 'readwrite')
    const store = tx.objectStore(E2EE_STORE)
    store.delete(roomCode)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

const roomKeyCache = new Map()

async function saveRoomKeyData(roomCode, keyData) {
  const db = await openE2EEDB()
  // Keyring: retain every version's raw key so messages encrypted under
  // older versions stay decryptable after rotation. Previously only the
  // latest key was stored, so rotation destroyed history decryption.
  let keys = { [String(keyData.version)]: keyData.rawKey }
  try {
    const existing = await getRoomKeyData(roomCode)
    if (existing) {
      keys = { ...(existing.keys || {}), ...keys }
      if (existing.rawKey && !keys[String(existing.version)]) {
        keys[String(existing.version)] = existing.rawKey
      }
    }
  } catch {}
  const enc = await encryptForStorage(JSON.stringify({
    rawKey: keyData.rawKey,
    version: keyData.version,
    keys
  }), 'room_key')
  return new Promise((resolve, reject) => {
    const tx = db.transaction(E2EE_STORE, 'readwrite')
    const store = tx.objectStore(E2EE_STORE)
    store.put({
      roomCode,
      _enc: Array.from(enc.ct),
      _encIv: Array.from(enc.iv),
      created: keyData.created
    })
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

async function getRoomKeyData(roomCode) {
  const db = await openE2EEDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(E2EE_STORE, 'readonly')
    const store = tx.objectStore(E2EE_STORE)
    const req = store.get(roomCode)
    req.onsuccess = async () => {
      const result = req.result
      if (!result) { resolve(null); return }
      if (result._enc && result._encIv) {
        try {
          const ct = new Uint8Array(result._enc)
          const iv = new Uint8Array(result._encIv)
          const decrypted = await decryptFromStorage(ct, iv, 'room_key')
          const parsed = JSON.parse(decrypted)
          resolve({
            roomCode: result.roomCode,
            rawKey: parsed.rawKey,
            version: parsed.version,
            keys: parsed.keys || { [String(parsed.version)]: parsed.rawKey },
            created: result.created || 0
          })
        } catch {
          resolve(null)
        }
      } else if (result.rawKey) {
        console.warn('Migrating legacy plaintext room key to encrypted storage')
        const enc = await encryptForStorage(JSON.stringify({ rawKey: result.rawKey, version: result.version, keys: { [String(result.version)]: result.rawKey } }), 'room_key')
        const tx2 = db.transaction(E2EE_STORE, 'readwrite')
        tx2.objectStore(E2EE_STORE).put({
          roomCode, _enc: Array.from(enc.ct), _encIv: Array.from(enc.iv),
          created: result.created || Date.now()
        })
        resolve(result)
      } else {
        resolve(null)
      }
    }
    req.onerror = () => reject(req.error)
  })
}

const roomKeyVersionCache = new Map()

export async function getRoomKey(roomCode, version) {
  //_with version_: fetch that historical key from the keyring (used to
  // decrypt messages encrypted before a rotation).
  if (version !== undefined && version !== null) {
    const cacheKey = roomCode + ':' + version
    if (roomKeyVersionCache.has(cacheKey)) return roomKeyVersionCache.get(cacheKey)
    const data = await getRoomKeyData(roomCode)
    if (!data) return null
    const rawArr = (data.keys && data.keys[String(version)])
      || (version === data.version ? data.rawKey : null)
    if (!rawArr) return null
    const rawKey = new Uint8Array(rawArr)
    const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', true, ['encrypt', 'decrypt'])
    const entry = { key, rawKey, version, created: data.created }
    roomKeyVersionCache.set(cacheKey, entry)
    return entry
  }
  if (roomKeyCache.has(roomCode)) {
    return roomKeyCache.get(roomCode)
  }
  const data = await getRoomKeyData(roomCode)
  if (!data) return null
  const rawKey = new Uint8Array(data.rawKey)
  const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', true, ['encrypt', 'decrypt'])
  const cached = { key, rawKey, version: data.version, created: data.created }
  roomKeyCache.set(roomCode, cached)
  return cached
}

export async function importRoomKey(roomCode, rawKeyBytes, version) {
  const rawKey = new Uint8Array(rawKeyBytes)
  const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', true, ['encrypt', 'decrypt'])
  const keyData = {
    roomCode,
    rawKey: Array.from(rawKey),
    version,
    created: Date.now()
  }
  await saveRoomKeyData(roomCode, keyData)
  const cached = { key, rawKey, version, created: keyData.created }
  roomKeyCache.set(roomCode, cached)
  return cached
}

export async function encryptMessage(roomKey, plaintext, aad) {
  const iv = new Uint8Array(12)
  crypto.getRandomValues(iv)
  const additionalData = aad ? encoder.encode(aad) : undefined
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData },
    roomKey instanceof CryptoKey ? roomKey : await crypto.subtle.importKey('raw', roomKey, 'AES-GCM', false, ['encrypt']),
    encoder.encode(plaintext)
  )
  return {
    ciphertext: new Uint8Array(ct),
    iv
  }
}

export async function decryptMessage(roomKey, ciphertext, iv, aad) {
  const key = roomKey instanceof CryptoKey ? roomKey : await crypto.subtle.importKey('raw', roomKey, 'AES-GCM', false, ['decrypt'])
  const additionalData = aad ? encoder.encode(aad) : undefined
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, ciphertext)
  return decoder.decode(pt)
}

export function serializeKeyBundle(bundle) {
  return {
    kemCiphertext: Array.from(bundle.kemCiphertext),
    wrapSalt: Array.from(bundle.wrapSalt),
    wrapIv: Array.from(bundle.wrapIv),
    wrappedKey: Array.from(bundle.wrappedKey)
  }
}

export function deserializeKeyBundle(data) {
  if (!data) return null
  return {
    kemCiphertext: new Uint8Array(data.kemCiphertext),
    wrapSalt: new Uint8Array(data.wrapSalt),
    wrapIv: new Uint8Array(data.wrapIv),
    wrappedKey: new Uint8Array(data.wrappedKey)
  }
}

export function serializeKEMPublicKey(publicKey) {
  return Array.from(publicKey)
}

export function deserializeKEMPublicKey(data) {
  return new Uint8Array(data)
}

export function clearRoomKeyCache(roomCode) {
  if (roomCode) {
    roomKeyCache.delete(roomCode)
    for (const k of [...roomKeyVersionCache.keys()]) {
      if (k.startsWith(roomCode + ':')) roomKeyVersionCache.delete(k)
    }
  } else {
    roomKeyCache.clear()
    roomKeyVersionCache.clear()
  }
}

export async function clearAllE2EEData() {
  roomKeyCache.clear()
  roomKeyVersionCache.clear()
  sessionKEMKeyPairs.clear()
  peerKEMPublicKeys.clear()
  closeAllE2EEConnections()
  const del = (name) => new Promise((resolve) => {
    let attempts = 5
    const attempt = () => {
      const req = indexedDB.deleteDatabase(name)
      req.onsuccess = req.onerror = () => resolve()
      req.onblocked = () => {
        if (attempts-- <= 0) return resolve()
        closeAllE2EEConnections()
        setTimeout(attempt, 50)
      }
    }
    attempt()
  })
  await Promise.all([del(E2EE_DB), del(KEM_KEYPAIRS_DB)])
}

// --- Migration: re-encrypt all E2EE data when storage key changes ---

export async function migrateE2EEData(oldKey, newKey) {
  if (!oldKey || !newKey) return

  // Re-encrypt room keys
  await setStorageKey(oldKey)
  const e2eeDB = await openE2EEDB()
  const roomKeyRecords = await new Promise((resolve, reject) => {
    const tx = e2eeDB.transaction(E2EE_STORE, 'readonly')
    const store = tx.objectStore(E2EE_STORE)
    const req = store.getAll()
    req.onsuccess = () => resolve(req.result || [])
    req.onerror = () => reject(req.error)
  })

  const reencryptedRoomKeys = []
  let roomKeyFailures = 0
  for (const r of roomKeyRecords) {
    if (r._enc && r._encIv) {
      try {
        const ct = new Uint8Array(r._enc)
        const iv = new Uint8Array(r._encIv)
        const decrypted = await decryptFromStorage(ct, iv, 'room_key')
        await setStorageKey(newKey)
        const enc = await encryptForStorage(decrypted, 'room_key')
        reencryptedRoomKeys.push({
          roomCode: r.roomCode,
          _enc: Array.from(enc.ct),
          _encIv: Array.from(enc.iv),
          created: r.created
        })
        await setStorageKey(oldKey)
      } catch (e) {
        roomKeyFailures++
        console.warn('Failed to migrate room key for', r.roomCode, e)
        await setStorageKey(oldKey)
      }
    } else {
      reencryptedRoomKeys.push(r) // plaintext, no re-encryption needed
    }
  }

  // Write re-encrypted room keys only if every record migrated:
  // partial writes would strand the failures under the old key with
  // no retry path. On failure the old ciphertexts stay put.
  if (roomKeyFailures > 0) {
    console.warn('Room key migration incomplete:', roomKeyFailures, 'record(s) failed; leaving old ciphertexts in place for retry')
  } else if (reencryptedRoomKeys.length > 0) {
    await setStorageKey(newKey)
    await new Promise((resolve, reject) => {
      const tx = e2eeDB.transaction(E2EE_STORE, 'readwrite')
      const store = tx.objectStore(E2EE_STORE)
      for (const r of reencryptedRoomKeys) store.put(r)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  }

  // Re-encrypt KEM keypairs
  await setStorageKey(oldKey)
  const kemDB = await openKEMDB()
  const kemRecords = await new Promise((resolve, reject) => {
    const tx = kemDB.transaction(KEM_KEYPAIRS_STORE, 'readonly')
    const store = tx.objectStore(KEM_KEYPAIRS_STORE)
    const req = store.getAll()
    req.onsuccess = () => resolve(req.result || [])
    req.onerror = () => reject(req.error)
  })

  const reencryptedKEM = []
  let kemFailures = 0
  for (const r of kemRecords) {
    if (r._enc && r._encIv) {
      try {
        const ct = new Uint8Array(r._enc)
        const iv = new Uint8Array(r._encIv)
        const decrypted = await decryptFromStorage(ct, iv, 'kem_key')
        await setStorageKey(newKey)
        const enc = await encryptForStorage(decrypted, 'kem_key')
        reencryptedKEM.push({
          roomCode: r.roomCode,
          publicKey: r.publicKey,
          _enc: Array.from(enc.ct),
          _encIv: Array.from(enc.iv),
          created: r.created
        })
        await setStorageKey(oldKey)
      } catch (e) {
        kemFailures++
        console.warn('Failed to migrate KEM keypair for', r.roomCode, e)
        await setStorageKey(oldKey)
      }
    } else {
      reencryptedKEM.push(r)
    }
  }

  if (kemFailures > 0) {
    console.warn('KEM migration incomplete:', kemFailures, 'record(s) failed; leaving old ciphertexts in place for retry')
  } else if (reencryptedKEM.length > 0) {
    await setStorageKey(newKey)
    await new Promise((resolve, reject) => {
      const tx = kemDB.transaction(KEM_KEYPAIRS_STORE, 'readwrite')
      const store = tx.objectStore(KEM_KEYPAIRS_STORE)
      for (const r of reencryptedKEM) store.put(r)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  }

  // Clear session caches so they reload from re-encrypted storage
  roomKeyCache.clear()
  roomKeyVersionCache.clear()
  sessionKEMKeyPairs.clear()

  // Ensure newKey is active
  await setStorageKey(newKey)
}
