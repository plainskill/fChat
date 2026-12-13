// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 plainskill
const DB_NAME_PREFIX = 'fchat_'
const DB_VERSION = 4
const IDENTITY_DB = 'fchat_identity_store'
const IDENTITY_STORE = 'keystore'

// Track live connections so deletions can close them first (an open
// connection blocks deleteDatabase forever and hangs leave/clear flows).
const openConnections = new Set()
function trackConnection(db) {
  openConnections.add(db)
  db.onversionchange = () => {
    try { db.close() } catch {}
    openConnections.delete(db)
  }
  return db
}
export function closeAllStorageConnections() {
  for (const db of [...openConnections]) {
    try { db.close() } catch {}
    openConnections.delete(db)
  }
}

function openDB(roomCode) {
  const name = DB_NAME_PREFIX + roomCode.toLowerCase()
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, DB_VERSION)
    req.onupgradeneeded = (e) => {
      const db = e.target.result
      const oldVersion = e.oldVersion || 0
      
      if (oldVersion < 1) {
        if (!db.objectStoreNames.contains('messages')) {
          const store = db.createObjectStore('messages', { keyPath: 'id' })
          store.createIndex('timestamp', 'ts')
          store.createIndex('author', 'author')
        }
        if (!db.objectStoreNames.contains('config')) {
          db.createObjectStore('config', { keyPath: 'key' })
        }
        if (!db.objectStoreNames.contains('proposals')) {
          const store = db.createObjectStore('proposals', { keyPath: 'id' })
          store.createIndex('timestamp', 'ts')
        }
      }
      
      if (oldVersion < 2) {
        if (!db.objectStoreNames.contains('resolved_proposals')) {
          db.createObjectStore('resolved_proposals', { keyPath: 'id' })
        }
      }

      if (oldVersion < 3) {
        if (!db.objectStoreNames.contains('read_receipts')) {
          db.createObjectStore('read_receipts', { keyPath: 'reader' })
        }
      }
      if (oldVersion < 4) {
        // v4: storage key derivation from mnemonic/secretcode
        // Existing records are plaintext (pre-v4) and will work as-is
        // since getIdentityEncryptionKey falls back to legacy random key
      }
    }
    req.onsuccess = () => resolve(trackConnection(req.result))
    req.onerror = () => reject(req.error)
  })
}

function tx(db, stores, mode) {
  const t = db.transaction(stores, mode)
  return stores.map(s => t.objectStore(s))
}

// --- Storage key management ---

let _storageKey = null  // Cached in memory (never persisted)

export function setStorageKey(key) {
  _storageKey = key
}

export function hasStorageKey() {
  return !!_storageKey
}

export function getStorageKey() {
  return _storageKey
}

// --- Secretcode state (stored in localStorage) ---

export function isSecretcodeEnabled() {
  try { return localStorage.getItem('fchat_secretcode_enabled') === 'true' } catch { return false }
}

export function setSecretcodeEnabled(enabled) {
  try { localStorage.setItem('fchat_secretcode_enabled', enabled ? 'true' : 'false') } catch {}
}

export function getSecretcodeSalt() {
  try {
    const s = localStorage.getItem('fchat_secretcode_salt')
    if (s) return base64ToUint8(s)
  } catch {}
  return null
}

export function setSecretcodeSalt(salt) {
  try { localStorage.setItem('fchat_secretcode_salt', uint8ToBase64(salt)) } catch {}
}

export function clearSecretcodeState() {
  try {
    localStorage.removeItem('fchat_secretcode_enabled')
    localStorage.removeItem('fchat_secretcode_salt')
  } catch {}
}

// Derive a storage key from secretcode + optional mnemonic
export async function deriveStorageKey(secretcode, mnemonic) {
  const { deriveStorageKeyFromMnemonic, deriveKeyFromPassword } = await import('./crypto.js')
  if (!secretcode) {
    if (!mnemonic) throw new Error('No secretcode or mnemonic available to derive key')
    return deriveStorageKeyFromMnemonic(mnemonic)
  }
  const salt = getSecretcodeSalt() || crypto.getRandomValues(new Uint8Array(16))
  if (!getSecretcodeSalt()) setSecretcodeSalt(salt)
  const composite = secretcode + (mnemonic ? mnemonic.join(' ') : '')
  return deriveKeyFromPassword(composite, salt, 600000)
}

// --- Base64 helpers (re-exported from crypto for non-module contexts) ---

