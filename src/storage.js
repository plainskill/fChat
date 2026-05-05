const DB_NAME_PREFIX = 'fchat_'
const DB_VERSION = 1

function openDB(roomCode) {
  const name = DB_NAME_PREFIX + roomCode.toLowerCase()
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, DB_VERSION)
    req.onupgradeneeded = (e) => {
      const db = e.target.result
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
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function tx(db, stores, mode) {
  const t = db.transaction(stores, mode)
  return stores.map(s => t.objectStore(s))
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
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name)
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
  })
}
