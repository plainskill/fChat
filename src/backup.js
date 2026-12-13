// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 plainskill
import { getIdentity, getRooms, getRelays, getRelayUsageKey, getAccentColor, getCustomAccents, getNostrOverride, getNostrRelays, getTorrentOverride, getTorrentTrackers, getStunOverride, getStunServers, getTurnOverride, getTurnServers, clearAllData, restoreIdentity, updateUsername, setRelays, setRelayUsageKey, setAccentColor, addCustomAccent, setNostrOverride, setNostrRelays, setTorrentOverride, setTorrentTrackers, setStunOverride, setStunServers, setTurnOverride, setTurnServers, addRoom, getPingEnabled, setPingEnabled } from './identity.js'
import { getMessages, getConfig, getAllProposals, getResolvedProposals, getReadReceipts, saveMessages, saveConfig, saveProposal, saveResolvedProposalId, saveReadReceipt, saveMessage, getVoteRecords } from './storage.js'
import { validateMnemonic } from './bip39.js'
import { importFromMnemonic, exportKeyJWK, getPubKeyHex } from './crypto.js'

// Bounds against gzip bombs / oversized picks: a small compressed file
// must not be able to expand into an unbounded decompressed buffer.
const MAX_COMPRESSED_BYTES = 256 * 1024 * 1024
const MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024

const BACKUP_VERSION = 1

export async function exportBackup(scope = 'light', password = null) {
  const identity = getIdentity()
  if (!identity) throw new Error('No identity to export')

  const data = {
    identity: {
      username: identity.username,
      pubkey: identity.pubkey,
      mnemonic: identity.mnemonic,
      privateJwk: identity.privateJwk,
      publicJwk: identity.publicJwk,
      created: identity.created
    },
    rooms: getRooms(),
    relays: JSON.parse(localStorage.getItem('fchat_relays') || '{}'),
    relayUsageKeys: JSON.parse(localStorage.getItem('fchat_relay_usage_keys') || '{}'),
    settings: {
      theme: localStorage.getItem('fchat_theme') || 'system',
      accent: getAccentColor(),
      customAccents: getCustomAccents(),
      nostrOverride: getNostrOverride(),
      nostrRelays: getNostrRelays(),
      torrentOverride: getTorrentOverride(),
      torrentTrackers: getTorrentTrackers(),
      stunOverride: getStunOverride(),
      stunServers: getStunServers(),
      turnOverride: getTurnOverride(),
      turnServers: getTurnServers(),
      pingEnabled: getPingEnabled()
    },
    voteRecords: {}
  }

  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (key && key.startsWith('fchat_voted_')) {
      const roomCode = key.slice('fchat_voted_'.length)
      data.voteRecords[roomCode] = getVoteRecords(roomCode)
    }
  }

  if (scope === 'full') {
    data.roomsData = {}
    const rooms = getRooms()
    for (const room of rooms) {
      try {
        const [messages, config, proposals, resolvedProposals, readReceipts] = await Promise.all([
          getMessages(room.code, 0, 100000),
          getConfig(room.code).catch(() => null),
          getAllProposals(room.code).catch(() => []),
          getResolvedProposals(room.code).catch(() => []),
          getReadReceipts(room.code).catch(() => [])
        ])
        data.roomsData[room.code] = { messages, config, proposals, resolvedProposals, readReceipts }
      } catch (e) {
        console.warn('Failed to export room:', room.code, e)
      }
    }
  }

  const payload = { v: BACKUP_VERSION, ts: Date.now(), scope, encrypted: !!password }

  if (password) {
    const enc = await encryptBackup(JSON.stringify(data), password)
    payload.salt = enc.salt
    payload.iv = enc.iv
    payload.ct = enc.ct
  } else {
    payload.data = data
  }

  const json = JSON.stringify(payload)
  const compressed = await gzip(new TextEncoder().encode(json))
  return compressed
}