function uint8ToBase64(u8) {
  let binary = ''
  for (let i = 0; i < u8.length; i++) binary += String.fromCharCode(u8[i])
  return btoa(binary)
}

function base64ToUint8(b64) {
  const binary = atob(b64)
  const u8 = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) u8[i] = binary.charCodeAt(i)
  return u8
}

export async function saveMessage(roomCode, msg) {
  const db = await openDB(roomCode)
  return new Promise((resolve, reject) => {
    const [store] = tx(db, ['messages'], 'readwrite')
    const req = store.put(msg)
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
  })
}

export async function saveMessages(roomCode, msgs) {
  const db = await openDB(roomCode)
  return new Promise((resolve, reject) => {
    const t = db.transaction('messages', 'readwrite')
    const store = t.objectStore('messages')
    for (const msg of msgs) store.put(msg)
    t.oncomplete = () => resolve()
    t.onerror = () => reject(t.error)
  })
}

export async function getMessages(roomCode, since = 0, limit = 10000) {
  const db = await openDB(roomCode)
  return new Promise((resolve, reject) => {
    const [store] = tx(db, ['messages'], 'readonly')
    const idx = store.index('timestamp')
    const range = IDBKeyRange.lowerBound(since)
    const req = idx.getAll(range, limit)
    req.onsuccess = () => resolve(req.result || [])
    req.onerror = () => reject(req.error)
  })
}

