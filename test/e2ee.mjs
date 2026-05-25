import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import './helpers.mjs'

import {
  generateKEMKeyPair, getKEMKeyPair, getOrInitKEMKeyPair, getKEMPublicKeySync,
  storePeerKEMPublicKey, getPeerKEMPublicKey, deletePeerKEMPublicKey, getAllPeerKEMPublicKeys,
  clearPeerKEMData,
  encapsulateRoomKey, decapsulateRoomKey,
  initRoomKey, rotateRoomKey, getRoomKey, importRoomKey, removeRoomKey,
  clearRoomKeyCache,
  encryptMessage, decryptMessage,
  serializeKeyBundle, deserializeKeyBundle,
  serializeKEMPublicKey, deserializeKEMPublicKey,
  clearAllE2EEData
} from '../src/e2ee.js'

let testCounter = 0
function uniqRoom(prefix) { return `${prefix}_${++testCounter}_${Date.now()}` }

describe('E2EE - KEM Key Pairs', () => {
  beforeEach(() => {
    clearPeerKEMData()
    clearRoomKeyCache()
  })

  it('generates a KEM key pair with correct shape', async () => {
    const room = uniqRoom('KEM')
    const kp = await generateKEMKeyPair(room)
    assert.equal(kp.roomCode, room)
    assert.ok(kp.publicKey instanceof Uint8Array)
    assert.ok(kp.secretKey instanceof Uint8Array)
    assert.equal(kp.publicKey.length, 1216)
    assert.equal(kp.secretKey.length, 32)
    assert.ok(typeof kp.created === 'number')
  })

  it('retrieves a KEM key pair from cache', async () => {
    const room = uniqRoom('KEMC')
    const kp = await generateKEMKeyPair(room)
    const cached = await getKEMKeyPair(room)
    assert.deepEqual(cached.publicKey, kp.publicKey)
    assert.deepEqual(cached.secretKey, kp.secretKey)
  })

  it('retrieves a KEM key pair from IndexedDB after cache miss', async () => {
    const room = uniqRoom('KEMDB')
    const kp = await generateKEMKeyPair(room)
    clearRoomKeyCache()
    const fromDB = await getKEMKeyPair(room)
    assert.deepEqual(fromDB.publicKey, kp.publicKey)
    assert.deepEqual(fromDB.secretKey, kp.secretKey)
  })

  it('getOrInitKEMKeyPair creates if missing', async () => {
    const room = uniqRoom('KEMNEW')
    const kp = await getOrInitKEMKeyPair(room)
    assert.equal(kp.roomCode, room)
    assert.ok(kp.publicKey instanceof Uint8Array)
  })

  it('getOrInitKEMKeyPair returns existing if present', async () => {
    const room = uniqRoom('KEMDUP')
    const kp1 = await getOrInitKEMKeyPair(room)
    const kp2 = await getOrInitKEMKeyPair(room)
    assert.deepEqual(kp1.publicKey, kp2.publicKey)
  })

  it('getKEMPublicKeySync returns from cache', async () => {
    const room = uniqRoom('KEMSYNC')
    const kp = await generateKEMKeyPair(room)
    const pub = getKEMPublicKeySync(room)
    assert.ok(pub instanceof Uint8Array)
    assert.deepEqual(pub, kp.publicKey)
  })

  it('getKEMPublicKeySync returns null for unknown room', () => {
    assert.equal(getKEMPublicKeySync('NONEXIST'), null)
  })
})

describe('E2EE - Peer KEM Public Keys', () => {
  beforeEach(() => {
    clearPeerKEMData()
  })

  it('stores and retrieves peer KEM public key', () => {
    const pubKey = new Uint8Array([1, 2, 3])
    storePeerKEMPublicKey('peer1', pubKey)
    const retrieved = getPeerKEMPublicKey('peer1')
    assert.deepEqual(retrieved, pubKey)
  })

  it('returns null for unknown peer', () => {
    assert.equal(getPeerKEMPublicKey('unknown'), null)
  })

  it('deletes a peer KEM public key', () => {
    storePeerKEMPublicKey('peer1', new Uint8Array([1, 2, 3]))
    deletePeerKEMPublicKey('peer1')
    assert.equal(getPeerKEMPublicKey('peer1'), null)
  })

  it('clearPeerKEMData removes all entries', () => {
    storePeerKEMPublicKey('p1', new Uint8Array([1]))
    storePeerKEMPublicKey('p2', new Uint8Array([2]))
    clearPeerKEMData()
    assert.equal(getAllPeerKEMPublicKeys().size, 0)
  })

  it('getAllPeerKEMPublicKeys returns a copy', () => {
    storePeerKEMPublicKey('p1', new Uint8Array([1]))
    const all = getAllPeerKEMPublicKeys()
    all.delete('p1')
    assert.ok(getPeerKEMPublicKey('p1'))
  })
})