export async function peekBackup(uint8arr) {
  const decompressed = await gunzip(uint8arr)
  const json = new TextDecoder().decode(decompressed)
  const payload = JSON.parse(json)

  if (payload.v !== BACKUP_VERSION) {
    throw new Error('Unsupported backup version: ' + payload.v)
  }

  return {
    scope: payload.scope,
    ts: payload.ts,
    encrypted: !!payload.encrypted,
    data: payload.encrypted ? null : payload.data
  }
}

export async function importBackup(uint8arr, password = null) {
  const decompressed = await gunzip(uint8arr)
  const json = new TextDecoder().decode(decompressed)
  const payload = JSON.parse(json)

  if (payload.v !== BACKUP_VERSION) {
    throw new Error('Unsupported backup version: ' + payload.v)
  }

  let data
  if (payload.encrypted) {
    if (!password) throw new Error('Password required')
    data = await decryptBackup(payload.salt, payload.iv, payload.ct, password)
  } else {
    data = payload.data
  }

  return { scope: payload.scope, data, ts: payload.ts }
}

async function validateBackupData(data) {
  if (!data || typeof data !== 'object') throw new Error('Invalid backup: not an object')
  const id = data.identity
  if (!id || !Array.isArray(id.mnemonic)) throw new Error('Invalid backup: missing identity')
  if (!(await validateMnemonic(id.mnemonic))) throw new Error('Invalid backup: identity mnemonic fails checksum')
  // The mnemonic must derive to the claimed pubkey — a mismatched backup
  // would otherwise wipe the current profile and restore a wrong identity.
  const kp = await importFromMnemonic(id.mnemonic)
  const derived = getPubKeyHex(await exportKeyJWK(kp.publicKey))
  if (id.pubkey && derived.toLowerCase() !== String(id.pubkey).toLowerCase()) {
    throw new Error('Invalid backup: identity pubkey does not match mnemonic')
  }
  if (data.rooms !== undefined && !Array.isArray(data.rooms)) throw new Error('Invalid backup: rooms must be an array')
  for (const room of (data.rooms || [])) {
    if (!room || typeof room.code !== 'string' || !room.code) throw new Error('Invalid backup: room entry missing code')
  }
  if (data.roomsData !== undefined) {
    if (!data.roomsData || typeof data.roomsData !== 'object') throw new Error('Invalid backup: roomsData must be an object')
    for (const roomData of Object.values(data.roomsData)) {
      if (roomData?.messages !== undefined && !Array.isArray(roomData.messages)) throw new Error('Invalid backup: messages must be an array')
    }
  }
}

export async function restoreBackup(data) {
  // Validate fully BEFORE wiping anything: previously a corrupt backup
  // destroyed the current profile first and then failed to restore.
  await validateBackupData(data)
  await clearAllData()

  await restoreIdentity(data.identity.mnemonic)
  if (data.identity.username && data.identity.username !== getIdentity()?.username) {
    await updateUsername(data.identity.username)
  }

  localStorage.setItem('fchat_relays', JSON.stringify(data.relays || {}))
  localStorage.setItem('fchat_relay_usage_keys', JSON.stringify(data.relayUsageKeys || {}))
  localStorage.setItem('fchat_theme', data.settings?.theme || 'system')

  if (data.settings?.accent) { setAccentColor(data.settings.accent) }
  if (data.settings?.customAccents) { for (const c of data.settings.customAccents) addCustomAccent(c) }
  if (data.settings?.nostrRelays) setNostrRelays(data.settings.nostrRelays)
  if (data.settings?.nostrOverride !== undefined) setNostrOverride(data.settings.nostrOverride)
  if (data.settings?.torrentTrackers) setTorrentTrackers(data.settings.torrentTrackers)
  if (data.settings?.torrentOverride !== undefined) setTorrentOverride(data.settings.torrentOverride)
  if (data.settings?.stunServers) setStunServers(data.settings.stunServers)
  if (data.settings?.stunOverride !== undefined) setStunOverride(data.settings.stunOverride)
  if (data.settings?.turnServers) setTurnServers(data.settings.turnServers)
  if (data.settings?.turnOverride !== undefined) setTurnOverride(data.settings.turnOverride)
  if (data.settings?.pingEnabled !== undefined) setPingEnabled(data.settings.pingEnabled)

  for (const room of (data.rooms || [])) {
    await addRoom(room.code, room.name, room.status || 'active')
  }

  if (data.voteRecords) {
    for (const [roomCode, records] of Object.entries(data.voteRecords)) {
      localStorage.setItem('fchat_voted_' + roomCode, JSON.stringify(records))
    }
  }

  if (data.roomsData) {
    for (const [roomCode, roomData] of Object.entries(data.roomsData)) {
      try {
        if (roomData.config) await saveConfig(roomCode, roomData.config)
        if (roomData.messages?.length) await saveMessages(roomCode, roomData.messages)
        if (roomData.proposals) {
          for (const p of roomData.proposals) await saveProposal(roomCode, p)
        }
        if (roomData.resolvedProposals) {
          for (const rp of roomData.resolvedProposals) await saveResolvedProposalId(roomCode, rp.id)
        }
        if (roomData.readReceipts) {
          for (const r of roomData.readReceipts) await saveReadReceipt(roomCode, r)
        }
      } catch (e) {
        console.warn('Failed to restore room data:', roomCode, e)
      }
    }
  }
}