export async function getMessageCount(roomCode) {
  const db = await openDB(roomCode)
  return new Promise((resolve, reject) => {
    const [store] = tx(db, ['messages'], 'readonly')
    const req = store.count()
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

export async function pruneMessages(roomCode, keepCount = 25000) {
  const db = await openDB(roomCode)
  return new Promise((resolve, reject) => {
    const store = db.transaction('messages', 'readonly').objectStore('messages')
    const countReq = store.count()
    countReq.onsuccess = () => {
      const total = countReq.result
      if (total <= keepCount) { resolve(0); return }
      const toDeleteCount = total - keepCount
      const idsToDelete = []
      const idx = store.index('timestamp')
      const cursorReq = idx.openCursor()
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result
        if (!cursor || idsToDelete.length >= toDeleteCount) {
          if (idsToDelete.length === 0) { resolve(0); return }
          const rw = db.transaction('messages', 'readwrite')
          const rwStore = rw.objectStore('messages')
          let deleted = 0
          for (const id of idsToDelete) {
            const delReq = rwStore.delete(id)
            delReq.onsuccess = () => deleted++
          }
          rw.oncomplete = () => resolve(deleted)
          rw.onerror = () => reject(rw.error)
          return
        }
        idsToDelete.push(cursor.primaryKey)
        cursor.continue()
      }
      cursorReq.onerror = () => reject(cursorReq.error)
    }
    countReq.onerror = () => reject(countReq.error)
  })
}

export async function saveConfig(roomCode, config) {
  const db = await openDB(roomCode)
  return new Promise((resolve, reject) => {
    const [store] = tx(db, ['config'], 'readwrite')
    const req = store.put({ key: 'roomConfig', ...config })
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
  })
}

export async function getConfig(roomCode) {
  const db = await openDB(roomCode)
  return new Promise((resolve, reject) => {
    const [store] = tx(db, ['config'], 'readonly')
    const req = store.get('roomConfig')
    req.onsuccess = () => {
      const result = req.result || null
      if (result) delete result.key
      resolve(result)
    }
    req.onerror = () => reject(req.error)
  })
}

export async function saveProposal(roomCode, proposal) {
  const db = await openDB(roomCode)
  return new Promise((resolve, reject) => {
    const [store] = tx(db, ['proposals'], 'readwrite')
    const req = store.put(proposal)
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
  })
}

export async function redactProposalPreview(roomCode, proposalId) {
  const db = await openDB(roomCode)
  return new Promise((resolve, reject) => {
    const store = db.transaction('proposals', 'readwrite').objectStore('proposals')
    const req = store.get(proposalId)
    req.onsuccess = () => {
      const proposal = req.result
      if (proposal && proposal.payload && proposal.payload.preview) {
        proposal.payload.preview = '[redacted]'
        const putReq = store.put(proposal)
        putReq.onsuccess = () => resolve()
        putReq.onerror = () => reject(putReq.error)
      } else {
        resolve()
      }
    }
    req.onerror = () => reject(req.error)
  })
}

export async function getActiveProposals(roomCode) {
  const db = await openDB(roomCode)
  return new Promise((resolve, reject) => {
    const [store] = tx(db, ['proposals'], 'readonly')
    const req = store.getAll()
    req.onsuccess = () => {
      const now = Date.now()
      resolve((req.result || []).filter(p => p.expires > now && !p.resolved))
    }
    req.onerror = () => reject(req.error)
  })
}

export async function deleteRoomData(roomCode) {
  const name = DB_NAME_PREFIX + roomCode.toLowerCase()
  for (const db of [...openConnections]) {
    if (db.name === name) {
      try { db.close() } catch {}
      openConnections.delete(db)
    }
  }
  return deleteDatabaseRetry(name)
}

// Delete a database, closing our connections and retrying if blocked by
// another context's open connection.
export function deleteDatabaseRetry(name, attempts = 5) {
  return new Promise((resolve, reject) => {
    const attempt = (n) => {
      const req = indexedDB.deleteDatabase(name)
      req.onsuccess = () => resolve()
      req.onerror = () => { if (n > 0) attempt(n - 1); else resolve() }
      req.onblocked = () => {
        if (n <= 0) return resolve()
        closeAllStorageConnections()
        setTimeout(() => attempt(n - 1), 50)
      }
    }
    attempt(attempts)
  })
}

const VOTE_RECORDS_PREFIX = 'fchat_voted_'

let voteLocks = new Map()

export function getVoteRecords(roomCode) {
  try {
    return JSON.parse(localStorage.getItem(VOTE_RECORDS_PREFIX + roomCode) || '[]')
  } catch { return [] }
}

export async function addVoteRecord(roomCode, proposalId, voter) {
  let lock = voteLocks.get(roomCode) || Promise.resolve()
  lock = (async () => {
    try {
      const records = getVoteRecords(roomCode)
      const key = proposalId + ':' + voter
      if (!records.includes(key)) {
        records.push(key)
        localStorage.setItem(VOTE_RECORDS_PREFIX + roomCode, JSON.stringify(records))
      }
    } catch (e) {
      if (e.name === 'QuotaExceededError') {
        console.warn('localStorage quota exceeded')
      }
    }
  })()
  voteLocks.set(roomCode, lock)
  await lock
}

export function hasVoted(roomCode, proposalId, voter) {
  const records = getVoteRecords(roomCode)
  return records.includes(proposalId + ':' + voter)
}

export async function saveReadReceipt(roomCode, receipt) {
  const db = await openDB(roomCode)
  if (!db.objectStoreNames.contains('read_receipts')) {
    const version = DB_VERSION + 1
    db.close()
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME_PREFIX + roomCode.toLowerCase(), version)
      req.onupgradeneeded = (e) => {
        const db2 = e.target.result
        if (!db2.objectStoreNames.contains('read_receipts')) {
          db2.createObjectStore('read_receipts', { keyPath: 'reader' })
        }
      }
      req.onsuccess = () => {
        const db2 = req.result
        const tx = db2.transaction('read_receipts', 'readwrite')
        const store = tx.objectStore('read_receipts')
        store.put(receipt)
        tx.oncomplete = () => { db2.close(); resolve() }
        tx.onerror = () => { db2.close(); reject(tx.error) }
      }
      req.onerror = () => reject(req.error)
    })
  }
  return new Promise((resolve, reject) => {
    const [store] = tx(db, ['read_receipts'], 'readwrite')
    const req = store.put(receipt)
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
  })
}

export async function getReadReceipts(roomCode) {
  const db = await openDB(roomCode)
  if (!db.objectStoreNames.contains('read_receipts')) {
    return []
  }
  return new Promise((resolve, reject) => {
    const [store] = tx(db, ['read_receipts'], 'readonly')
    const req = store.getAll()
    req.onsuccess = () => resolve(req.result || [])
    req.onerror = () => reject(req.error)
  })
}

export async function getOwnReadReceipt(roomCode, readerPubkey) {
  const db = await openDB(roomCode)
  if (!db.objectStoreNames.contains('read_receipts')) {
    return null
  }
  return new Promise((resolve, reject) => {
    const [store] = tx(db, ['read_receipts'], 'readonly')
    const req = store.get(readerPubkey)
    req.onsuccess = () => resolve(req.result || null)
    req.onerror = () => reject(req.error)
  })
}

export async function getIdentityEncryptionKey() {
  // Prefer explicitly set storage key (from secretcode or mnemonic derivation)
  if (_storageKey) return _storageKey
  // Fall back to legacy random key stored in IndexedDB
  return getLegacyEncryptionKey()
}