describe('E2EE - KEM Encapsulation/Decapsulation', () => {
  beforeEach(() => {
    clearPeerKEMData()
    clearRoomKeyCache()
  })

  it('round-trips a room key through encapsulate/decapsulate', async () => {
    const recvRoom = uniqRoom('RECV')
    const recipient = await generateKEMKeyPair(recvRoom)
    const roomKeyRaw = new Uint8Array(32)
    globalThis.crypto.getRandomValues(roomKeyRaw)

    const bundle = await encapsulateRoomKey(roomKeyRaw, recipient.publicKey, 'TESTROOM')
    const decapsulated = await decapsulateRoomKey(bundle, recipient.secretKey, 'TESTROOM')
    assert.deepEqual(decapsulated, roomKeyRaw)
  })

  it('fails to decapsulate with wrong secret key', async () => {
    const recvRoom = uniqRoom('RECV2')
    const wrongRoom = uniqRoom('WRONG')
    const recipient = await generateKEMKeyPair(recvRoom)
    const wrongParty = await generateKEMKeyPair(wrongRoom)
    const roomKeyRaw = new Uint8Array(32)
    globalThis.crypto.getRandomValues(roomKeyRaw)

    const bundle = await encapsulateRoomKey(roomKeyRaw, recipient.publicKey, 'TESTROOM')
    await assert.rejects(
      () => decapsulateRoomKey(bundle, wrongParty.secretKey, 'TESTROOM'),
      { message: 'Failed to decapsulate room key' }
    )
  })

  it('fails to decapsulate with wrong room code (AAD mismatch)', async () => {
    const recvRoom = uniqRoom('RECV3')
    const recipient = await generateKEMKeyPair(recvRoom)
    const roomKeyRaw = new Uint8Array(32)
    globalThis.crypto.getRandomValues(roomKeyRaw)

    const bundle = await encapsulateRoomKey(roomKeyRaw, recipient.publicKey, 'ROOM_A')
    await assert.rejects(
      () => decapsulateRoomKey(bundle, recipient.secretKey, 'ROOM_B'),
      { message: 'Failed to decapsulate room key' }
    )
  })
})

describe('E2EE - Room Key Lifecycle', () => {
  beforeEach(() => {
    clearPeerKEMData()
    clearRoomKeyCache()
  })

  it('initRoomKey creates a room key', async () => {
    const room = uniqRoom('KEY')
    const result = await initRoomKey(room)
    assert.ok(result.key instanceof CryptoKey)
    assert.ok(result.rawKey instanceof Uint8Array)
    assert.equal(result.rawKey.length, 32)
    assert.equal(result.version, 1)
  })

  it('getRoomKey returns the room key', async () => {
    const room = uniqRoom('KEY2')
    await initRoomKey(room)
    const key = await getRoomKey(room)
    assert.ok(key)
    assert.ok(key.key instanceof CryptoKey)
    assert.equal(key.version, 1)
  })

  it('getRoomKey returns null for unknown room', async () => {
    assert.equal(await getRoomKey('NONEXIST'), null)
  })

  it('rotateRoomKey increments version', async () => {
    const room = uniqRoom('ROT')
    await initRoomKey(room)
    const rotated = await rotateRoomKey(room)
    assert.equal(rotated.version, 2)
  })

  it('importRoomKey imports with explicit version', async () => {
    const room = uniqRoom('IMP')
    const rawKey = new Uint8Array(32)
    globalThis.crypto.getRandomValues(rawKey)
    const imported = await importRoomKey(room, rawKey, 5)
    assert.equal(imported.version, 5)
    const fetched = await getRoomKey(room)
    assert.equal(fetched.version, 5)
  })

  it('removeRoomKey deletes the key', async () => {
    const room = uniqRoom('DEL')
    await initRoomKey(room)
    await removeRoomKey(room)
    assert.equal(await getRoomKey(room), null)
  })

  it('clearRoomKeyCache only clears in-memory cache for specified room', async () => {
    const room1 = uniqRoom('C1')
    const room2 = uniqRoom('C2')
    await initRoomKey(room1)
    await initRoomKey(room2)
    clearRoomKeyCache(room1)
    const fromDB = await getRoomKey(room1)
    assert.ok(fromDB, 'key re-fetched from IDB after cache clear')
    assert.equal(fromDB.version, 1)
    assert.ok(await getRoomKey(room2))
  })

  it('clearRoomKeyCache without arg clears all from cache', async () => {
    const room1 = uniqRoom('CA1')
    const room2 = uniqRoom('CA2')
    await initRoomKey(room1)
    await initRoomKey(room2)
    clearRoomKeyCache()
    assert.ok(await getRoomKey(room1), 'key re-fetched from IDB')
    assert.ok(await getRoomKey(room2), 'key re-fetched from IDB')
  })
})

