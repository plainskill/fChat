import { sha256 } from './utils.js'
import { sign as cryptoSign, getPrivateKey, getIdentity } from './identity.js'
import { saveMessage, getMessages, saveConfig, getConfig, saveMessages } from './storage.js'

const DEFAULT_CONFIG = {
  name: '',
  encrypted: false,
  vote_threshold: 0.51,
  standard_expiry_ms: 86400000,
  quick_expiry_ms: 3600000,
  max_msg_length: 10240,
  proposal_cooldown: 300000,
  max_proposals: 3,
  invite_only: false,
  ban_list: [],
  muted_list: [],
  moderators: [],
  allow_list: [],
  creator: '',
  message_rate_limit: { count: 10, window_ms: 10000 }
}

let lastMessageId = '0'
const recentMessages = []

export function getDefaultConfig() { return { ...DEFAULT_CONFIG } }

function checkRateLimit(config) {
  const limit = config.message_rate_limit || { count: 10, window_ms: 10000 }
  const now = Date.now()
  const windowStart = now - limit.window_ms
  while (recentMessages.length > 0 && recentMessages[0] < windowStart) recentMessages.shift()
  if (recentMessages.length >= limit.count) throw new Error('Rate limit exceeded. Slow down.')
}

export async function createChatMessage(roomCode, text) {
  const identity = getIdentity()
  if (!identity) throw new Error('No identity')

  const config = await getConfig(roomCode) || getDefaultConfig()
  if (text.length > config.max_msg_length) throw new Error('Message too long (max ' + config.max_msg_length + ' chars)')
  checkRateLimit(config)

  const ts = Date.now()
  const msg = {
    type: 'chat',
    id: '',
    prev: lastMessageId,
    author: identity.pubkey,
    username: identity.username,
    ts,
    content: { text, encrypted: false },
    sig: ''
  }

  msg.id = await sha256(lastMessageId + identity.pubkey + ts + text)
  msg.sig = await signMessage(msg)
  lastMessageId = msg.id
  recentMessages.push(msg.ts)
  await saveMessage(roomCode, msg)
  return msg
}

export async function createSystemMessage(roomCode, event, data = {}) {
  const id = await sha256('system' + Date.now() + Math.random())
  const msg = {
    type: 'system',
    id,
    prev: lastMessageId,
    author: 'system',
    ts: Date.now(),
    content: { event, ...data },
    sig: ''
  }
  lastMessageId = id
  await saveMessage(roomCode, msg)
  return msg
}

async function signMessage(msg) {
  const pk = await getPrivateKey()
  if (!pk) return ''
  const data = JSON.stringify({ type: msg.type, id: msg.id, prev: msg.prev, author: msg.author, ts: msg.ts, content: msg.content })
  const sig = await cryptoSign(data)
  return sig
}

export async function loadMessages(roomCode) {
  const msgs = await getMessages(roomCode)
  if (msgs.length > 0) lastMessageId = msgs[msgs.length - 1].id
  return msgs
}

export async function loadConfig(roomCode) {
  return getConfig(roomCode)
}

export async function updateConfig(roomCode, changes) {
  const config = await getConfig(roomCode) || getDefaultConfig()
  for (const [key, value] of Object.entries(changes)) {
    if (value !== undefined && value !== null && value !== '') {
      config[key] = value
    }
  }
  await saveConfig(roomCode, config)
  return config
}

export async function getMessagesSince(roomCode, sinceTs) {
  const msgs = await getMessages(roomCode, sinceTs)
  return msgs
}

export function getLastMessageId() { return lastMessageId }
export function setLastMessageId(id) { lastMessageId = id }