async function getLegacyEncryptionKey() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDENTITY_DB, 1)
    req.onupgradeneeded = (e) => {
      const db = e.target.result
      if (!db.objectStoreNames.contains(IDENTITY_STORE)) {
        db.createObjectStore(IDENTITY_STORE)
      }
    }
    req.onsuccess = async () => {
      const db = trackConnection(req.result)
      try {
        const tx = db.transaction(IDENTITY_STORE, 'readonly')
        const store = tx.objectStore(IDENTITY_STORE)
        const getReq = store.get('encKey')
        getReq.onsuccess = async () => {
          if (getReq.result) {
            resolve(getReq.result)
          } else {
            const key = await crypto.subtle.generateKey(
              { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
            )
            const tx2 = db.transaction(IDENTITY_STORE, 'readwrite')
            const store2 = tx2.objectStore(IDENTITY_STORE)
            store2.put(key, 'encKey')
            tx2.oncomplete = () => resolve(key)
            tx2.onerror = () => reject(tx2.error)
          }
        }
        getReq.onerror = () => reject(getReq.error)
      } catch (e) { reject(e) }
    }
    req.onerror = () => reject(req.error)
  })
}

export async function encryptForStorage(plaintext, context) {
  const key = await getIdentityEncryptionKey()
  const iv = new Uint8Array(12)
  crypto.getRandomValues(iv)
  const aad = context ? new TextEncoder().encode(context) : undefined
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad }, key, new TextEncoder().encode(plaintext)
  )
  return { ct: new Uint8Array(ct), iv }
}

export async function decryptFromStorage(ct, iv, context) {
  const key = await getIdentityEncryptionKey()
  const aad = context ? new TextEncoder().encode(context) : undefined
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: aad }, key, ct
  )
  return new TextDecoder().decode(pt)
}

export async function getResolvedProposalIds(roomCode) {
  const db = await openDB(roomCode)
  return new Promise((resolve, reject) => {
    if (!db.objectStoreNames.contains('resolved_proposals')) {
      resolve(new Set())
      return
    }
    const tx = db.transaction('resolved_proposals', 'readonly')
    const store = tx.objectStore('resolved_proposals')
    const req = store.getAll()
    req.onsuccess = () => {
      const ids = new Set((req.result || []).map(r => r.id))
      resolve(ids)
    }
    req.onerror = () => reject(req.error)
  })
}

export async function saveResolvedProposalId(roomCode, proposalId) {
  const db = await openDB(roomCode)
  if (!db.objectStoreNames.contains('resolved_proposals')) {
    const version = DB_VERSION + 1
    db.close()
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME_PREFIX + roomCode.toLowerCase(), version)
      req.onupgradeneeded = (e) => {
        const db2 = e.target.result
        if (!db2.objectStoreNames.contains('resolved_proposals')) {
          db2.createObjectStore('resolved_proposals', { keyPath: 'id' })
        }
      }
      req.onsuccess = () => {
        const db2 = req.result
        const tx = db2.transaction('resolved_proposals', 'readwrite')
        const store = tx.objectStore('resolved_proposals')
        store.put({ id: proposalId, resolvedAt: Date.now() })
        tx.oncomplete = () => { db2.close(); resolve() }
        tx.onerror = () => { db2.close(); reject(tx.error) }
      }
      req.onerror = () => reject(req.error)
    })
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction('resolved_proposals', 'readwrite')
    const store = tx.objectStore('resolved_proposals')
    store.put({ id: proposalId, resolvedAt: Date.now() })
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

export async function getAllProposals(roomCode) {
  const db = await openDB(roomCode)
  return new Promise((resolve, reject) => {
    if (!db.objectStoreNames.contains('proposals')) { resolve([]); return }
    const store = db.transaction('proposals', 'readonly').objectStore('proposals')
    const req = store.getAll()
    req.onsuccess = () => resolve(req.result || [])
    req.onerror = () => reject(req.error)
  })
}

export async function getResolvedProposals(roomCode) {
  const db = await openDB(roomCode)
  return new Promise((resolve, reject) => {
    if (!db.objectStoreNames.contains('resolved_proposals')) { resolve([]); return }
    const store = db.transaction('resolved_proposals', 'readonly').objectStore('resolved_proposals')
    const req = store.getAll()
    req.onsuccess = () => resolve(req.result || [])
    req.onerror = () => reject(req.error)
  })
}