describe('E2EE - Message Encryption', () => {
  it('encrypts and decrypts a message with CryptoKey', async () => {
    const key = await globalThis.crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']
    )
    const plaintext = 'Hello, encrypted world!'
    const { ciphertext, iv } = await encryptMessage(key, plaintext)
    const decrypted = await decryptMessage(key, ciphertext, iv)
    assert.equal(decrypted, plaintext)
  })

  it('encrypts and decrypts with raw Uint8Array key', async () => {
    const rawKey = new Uint8Array(32)
    globalThis.crypto.getRandomValues(rawKey)
    const plaintext = 'Raw key test'
    const { ciphertext, iv } = await encryptMessage(rawKey, plaintext)
    const decrypted = await decryptMessage(rawKey, ciphertext, iv)
    assert.equal(decrypted, plaintext)
  })

  it('fails to decrypt with wrong key', async () => {
    const key1 = await globalThis.crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']
    )
    const key2 = await globalThis.crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']
    )
    const { ciphertext, iv } = await encryptMessage(key1, 'secret')
    await assert.rejects(() => decryptMessage(key2, ciphertext, iv))
  })
})

describe('E2EE - Serialization', () => {
  beforeEach(() => {
    clearPeerKEMData()
    clearRoomKeyCache()
  })

  it('round-trips key bundle through serialize/deserialize', async () => {
    const recvRoom = uniqRoom('SERS')
    const recipient = await generateKEMKeyPair(recvRoom)
    const roomKeyRaw = new Uint8Array(32)
    globalThis.crypto.getRandomValues(roomKeyRaw)
    const bundle = await encapsulateRoomKey(roomKeyRaw, recipient.publicKey, 'SERS')

    const serialized = serializeKeyBundle(bundle)
    assert.ok(Array.isArray(serialized.kemCiphertext))
    assert.ok(Array.isArray(serialized.wrapSalt))
    assert.ok(Array.isArray(serialized.wrapIv))
    assert.ok(Array.isArray(serialized.wrappedKey))

    const deserialized = deserializeKeyBundle(serialized)
    assert.ok(deserialized.kemCiphertext instanceof Uint8Array)
    const decapsulated = await decapsulateRoomKey(deserialized, recipient.secretKey, 'SERS')
    assert.deepEqual(decapsulated, roomKeyRaw)
  })

  it('deserializeKeyBundle returns null for null input', () => {
    assert.equal(deserializeKeyBundle(null), null)
  })

  it('round-trips KEM public key through serialize/deserialize', () => {
    const pubKey = new Uint8Array([4, 5, 6, 7])
    const serialized = serializeKEMPublicKey(pubKey)
    assert.deepEqual(serialized, [4, 5, 6, 7])
    const deserialized = deserializeKEMPublicKey(serialized)
    assert.deepEqual(deserialized, pubKey)
  })
})
