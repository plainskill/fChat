// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 plainskill
import { sha256, secureRandomBytes } from './utils.js'
import { sign as cryptoSign, getPrivateKey, getIdentity } from './identity.js'
import { uint8ToBase64 } from './crypto.js'
import { saveMessage, getMessages, saveConfig, getConfig, saveMessages } from './storage.js'
import { getRoomKey, encryptMessage } from './e2ee.js'

const encoder = new TextEncoder()

const IMMUTABLE_FIELDS = new Set(['creator'])

const CONFIG_MERGE_WHITELIST = new Set([
  'name', 'encrypted', 'vote_threshold', 'standard_expiry_ms', 'quick_expiry_ms',
  'max_msg_length', 'proposal_cooldown', 'max_proposals', 'ban_list', 'muted_list',
  'proposal_ban_list', 'allow_list', 'message_rate_limit', 'max_local_history',
  'config_version', 'join_requestable'
])

const DEFAULT_CONFIG = {
  name: '',
  encrypted: true,
  vote_threshold: 0.5,
  standard_expiry_ms: 86400000,
  quick_expiry_ms: 3600000,
  max_msg_length: 1 << 20,
  proposal_cooldown: 0,
  max_proposals: 3,
  join_requestable: true,
  ban_list: [],
  muted_list: [],
  proposal_ban_list: [],
  moderators: [],
  allow_list: [],
  creator: '',
  message_rate_limit: { count: 10, window_ms: 10000 },
  max_local_history: 25000,
  config_version: 0
}

const lastMessageIds = new Map()
const recentMessages = []
const knownMessageIds = new Map()

export function getDefaultConfig() { return { ...DEFAULT_CONFIG } }
export function getConfigMergeWhitelist() { return CONFIG_MERGE_WHITELIST }

export function getLastMessageId(roomCode) { return lastMessageIds.get(roomCode) || '0' }
export function setLastMessageId(roomCode, id) { lastMessageIds.set(roomCode, id) }

export function registerMessageId(roomCode, msgId) {
  if (!knownMessageIds.has(roomCode)) knownMessageIds.set(roomCode, new Set())
  knownMessageIds.get(roomCode).add(msgId)
}

export function isKnownMessageId(roomCode, msgId) {
  return knownMessageIds.get(roomCode)?.has(msgId) || false
}

function checkRateLimit(config) {
  const limit = config.message_rate_limit || { count: 10, window_ms: 10000 }
  const now = Date.now()
  const windowStart = now - limit.window_ms
  while (recentMessages.length > 0 && recentMessages[0] < windowStart) recentMessages.shift()
  if (recentMessages.length >= limit.count) throw new Error('Rate limit exceeded. Slow down.')
}

export async function createChatMessage(roomCode, text, configOverride = null) {
  const identity = getIdentity()
  if (!identity) throw new Error('No identity')

  const config = configOverride || (await getConfig(roomCode)) || getDefaultConfig()
  const maxLen = config.max_msg_length || (1 << 20)
  if (text.length > maxLen) throw new Error('Message too long (max ' + maxLen + ' chars)')
  checkRateLimit(config)

  const lastId = getLastMessageId(roomCode)
  const ts = Date.now()

  let content
  let idInput

  if (config.encrypted) {
    const roomKey = await getRoomKey(roomCode)
    if (roomKey) {
      const { ciphertext, iv } = await encryptMessage(roomKey.key, text, roomCode)
      const ctB64 = uint8ToBase64(ciphertext)
      const ivB64 = uint8ToBase64(iv)
      content = { ciphertext: ctB64, iv: ivB64, encrypted: true, keyVersion: roomKey.version }
      idInput = ctB64
    } else {
      throw new Error('Room is encrypted but no E2EE key is available. Wait for key exchange to complete.')
    }
  } else {
    content = { text, encrypted: false }
    idInput = text
  }

  const msg = {
    type: 'chat',
    id: '',
    prev: lastId,
    author: identity.pubkey,
    username: identity.username,
    ts,
    content,
    sig: ''
  }

  msg.id = await sha256(lastId + identity.pubkey + ts + idInput)
  msg.sig = await signMessage(msg, roomCode)
  setLastMessageId(roomCode, msg.id)
  registerMessageId(roomCode, msg.id)
  recentMessages.push(msg.ts)
  await saveMessage(roomCode, msg)
  return msg
}