async function encryptBackup(plaintext, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const key = await deriveKey(password, salt)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext)
  ))
  return {
    salt: uint8ToBase64(salt),
    iv: uint8ToBase64(iv),
    ct: uint8ToBase64(ct)
  }
}

async function decryptBackup(saltB64, ivB64, ctB64, password) {
  const salt = base64ToUint8(saltB64)
  const iv = base64ToUint8(ivB64)
  const ct = base64ToUint8(ctB64)
  const key = await deriveKey(password, salt)
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct)
  return JSON.parse(new TextDecoder().decode(pt))
}

async function deriveKey(password, salt) {
  const enc = new TextEncoder()
  const keyMaterial = await crypto.subtle.importKey(
    'raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']
  )
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 1000000, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

async function gzip(uint8arr) {
  const cs = new CompressionStream('gzip')
  const writer = cs.writable.getWriter()
  const reader = cs.readable.getReader()
  writer.write(uint8arr)
  writer.close()
  const chunks = []
  let totalLen = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    chunks.push(value)
    totalLen += value.length
  }
  const result = new Uint8Array(totalLen)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.length
  }
  return result
}

async function gunzip(uint8arr) {
  if (uint8arr.length > MAX_COMPRESSED_BYTES) throw new Error('Backup file too large')
  const ds = new DecompressionStream('gzip')
  const writer = ds.writable.getWriter()
  const reader = ds.readable.getReader()
  writer.write(uint8arr)
  writer.close()
  const chunks = []
  let totalLen = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    totalLen += value.length
    if (totalLen > MAX_DECOMPRESSED_BYTES) throw new Error('Backup decompressed size exceeds limit')
    chunks.push(value)
  }
  const result = new Uint8Array(totalLen)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.length
  }
  return result
}

function uint8ToBase64(u8) {
  let bin = ''
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i])
  return btoa(bin)
}

function base64ToUint8(b64) {
  const bin = atob(b64)
  const u8 = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i)
  return u8
}

export function downloadBackup(uint8arr) {
  const blob = new Blob([uint8arr], { type: 'application/gzip' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  const d = new Date().toISOString().slice(0, 10)
  a.download = `fchat-backup-${d}.json.gz`
  a.click()
  // Delay revocation: immediate revoke can race the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 10000)
}

export function pickBackupFile() {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.json.gz,.json'
    input.onchange = () => {
      const file = input.files[0]
      if (!file) return resolve(null)
      if (file.size > MAX_COMPRESSED_BYTES) {
        console.warn('Backup file too large:', file.size)
        return resolve(null)
      }
      const reader = new FileReader()
      reader.onload = () => resolve(new Uint8Array(reader.result))
      reader.onerror = () => resolve(null)
      reader.readAsArrayBuffer(file)
    }
    input.click()
  })
}