export async function createSystemMessage(roomCode, event, data = {}) {
  const lastId = getLastMessageId(roomCode)
  const id = await sha256('system' + Date.now() + Array.from(secureRandomBytes(16)).map(b => b.toString(16).padStart(2, '0')).join(''))
  const msg = {
    type: 'system',
    id,
    prev: lastId,
    author: 'system',
    ts: Date.now(),
    content: { event, ...data },
    sig: '',
    _trusted: false
  }
  setLastMessageId(roomCode, id)
  registerMessageId(roomCode, id)
  await saveMessage(roomCode, msg)
  return msg
}

export async function createReadReceipt(roomCode, lastReadId) {
  const identity = getIdentity()
  if (!identity || !lastReadId || lastReadId === '0') return null
  const ts = Date.now()
  const receipt = {
    type: 'read_receipt',
    reader: identity.pubkey,
    username: identity.username,
    lastReadId,
    ts,
    sig: ''
  }
  const data = JSON.stringify({ type: receipt.type, roomCode, reader: receipt.reader, lastReadId: receipt.lastReadId, ts: receipt.ts })
  receipt.sig = await cryptoSign(data)
  return receipt
}

async function signMessage(msg, roomCode) {
  const pk = await getPrivateKey()
  if (!pk) return ''
  // roomCode binds the signature to this room (prevents cross-room replay
  // of captured signed messages in unencrypted rooms).
  const data = JSON.stringify({ type: msg.type, roomCode, id: msg.id, prev: msg.prev, author: msg.author, ts: msg.ts, content: msg.content })
  const sig = await cryptoSign(data)
  return sig
}

export async function loadMessages(roomCode) {
  const msgs = await getMessages(roomCode)
  if (msgs.length > 0) {
    setLastMessageId(roomCode, msgs[msgs.length - 1].id)
    if (!knownMessageIds.has(roomCode)) knownMessageIds.set(roomCode, new Set())
    for (const m of msgs) knownMessageIds.get(roomCode).add(m.id)
  }
  return msgs
}

export async function loadConfig(roomCode) {
  return getConfig(roomCode)
}

export async function updateConfig(roomCode, changes, _authSource) {
  const config = await getConfig(roomCode) || getDefaultConfig()
  for (const [key, value] of Object.entries(changes)) {
    if (IMMUTABLE_FIELDS.has(key)) {
      // Bootstrap exception: creator may be set exactly once, when the
      // stored config has none yet (room creation). Previously creator
      // was silently dropped, leaving every room creator-less — which
      // activated permissive authorization fallbacks elsewhere.
      if (key === 'creator' && !config.creator && typeof value === 'string' && value) {
        config.creator = value
      }
      continue
    }
    if (!CONFIG_MERGE_WHITELIST.has(key)) {
      console.warn('Attempted to set unwhitelisted config key:', key)
      continue
    }
    if (value !== undefined && value !== null && value !== '') {
      config[key] = value
    }
  }
  await saveConfig(roomCode, config)
  return config
}

export async function incrementConfigVersion(roomCode) {
  const config = await getConfig(roomCode) || getDefaultConfig()
  config.config_version = (config.config_version || 0) + 1
  await saveConfig(roomCode, config)
  return config
}

function deepSort(obj) {
  if (Array.isArray(obj)) return obj.map(deepSort).sort((a, b) => {
    const ja = JSON.stringify(a), jb = JSON.stringify(b)
    return ja < jb ? -1 : ja > jb ? 1 : 0
  })
  if (obj !== null && typeof obj === 'object') {
    const sorted = {}
    for (const key of Object.keys(obj).sort()) sorted[key] = deepSort(obj[key])
    return sorted
  }
  return obj
}

export async function computeConfigHash(config) {
  const canonical = JSON.stringify(deepSort(config))
  return sha256(canonical)
}

export async function getMessagesSince(roomCode, sinceTs) {
  const msgs = await getMessages(roomCode, sinceTs)
  return msgs
}
