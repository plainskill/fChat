// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 plainskill
import { $, $$, on, normalizeRoomCode, formatRoomCode, generateRoomCode, roomCodeToTopic, debounce, pubKeyShort, sha256, escapeHtml, escapeAttr, isValidPubkeyHex, secureRandomBytes } from './utils.js'
import { showView, showOverlay, hideOverlay, showModal, hideModal, toast, renderRecoveryPhrase, renderImportGrid, getImportWords, renderSidebar, renderRoomHeader, renderRoomStatus, renderMessages, updateReadRails, renderMembers, renderRelays, renderSettingsRecovery, renderAccentPicker, applyAccentColor, autoResizeTextarea, setTheme, confirm, initConfirmHandler, initRoomStatusClickHandlers, dismissBootLoader, openMobileSidebar, closeMobileSidebar, usernameHTML, resetRenderState, detectImageMime, avatarHTML, avatarColor } from './ui.js'
import { createIdentity, restoreIdentity, loadIdentity, getIdentity, updateUsername, getRooms, addRoom, removeRoom, updateRoomLastSeen, getRelays, setRelays, getRelayUsageKey, setRelayUsageKey, clearAllData, sign as identitySign, syncRoomsFromIndexedDB, getTorrentTrackers, setTorrentTrackers, getNostrRelays, setNostrRelays, getNostrOverride, setNostrOverride, getTorrentOverride, setTorrentOverride, getAccentColor, setAccentColor, getStunServers, setStunServers, getStunOverride, setStunOverride, getTurnServers, setTurnServers, getTurnOverride, setTurnOverride, getBubbleMode, setBubbleMode, getImgbbKey, setImgbbKey, getSlinkKey, setSlinkKey, getSlinkUrl, setSlinkUrl, getPingEnabled, setPingEnabled, changeSecretcode, disableSecretcode, enableSecretcode } from './identity.js'
import { isSecretcodeEnabled } from './storage.js'
import { exportBackup, importBackup, peekBackup, restoreBackup, downloadBackup, pickBackupFile } from './backup.js'
import { validateMnemonic, wordsFromInput } from './bip39.js'
import { joinRoom, leaveRoom, broadcast, getPeerCount, getPeerIds, sendToPeer, sendToRelay, sendToRelayRaw, requestRelaySync, connectRelay, disconnectRelay, activeRelay, getConnectionHealth, selfId, currentRoom, connectedPeers } from './network.js'
import * as peerGuard from './peerGuard.js'
import { createChatMessage, createSystemMessage, createReadReceipt, loadMessages, loadConfig, updateConfig, getDefaultConfig, getConfigMergeWhitelist, isKnownMessageId, registerMessageId, incrementConfigVersion, computeConfigHash } from './room.js'
import { createProposal, tallyVotes, dedupeVotes, formatProposalSummary } from './voting.js'
import { saveMessage, saveMessages, addVoteRecord, hasVoted, saveProposal, getActiveProposals, getResolvedProposalIds, saveResolvedProposalId, saveReadReceipt, getReadReceipts, getOwnReadReceipt, pruneMessages, redactProposalPreview, getMessages, getMessageCount } from './storage.js'
import { importPublicJWKFromHex, verify as cryptoVerify } from './crypto.js'
import { getRoomKey, initRoomKey, rotateRoomKey, importRoomKey, clearRoomKeyCache, getOrInitKEMKeyPair, getKEMPublicKeySync, storePeerKEMPublicKey, getPeerKEMPublicKey, clearPeerKEMData, deletePeerKEMPublicKey, getAllPeerKEMPublicKeys, encapsulateRoomKey, decapsulateRoomKey, serializeKeyBundle, deserializeKeyBundle, serializeKEMPublicKey, deserializeKEMPublicKey, decryptMessage, clearAllE2EEData } from './e2ee.js'

let currentRoomCode = null
let currentRoomConfig = null
let currentRoomMessages = []
let pendingMnemonic = null
let pendingUsername = ''
let pendingIdentityStub = null
let proposalSpeed = 'standard'
let markdownReady = false
let markdownInitPromise = null
let markedFn = null
let DOMPurifyFn = null
let knownPeersVersion = 0
const knownPeers = new Map()
const _kpSet = knownPeers.set.bind(knownPeers)
const _kpDelete = knownPeers.delete.bind(knownPeers)
const _kpClear = knownPeers.clear.bind(knownPeers)
knownPeers.set = function(...args) { _kpSet(...args); knownPeersVersion++; return knownPeers }
knownPeers.delete = function(...args) { const r = _kpDelete(...args); if (r) knownPeersVersion++; return r }
knownPeers.clear = function() { _kpClear(); knownPeersVersion++; }
let pendingProposals = []
let pendingJoins = new Map()
let pendingJoinRequests = new Set()
let isApproved = true
let peerPubkeys = new Map()
let joinExpiryTimer = null
let appliedConfigUpdates = new Set()
let seenMessageIds = new Set()
let resolvedProposalIds = new Set()
let readReceipts = new Map()
let lastSentReadId = null
let readReceiptTimer = null
let voteProcessingLock = Promise.resolve()
let enterRoomGeneration = 0
let pendingInviteCode = null

// Serialize proposal application (vote passing on multiple transports /
// duplicate deliveries must not double-apply config changes).
async function withVoteLock(fn) {
  let release
  const mine = new Promise(r => { release = r })
  const prev = voteProcessingLock
  voteProcessingLock = prev.then(() => mine)
  await prev.catch(() => {})
  try { return await fn() } finally { release() }
}

// Relays configured in Settings with no room open are stored under
// 'global'; room entry must merge those with per-room relays (previously
// global relays were saved/displayed but never connected to).
function getRoomRelaysWithGlobal(code) {
  const room = getRelays(code) || []
  const global = getRelays('global') || []
  return [...new Set([...room, ...global])]
}

function isRoomMember(pubkey) {
  if (!pubkey || !currentRoomConfig) return false
  return pubkey === currentRoomConfig.creator || (currentRoomConfig.allow_list || []).includes(pubkey)
}

// Governance state exists only once a creator or allow-list is known;
// before that (fresh join), membership checks cannot be enforced yet.
function governanceEstablished() {
  return !!(currentRoomConfig?.creator || (currentRoomConfig?.allow_list || []).length)
}

function validHttpsUrl(s) {
  if (typeof s !== 'string' || /[\s"'`<>\\()]/.test(s)) return false
  try { return new URL(s).protocol === 'https:' } catch { return false }
}
let configVerified = false
let pendingKeyRotationBundles = null
let p2pConnected = false
let configConsensusResponses = new Map()
let configConsensusTimer = null
let configRetryTimer = null
let memberExpiryTimer = null
let typingTimer = null
const TYPING_TIMEOUT = 3000
const typingPeers = new Map()
let lastTypingBroadcast = 0
const TYPING_BROADCAST_INTERVAL = 800
const MAX_SYNC_MESSAGES = 500
const MAX_KNOWN_PEERS = 500
const MAX_SEEN_MESSAGE_IDS = 10000

// Periodic cleanup to cap unbounded memory growth
setInterval(() => { forgetPeers() }, 30000)

function isBanned(banList, pubkey) {
  return banList.some(b => {
    const pk = typeof b === 'object' ? b.pubkey : b
    if (pk !== pubkey) return false
    if (typeof b === 'object' && b.expires !== null && b.expires !== undefined) return b.expires > Date.now()
    return true
  })
}

function isMuted(mutedList, pubkey) {
  return mutedList.some(b => {
    const pk = typeof b === 'object' ? b.pubkey : b
    if (pk !== pubkey) return false
    if (typeof b === 'object' && b.expires !== null && b.expires !== undefined) return b.expires > Date.now()
    return true
  })
}

function forgetPeers() {
  if (knownPeers.size > MAX_KNOWN_PEERS) {
    let toDelete = knownPeers.size - MAX_KNOWN_PEERS
    for (const key of knownPeers.keys()) {
      knownPeers.delete(key)
      if (--toDelete <= 0) break
    }
  }
  if (peerPubkeys.size > MAX_KNOWN_PEERS) {
    let toDelete = peerPubkeys.size - MAX_KNOWN_PEERS
    for (const key of peerPubkeys.keys()) {
      peerPubkeys.delete(key)
      if (--toDelete <= 0) break
    }
  }
  if (seenMessageIds.size > MAX_SEEN_MESSAGE_IDS) {
    let toDelete = seenMessageIds.size - MAX_SEEN_MESSAGE_IDS
    for (const key of seenMessageIds) {
      seenMessageIds.delete(key)
      if (--toDelete <= 0) break
    }
  }
}

let exportScope = 'light'
let pendingImportData = null
let pendingImportFileData = null

if (typeof window !== 'undefined') {
  window.__fChatClearConfigTimer = () => {
    if (configConsensusTimer) { clearTimeout(configConsensusTimer); configConsensusTimer = null }
    if (configRetryTimer) { clearTimeout(configRetryTimer); configRetryTimer = null }
  }
}
// Receivers must accept what senders may produce: max_msg_length is
// 1MiB of plaintext (plus inline-image base64 + JSON overhead), and sync
// bundles carry many messages. 64KiB silently dropped legitimate traffic.
const MAX_MESSAGE_SIZE = 2 * 1024 * 1024
const MAX_PLAINTEXT_CACHE = 10000
const msgPlaintextCache = new Map()

async function initMarkdown() {
  if (markdownReady) return
  if (markdownInitPromise) return markdownInitPromise

  markdownInitPromise = (async () => {
    try {
      const m = await import('marked')
      markedFn = m.marked || m.default || m.parse
      if (markedFn && typeof markedFn.setOptions === 'function') {
        try { markedFn.setOptions({ breaks: true, gfm: true }) } catch {}
      }
    } catch (e) {
      console.warn('Marked loading failed:', e)
    }
    try {
      const d = await import('dompurify')
      DOMPurifyFn = d.default || d
    } catch (e) {
      console.warn('DOMPurify loading failed:', e)
    }
    if (markedFn) markdownReady = true
  })()

  await markdownInitPromise
  msgPlaintextCache.clear()
  if (currentRoomCode) refreshMessageList()
}

function highlightMentions(text) {
  const me = getIdentity()
  const patterns = []

  // @room — word-boundary terminated so @roommate doesn't match
  patterns.push({ re: '@room\\b', type: 'room' })

  // All known usernames (only unique ones — duplicates are ambiguous)
  if (knownPeers) {
    const freq = new Map()
    for (const peer of knownPeers.values()) {
      if (!peer?.username) continue
      const lower = peer.username.toLowerCase()
      freq.set(lower, (freq.get(lower) || 0) + 1)
    }
    for (const [pubkey, peer] of knownPeers) {
      if (!peer?.username) continue
      const lower = peer.username.toLowerCase()
      if (freq.get(lower) > 1) continue  // skip ambiguous usernames
      const escaped = peer.username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      patterns.push({
        re: `@${escaped}\\b`,
        type: 'user',
        username: peer.username,
        pubkey,
        isSelf: me && pubkey === me.pubkey
      })
    }
  }

  // Full and short pubkeys for all known peers (full first to win on overlap)
  if (knownPeers) {
    for (const [pubkey] of knownPeers) {
      if (pubkey) {
        patterns.push({
          re: '\\b' + pubkey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b',
          type: 'key',
          pubkey,
          isSelf: me && pubkey === me.pubkey,
          action: 'copy-username'
        })
      }
      const short = pubKeyShort(pubkey)
      if (!short) continue
      // Escape regex-special chars.  The short pubkey format is
      // @XXXX…YYYY (hex chars only), so this is a no-op on current
      // data — kept as defense-in-depth if the format ever changes.
      const escapedShort = short.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      // Replace the literal ellipsis with an alternation that matches
      // both the Unicode ellipsis (…) and three dots (...), since users
      // who manually type a short pubkey will use periods.
      const shortRe = escapedShort.replace('…', '(?:…|\\.\\.\\.)') + '\\b'
      patterns.push({
        re: shortRe,
        type: 'key',
        pubkey,
        isSelf: me && pubkey === me.pubkey
      })
    }
  }

  if (patterns.length === 0) return text

  // Longer patterns first so short pubkeys beat partial username matches
  patterns.sort((a, b) => b.re.length - a.re.length)

  const re = new RegExp(patterns.map(p => `(${p.re})`).join('|'), 'gi')
  return text.replace(re, (...args) => {
    const match = args[0]
    for (let i = 0; i < patterns.length; i++) {
      if (args[i + 1] !== undefined) {
        const p = patterns[i]
        let html = '<span class="mention'
        if (p.isSelf || p.type === 'room') html += ' mention-self'
        html += '"'
        if (p.type === 'room') html += ' data-mention="room"'
        else if (p.type === 'user') html += ` data-mention="user" data-pubkey="${escapeAttr(p.pubkey)}"`
        else if (p.type === 'key') {
          html += ` data-mention="key" data-pubkey="${escapeAttr(p.pubkey)}"`
          if (p.action === 'copy-username') html += ' data-action="copy-username"'
        }
        html += `>${escapeHtml(match)}</span>`
        return html
      }
    }
    return match
  })
}

function highlightMentionsInHtml(html) {
  if (!html || typeof document === 'undefined') return html
  try {
    const el = document.createElement('div')
    el.innerHTML = html
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => {
        const parent = node.parentElement
        if (!parent) return NodeFilter.FILTER_REJECT
        if (parent.closest('pre, code, .mention')) return NodeFilter.FILTER_REJECT
        return NodeFilter.FILTER_ACCEPT
      }
    })
    const nodes = []
    let node
    while ((node = walker.nextNode()) !== null) nodes.push(node)
    for (const n of nodes) {
      const highlighted = highlightMentions(n.textContent)
      if (highlighted === n.textContent) continue
      const wrapper = document.createElement('span')
      wrapper.innerHTML = highlighted
      while (wrapper.firstChild) {
        n.parentNode.insertBefore(wrapper.firstChild, n)
      }
      n.remove()
    }
    return el.innerHTML
  } catch (e) {
    console.warn('Mention highlighting failed:', e)
    return html
  }
}

async function renderMarkdown(text) {
  try {
    text = text.replace(/```[ ]?fchat-base64-img\n([\s\S]*?)```/g, (_, b64) => {
      const data = b64.replace(/\s/g, '')
      const mime = detectImageMime(data)
      return `![image](data:${mime};base64,${data})`
    })
  } catch {}

  if (!markdownReady && markdownInitPromise) {
    try { await markdownInitPromise } catch {}
  }

  if (!markdownReady || !markedFn) {
    console.warn('Markdown not ready; falling back to plain text rendering')
    return null
  }

  try {
    const opts = { breaks: true, gfm: true }
    const html = typeof markedFn.parse === 'function' ? markedFn.parse(text, opts) : markedFn(text, opts)
    if (DOMPurifyFn && typeof DOMPurifyFn.sanitize === 'function') {
      return DOMPurifyFn.sanitize(html)
    }
    console.warn('DOMPurify not available; falling back to plain text rendering')
    return null
  } catch (e) {
    console.warn('Markdown render failed:', e)
    return null
  }
}

function resizeImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const img = new Image()
      img.onload = () => {
        const MAX = 800
        let w = img.width, h = img.height
        if (w > MAX || h > MAX) {
          const ratio = Math.min(MAX / w, MAX / h)
          w = Math.round(w * ratio)
          h = Math.round(h * ratio)
        }
        const canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        const ctx = canvas.getContext('2d')
        ctx.drawImage(img, 0, 0, w, h)
        canvas.toBlob(blob => {
          if (!blob) return reject(new Error('Canvas export failed'))
          resolve(blob)
        }, 'image/jpeg', 0.7)
      }
      img.onerror = () => reject(new Error('Failed to load image'))
      img.src = reader.result
    }
    reader.onerror = () => reject(new Error('Failed to read file'))
    reader.readAsDataURL(file)
  })
}

function resizeImageAggressive(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const img = new Image()
      img.onload = () => {
        const MAX = 400
        let w = img.width, h = img.height
        if (w > MAX || h > MAX) {
          const ratio = Math.min(MAX / w, MAX / h)
          w = Math.round(w * ratio)
          h = Math.round(h * ratio)
        }
        const canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        const ctx = canvas.getContext('2d')
        ctx.drawImage(img, 0, 0, w, h)
        canvas.toBlob(blob => {
          if (!blob) return reject(new Error('Canvas export failed'))
          resolve(blob)
        }, 'image/jpeg', 0.4)
      }
      img.onerror = () => reject(new Error('Failed to load image'))
      img.src = reader.result
    }
    reader.onerror = () => reject(new Error('Failed to read file'))
    reader.readAsDataURL(file)
  })
}

function getRelayUploadUrl() {
  if (!activeRelay || activeRelay.readyState !== WebSocket.OPEN) return null
  try {
    const url = new URL(activeRelay.url)
    return url.origin + '/upload'
  } catch {
    return null
  }
}

function getRelayUploadUsageKey() {
  if (!activeRelay || activeRelay.readyState !== WebSocket.OPEN) return ''
  try {
    const wsOrigin = new URL(activeRelay.url).origin
    const relays = getRoomRelaysWithGlobal(currentRoomCode)
    for (const url of relays) {
      try {
        if (new URL(url).origin === wsOrigin) {
          return getRelayUsageKey(url) || ''
        }
      } catch {}
    }
  } catch {}
  return ''
}

async function handleImageFile(file) {
  const encrypted = currentRoomConfig?.encrypted
  const imgbbKey = getImgbbKey()
  const slinkKey = getSlinkKey()
  const relayUrl = getRelayUploadUrl()

  let choice = 'external'
  if (encrypted) {
    // Always ask in encrypted rooms — including when only public
    // fallbacks (dlvr.sh/0x0.st via corsproxy.io) would be used, which
    // previously uploaded silently with no prompt at all.
    choice = await new Promise(resolve => {
      const dests = []
      if (relayUrl) dests.push('your relay')
      if (slinkKey) dests.push(getSlinkUrl())
      if (imgbbKey) dests.push('imgbb.com')
      dests.push('public hosts (dlvr.sh / 0x0.st via corsproxy.io)')
      $('#upload-choice-title').textContent = 'Upload Image'
      $('#upload-choice-msg').textContent = 'This room is end-to-end encrypted. External upload sends the image UNENCRYPTED to: ' + dests.join(', ') + '. It may become publicly accessible. Choose Inline to keep it encrypted inside the room.'
      const done = (v) => { document.removeEventListener('fchat:modal-dismissed', onDismiss); resolve(v) }
      const onDismiss = (e) => { if (e.detail === 'upload-choice') done('inline') }
      document.addEventListener('fchat:modal-dismissed', onDismiss)
      showModal('upload-choice')
      $('#btn-upload-external').onclick = () => { hideModal('upload-choice'); done('external') }
      $('#btn-upload-inline').onclick = () => { hideModal('upload-choice'); done('inline') }
    })
  }

  if (choice === 'inline') {
    const blob = await resizeImageAggressive(file)
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result)
      reader.onerror = () => reject(new Error('Failed to read file'))
      reader.readAsDataURL(blob)
    })
    const b64 = dataUrl.replace(/^data:image\/[^;]+;base64,/, '')
    const maxLen = currentRoomConfig?.max_msg_length || (1 << 20)
    if (b64.length + 200 > maxLen) {
      toast('Image too large even after compression (' + Math.round(b64.length / 1024) + 'KB).', 'error')
      return
    }
    insertImageBlock(b64)
    return
  }

  const uploads = []
  if (relayUrl) uploads.push(async () => {
    const blob = await resizeImage(file)
    const f = new FormData(); f.append('file', blob, file.name || 'image.jpg')
    const usageKey = getRelayUploadUsageKey()
    const headers = usageKey ? { 'X-Usage-Key': usageKey } : {}
    const resp = await fetch(relayUrl, { method: 'POST', body: f, headers })
    if (!resp.ok) throw new Error('relay')
    const url = (await resp.text()).trim()
    if (!validHttpsUrl(url)) throw new Error('bad url')
    return url
  })
  if (slinkKey) uploads.push(async () => {
    const f = new FormData(); f.append('file', file, file.name || 'image.jpg')
    const headers = { 'X-Slink-Url': getSlinkUrl(), 'X-Slink-Key': slinkKey }
    if (relayUrl) {
      const usageKey = getRelayUploadUsageKey()
      if (usageKey) headers['X-Usage-Key'] = usageKey
      const resp = await fetch(relayUrl, { method: 'POST', body: f, headers })
      if (!resp.ok) throw new Error('slink relay ' + resp.status)
      const url = (await resp.text()).trim()
      if (!validHttpsUrl(url)) throw new Error('bad slink url')
      return { slink: true, url }
    }
    // No relay: direct browser upload (requires CORS on the Slink instance).
    const fd = new FormData(); fd.append('image', file, file.name || 'image.jpg')
    const resp = await fetch(getSlinkUrl() + '/api/external/upload', { method: 'POST', body: fd, headers: { 'Authorization': 'Bearer ' + slinkKey } })
    if (!resp.ok) throw new Error('slink ' + resp.status)
    const json = await resp.json()
    if (!json.url) throw new Error('no url')
    const url = json.url.startsWith('http') ? json.url : getSlinkUrl() + '/' + json.url.replace(/^\/+/, '')
    if (!validHttpsUrl(url)) throw new Error('bad slink url')
    return { slink: true, url }
  })
  if (imgbbKey) uploads.push(async () => {
    const f = new FormData(); f.append('image', file, file.name)
    const resp = await fetch('https://api.imgbb.com/1/upload?key=' + imgbbKey, { method: 'POST', body: f })
    if (!resp.ok) throw new Error('imgbb')
    const json = await resp.json()
    if (!validHttpsUrl(json.data?.url)) throw new Error('no url')
    return json.data.url
  })
  uploads.push(async () => {
    const blob = await resizeImage(file)
    const f = new FormData(); f.append('file', blob, file.name || 'image.jpg')
    const resp = await fetch('https://corsproxy.io/?url=' + encodeURIComponent('https://dlvr.sh/api/upload'), { method: 'POST', body: f })
    if (!resp.ok) throw new Error('dlvr')
    const json = await resp.json()
    if (!validHttpsUrl(json.url)) throw new Error('no url')
    return json.url
  })
  uploads.push(async () => {
    const blob = await resizeImage(file)
    const f = new FormData(); f.append('file', blob, file.name || 'image.jpg')
    const resp = await fetch('https://corsproxy.io/?url=' + encodeURIComponent('https://0x0.st'), { method: 'POST', body: f })
    if (!resp.ok) throw new Error('0x0')
    const url = (await resp.text()).trim()
    if (!validHttpsUrl(url)) throw new Error('bad url')
    return url
  })

  let lastUploadErr = ''
  for (const upload of uploads) {
    try {
      const result = await upload()
      // Slink returns a share-page URL (HTML), not a direct image; insert as a link.
      if (result && result.slink) insertTextAtCursor('\n[' + (file.name || 'image') + '](' + result.url + ')\n')
      else insertImageMarkdown(typeof result === 'string' ? result : result?.url)
      return
    } catch (e) { lastUploadErr = e?.message || 'error' }
  }

  let blob
  try { blob = await resizeImage(file) } catch (err) {
    toast('Image failed: ' + err.message, 'error')
    return
  }
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(new Error('Failed to read file'))
    reader.readAsDataURL(blob)
  })
  const b64 = dataUrl.replace(/^data:image\/[^;]+;base64,/, '')
  const maxLen = currentRoomConfig?.max_msg_length || (1 << 20)
  if (b64.length + 200 > maxLen) {
    toast('Image too large (' + Math.round(b64.length / 1024) + 'KB). ' + (lastUploadErr ? 'Uploads failed (' + lastUploadErr + ').' : (!imgbbKey && !slinkKey ? 'Set an image host API key in Settings for direct uploads.' : '')), 'error')
    return
  }
  insertImageBlock(b64)
}

async function handleFileUpload(file) {
  if (file.type.startsWith('image/')) return handleImageFile(file)
  const slinkKey = getSlinkKey()
  const relayUrl = getRelayUploadUrl()

  if (currentRoomConfig?.encrypted) {
    const dests = []
    if (relayUrl) dests.push('your relay')
    if (slinkKey) dests.push(getSlinkUrl())
    dests.push('public hosts (dlvr.sh / 0x0.st via corsproxy.io)')
    const ok = await confirm('Upload file outside the encrypted room?',
      'This file will be uploaded UNENCRYPTED to: ' + dests.join(', ') + '. It may become publicly accessible to anyone with the link. Only continue if you intend to share it outside this encrypted room.')
    if (!ok) { toast('Upload cancelled', 'info'); return }
  }

  const uploads = []
  if (slinkKey && relayUrl) uploads.push(async () => {
    const f = new FormData(); f.append('file', file, file.name || 'file')
    const headers = { 'X-Slink-Url': getSlinkUrl(), 'X-Slink-Key': slinkKey }
    const usageKey = getRelayUploadUsageKey()
    if (usageKey) headers['X-Usage-Key'] = usageKey
    const resp = await fetch(relayUrl, { method: 'POST', body: f, headers })
    if (!resp.ok) throw new Error('slink relay ' + resp.status)
    const url = (await resp.text()).trim()
    if (!validHttpsUrl(url)) throw new Error('bad slink url')
    return url
  })
  if (relayUrl) uploads.push(async () => {
    const f = new FormData(); f.append('file', file, file.name)
    const usageKey = getRelayUploadUsageKey()
    const headers = usageKey ? { 'X-Usage-Key': usageKey } : {}
    const resp = await fetch(relayUrl, { method: 'POST', body: f, headers })
    if (!resp.ok) throw new Error('relay ' + resp.status)
    const url = (await resp.text()).trim()
    if (!validHttpsUrl(url)) throw new Error('bad url')
    return url
  })
  uploads.push(async () => {
    const f = new FormData(); f.append('file', file, file.name)
    const resp = await fetch('https://corsproxy.io/?url=' + encodeURIComponent('https://dlvr.sh/api/upload'), { method: 'POST', body: f })
    if (!resp.ok) throw new Error('dlvr')
    const json = await resp.json()
    if (!validHttpsUrl(json.url)) throw new Error('no url')
    return json.url
  })
  uploads.push(async () => {
    const f = new FormData(); f.append('file', file, file.name)
    const resp = await fetch('https://corsproxy.io/?url=' + encodeURIComponent('https://0x0.st'), { method: 'POST', body: f })
    if (!resp.ok) throw new Error('0x0')
    const url = (await resp.text()).trim()
    if (!validHttpsUrl(url)) throw new Error('bad url')
    return url
  })

  let lastUploadErr = ''
  for (const upload of uploads) {
    try {
      const url = await upload()
      insertTextAtCursor('\n[' + file.name + '](' + url + ')\n')
      toast('File uploaded', 'success')
      return
    } catch (e) { lastUploadErr = e?.message || 'error' }
  }
  toast('Upload failed. All hosts unreachable' + (lastUploadErr ? ' (' + lastUploadErr + ')' : '') + '. Connect a relay for more reliable file uploads.', 'error')
}

function insertImageMarkdown(url) {
  insertTextAtCursor('\n![image](' + url + ')\n')
}

function insertImageBlock(b64) {
  insertTextAtCursor('\n``` fchat-base64-img\n' + b64 + '\n```\n')
}

function insertTextAtCursor(text) {
  const input = document.getElementById('input-message')
  if (!input) return
  const pos = input.selectionStart
  const before = input.value.slice(0, pos)
  const after = input.value.slice(pos)
  input.value = before + text + after
  input.selectionStart = input.selectionEnd = pos + text.length
  input.dispatchEvent(new Event('input'))
  input.focus()
}



async function renderChatHtml(text) {
  const html = await renderMarkdown(text)
  return html ? highlightMentionsInHtml(html) : null
}

async function enrichMessagesWithPlaintext(msgs) {
  if (!currentRoomCode) return msgs
  if (!msgs.length) return msgs
  const config = currentRoomConfig
  const roomKey = config?.encrypted ? await getRoomKey(currentRoomCode) : null
  const enriched = []
  for (const m of msgs) {
    const cacheKey = m.id + ':' + (m.content?.keyVersion || '') + ':' + knownPeersVersion
    if (msgPlaintextCache.has(cacheKey)) {
      const cached = msgPlaintextCache.get(cacheKey)
      enriched.push({ ...m, _plaintext: cached._plaintext, _html: cached._html })
      continue
    }

    if (m.type !== 'chat') {
      enriched.push(m)
      continue
    }

    if (!config?.encrypted) {
      const html = await renderChatHtml(m.content?.text || '')
      enriched.push({ ...m, _plaintext: m.content?.text || '', _html: html })
      msgPlaintextCache.set(cacheKey, { _plaintext: m.content?.text || '', _html: html })
      continue
    }

    if (m.content?.encrypted) {
      const specificKey = await getRoomKey(currentRoomCode, m.content.keyVersion).catch(() => null)
      const effectiveKey = specificKey || roomKey
      if (!effectiveKey) {
        enriched.push({ ...m, _plaintext: '[Encrypted — key not available]', _html: '[Encrypted — key not available]' })
        continue
      }
      let plaintext
      try {
        const ct = atob(m.content.ciphertext)
        const ctBytes = new Uint8Array(ct.length)
        for (let i = 0; i < ct.length; i++) ctBytes[i] = ct.charCodeAt(i)
        const iv = atob(m.content.iv)
        const ivBytes = new Uint8Array(iv.length)
        for (let i = 0; i < iv.length; i++) ivBytes[i] = iv.charCodeAt(i)
        plaintext = await decryptMessage(effectiveKey.key, ctBytes, ivBytes, currentRoomCode)
      } catch {
        plaintext = '[Encrypted — decryption failed]'
      }
      const html = await renderChatHtml(plaintext)
      enriched.push({ ...m, _plaintext: plaintext, _html: html })
      msgPlaintextCache.set(cacheKey, { _plaintext: plaintext, _html: html })
      if (msgPlaintextCache.size > MAX_PLAINTEXT_CACHE) {
        const firstKey = msgPlaintextCache.keys().next().value
        msgPlaintextCache.delete(firstKey)
      }
      continue
    }

    const html = await renderChatHtml(m.content?.text || '')
    enriched.push({ ...m, _plaintext: m.content?.text || '', _html: html })
    msgPlaintextCache.set(cacheKey, { _plaintext: m.content?.text || '', _html: html })
  }
  return enriched
}

async function buildKeyRotationBundles(roomKeyResult) {
  const bundles = []
  if (!roomKeyResult) return bundles
  const allowList = currentRoomConfig?.allow_list || []
  const creator = currentRoomConfig?.creator
  const allKEMKeys = getAllPeerKEMPublicKeys()
  const targetedPubkeys = new Set()
  for (const [peerId, kemPubKey] of allKEMKeys.entries()) {
    const peerPubkey = peerPubkeys.get(peerId)
    if (!peerPubkey) continue
    if (!allowList.includes(peerPubkey) && peerPubkey !== creator) continue
    if (targetedPubkeys.has(peerPubkey)) continue
    targetedPubkeys.add(peerPubkey)
    try {
      const bundle = await encapsulateRoomKey(roomKeyResult.rawKey, kemPubKey, currentRoomCode)
      bundles.push({ targetPubkey: peerPubkey, peerId, bundle: serializeKeyBundle(bundle), keyVersion: roomKeyResult.version })
    } catch {}
  }
  const identity = getIdentity()
  if (identity?.pubkey && !targetedPubkeys.has(identity.pubkey)) {
    try {
      const kemKeyPair = await getOrInitKEMKeyPair(currentRoomCode)
      const selfBundle = await encapsulateRoomKey(roomKeyResult.rawKey, kemKeyPair.publicKey, currentRoomCode)
      bundles.push({ targetPubkey: identity.pubkey, peerId: 'self', bundle: serializeKeyBundle(selfBundle), keyVersion: roomKeyResult.version })
    } catch {}
  }
  return bundles
}

async function broadcastKeyRotation(bundles) {
  const identity = getIdentity()
  if (!identity) return
  for (const { peerId, bundle, targetPubkey, keyVersion } of bundles) {
    if (targetPubkey === identity.pubkey || peerId === 'self') continue
    const bundleHash = await sha256(JSON.stringify(bundle))
    const kv = keyVersion || currentRoomConfig?.config_version || 0
    const signData = JSON.stringify({ type: 'key_rotation', roomCode: currentRoomCode, keyVersion: kv, bundleHash })
    try {
      const sig = await identitySign(signData)
      sendToPeer(peerId, {
        type: 'key_rotation',
        roomCode: currentRoomCode,
        roomKeyBundle: bundle,
        keyVersion: kv,
        from: identity.pubkey,
        sig
      })
    } catch {}
  }
}

async function boot() {
  initConfirmHandler()
  initRoomStatusClickHandlers()

  const theme = localStorage.getItem('fchat_theme') || 'system'
  setTheme(theme)
  
  const accent = getAccentColor()
  applyAccentColor(accent)

  if (getBubbleMode()) {
    document.getElementById('message-area')?.classList.add('bubble-mode')
    const flatBtn = document.getElementById('btn-bubble-flat')
    const bubBtn = document.getElementById('btn-bubble-bubbles')
    if (flatBtn) flatBtn.classList.remove('active')
    if (bubBtn) bubBtn.classList.add('active')
  }

  const identity = await loadIdentity()
  if (identity) {
    if (identity._needsSecretcode) {
      pendingIdentityStub = identity
      showOverlay('secretcode')
      dismissBootLoader()
      wireEvents()
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          $('#input-unlock-secretcode')?.focus()
        })
      })
      return
    }
    await syncRoomsFromIndexedDB()
    renderSidebar(identity, getRooms())
    showView('room')
    showOverlay(null)
    showEmptyState(true)
  } else {
    showOverlay('welcome')
  }
  dismissBootLoader()

  wireEvents()
  initMarkdown()
}

function updateApprovalOverlay() {
  const title = document.querySelector('#approval-overlay [data-role="approval-title"]')
  const hint = document.querySelector('#approval-overlay [data-role="approval-hint"]')
  if (!title || !hint) return
  if (!p2pConnected) {
    title.textContent = 'Connecting to Network'
    hint.textContent = 'Establishing P2P connection...'
  } else if (getPeerCount() === 0) {
    title.textContent = 'Searching for Peers'
    hint.textContent = 'Connected to network. Looking for room members...'
  } else {
    title.textContent = 'Waiting for Approval'
    hint.textContent = 'Room members are voting on your join request.'
  }
}

function showConnectionError() {
  const title = document.querySelector('#approval-overlay [data-role="approval-title"]')
  const hint = document.querySelector('#approval-overlay [data-role="approval-hint"]')
  if (!title || !hint) return
  title.textContent = 'Connection Failed'
  hint.textContent = 'Could not connect to the P2P network. Check your internet connection and try again.'
}

function showEmptyState(show) {
  const el = $('#content-empty')
  const roomContent = $('#room-content')
  if (window.innerWidth <= 900 && show) {
    if (el) el.style.display = 'none'
    if (roomContent) roomContent.style.display = 'none'
    openMobileSidebar()
    return
  }
  if (el) el.style.display = show ? 'flex' : 'none'
  if (roomContent) roomContent.style.display = show ? 'none' : 'flex'
}

function showHome() {
  const identity = getIdentity()
  if (!identity) return
  renderSidebar(identity, getRooms())
  showView('room')
  hideOverlay()
  currentRoomCode = null
  currentRoomConfig = null
  typingPeers.clear()
  if (typingTimer) { clearTimeout(typingTimer); typingTimer = null }
  renderTypingIndicator()
  showEmptyState(true)
}

function renderTypingIndicator() {
  const el = $('#typing-indicator')
  if (!el) return
  const now = Date.now()
  const active = []
  for (const [pubkey, data] of typingPeers) {
    if (now - data.ts < TYPING_TIMEOUT) active.push({ pubkey, username: data.username || pubKeyShort(pubkey) })
  }
  if (active.length === 0) {
    el.style.display = 'none'
    el.innerHTML = ''
    return
  }
  const MAX_AVATARS = 3
  const shown = active.slice(0, MAX_AVATARS)
  const extra = active.length - shown.length
  const allPubkeys = active.map(a => a.pubkey).join(',')
  const avatarHTMLStr = shown.map(a => `<div class="msg-read-avatar" data-read-all-pubkeys="${escapeHtml(allPubkeys)}" style="background:${avatarColor(a.pubkey)}">${escapeHtml((a.username[0] || '?').toUpperCase())}</div>`).join('')
  const extraHTML = extra > 0 ? `<div class="typing-more" data-read-all-pubkeys="${escapeHtml(allPubkeys)}">+${extra}</div>` : ''
  const label = active.length === 1
    ? `<b>${escapeHtml(active[0].username)}</b> is typing`
    : `${active.length} people are typing`
  el.innerHTML = `<span class="typing-dots"><i></i><i></i><i></i></span><span class="typing-avatars">${avatarHTMLStr}${extraHTML}</span><span class="typing-label">${label}</span>`
  el.style.display = 'flex'
}

function syncRoomNameToRoomList(code, name) {
  if (!code || !name) return
  const rooms = getRooms()
  const room = rooms.find(r => r.code === code)
  if (room && room.name !== name) {
    room.name = name
    localStorage.setItem('fchat_rooms', JSON.stringify(rooms))
  }
}

async function refreshRoomStatus(overrides) {
  if (!currentRoomCode) return
  const memberCount = getApprovedMemberCount()
  let e2eeReady = false
  if (currentRoomConfig?.encrypted) {
    e2eeReady = !!(await getRoomKey(currentRoomCode))
  }
  renderRoomStatus({
    memberCount,
    voteThreshold: currentRoomConfig?.vote_threshold || 0.51,
    encrypted: currentRoomConfig?.encrypted || false,
    e2eeReady,
    relayConnected: false,
    configVerified,
    ...overrides
  })
  const emptyEl = $('#room-empty')
  if (emptyEl) emptyEl.style.display = memberCount <= 1 ? '' : 'none'
}

function renderP2PStatus() {
  const content = $('#p2p-status-content')
  if (!content) return
  const health = getConnectionHealth()
  const relayOk = activeRelay && activeRelay.readyState === WebSocket.OPEN
  const peers = [...connectedPeers.entries()].map(([id, info]) => {
    const age = Math.max(0, Math.round((Date.now() - info.joinedAt) / 1000))
    const ageText = age < 60 ? `${age}s` : `${Math.floor(age / 60)}m ${age % 60}s`
    return `<div class="peer-item"><span>${pubKeyShort(id)}</span><span class="peer-via">${info.via || 'p2p'} · ${ageText}</span></div>`
  }).join('') || '<div class="peer-item" style="color:var(--text-muted);font-style:italic">No peers connected</div>'
  content.innerHTML = `
    <div class="status-row"><span class="status-label">Self ID</span><span class="status-value">${selfId ? pubKeyShort(selfId) : '—'}</span></div>
    <div class="status-row"><span class="status-label">Room</span><span class="status-value">${currentRoom || '—'}</span></div>
    <div class="status-row"><span class="status-label">Peers</span><span class="status-value">${health.peerCount}</span></div>
    <div class="status-row" style="margin-top:4px">
      <span class="status-label">Signaling</span>
      <span class="status-value" style="display:flex;gap:4px">
        <span class="status-badge ${health.hasNostr ? 'on' : 'off'}">nostr</span>
        <span class="status-badge ${health.hasTorrent ? 'on' : 'off'}">torrent</span>
        <span class="status-badge ${relayOk ? 'on' : 'off'}">relay</span>
      </span>
    </div>
    <div class="peer-list">${peers}</div>
  `
}

function updateP2PStatusBtn() {
  const btn = $('#btn-p2p-status')
  if (!btn) return
  btn.classList.toggle('connected', connectedPeers.size > 0)
}

function renderConfigDebug() {
  const body = $('#config-debug-body')
  const state = $('#config-debug-state')
  if (!body || !state) return
  const json = currentRoomConfig ? JSON.stringify(currentRoomConfig, null, 2) : 'No config loaded'
  body.textContent = json
  if (configVerified) {
    state.textContent = '\u2713 Verified'
    state.style.color = 'var(--success)'
    state.style.borderColor = 'var(--success-muted)'
    state.style.background = 'var(--success-bg)'
  } else {
    state.textContent = '\u26A0 Unverified'
    state.style.color = 'var(--warning)'
    state.style.borderColor = 'var(--warning-muted)'
    state.style.background = 'var(--warning-bg)'
  }
}

let p2pStatusTimer = null
function startP2PStatusRefresh() {
  stopP2PStatusRefresh()
  p2pStatusTimer = setInterval(() => {
    updateP2PStatusBtn()
    if ($('#p2p-status-panel')?.classList.contains('open')) renderP2PStatus()
  }, 3000)
}
function stopP2PStatusRefresh() {
  if (p2pStatusTimer) { clearInterval(p2pStatusTimer); p2pStatusTimer = null }
}
startP2PStatusRefresh()

async function refreshMessageList() {
  if (!currentRoomCode) return
  const msgs = await loadMessages(currentRoomCode)
  const identity = getIdentity()
  const enriched = await enrichMessagesWithPlaintext(msgs)
  currentRoomMessages = enriched
  renderMessages(enriched, identity, readReceipts, knownPeers)
  scheduleReadObserver()
}

async function appendSingleMessage(msg) {
  if (!currentRoomCode) return
  if (seenMessageIds.has(msg.id)) return
  seenMessageIds.add(msg.id)
  registerMessageId(currentRoomCode, msg.id)
  await saveMessage(currentRoomCode, msg)
  if (msg.author && msg.username) {
    knownPeers.set(msg.author, { pubkey: msg.author, username: msg.username })
  }
  const enrichedArr = await enrichMessagesWithPlaintext([msg])
  const enriched = enrichedArr[0]
  if (!enriched) return
  currentRoomMessages.push(enriched)
  const identity = getIdentity()
  renderMessages([enriched], identity, readReceipts, knownPeers, true)
  scheduleReadObserver()
}

function scheduleReadObserver() {
  if (readReceiptTimer) clearTimeout(readReceiptTimer)
  readReceiptTimer = setTimeout(() => {
    updateVisibleReadPosition()
    setupReadScrollListener()
  }, 300)
}

let readScrollListener = null

function setupReadScrollListener() {
  const area = $('#message-area')
  if (!area) return
  if (readScrollListener) {
    area.removeEventListener('scroll', readScrollListener)
  }
  readScrollListener = debounce(() => { if (!document.hidden) updateVisibleReadPosition() }, 200)
  area.addEventListener('scroll', readScrollListener)
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) updateVisibleReadPosition()
})

function updateVisibleReadPosition() {
  if (document.hidden) return
  const area = $('#message-area')
  if (!area) return
  const chatMessages = area.querySelectorAll('.message[data-id]')
  let maxVisibleId = null
  const areaRect = area.getBoundingClientRect()
  for (const el of chatMessages) {
    const rect = el.getBoundingClientRect()
    if (rect.top <= areaRect.bottom && rect.bottom >= areaRect.top) {
      maxVisibleId = el.dataset.id
    }
  }
  if (maxVisibleId) sendReadReceipt(maxVisibleId)
}

let readReceiptSendTimer = null

function sendReadReceipt(lastReadId) {
  if (!currentRoomCode || !isApproved || !lastReadId) return
  if (lastReadId === lastSentReadId) return
  const identity = getIdentity()
  if (!identity) return
  if (readReceiptSendTimer) clearTimeout(readReceiptSendTimer)
  readReceiptSendTimer = setTimeout(async () => {
    if (lastReadId === lastSentReadId) return
    try {
      const receipt = await createReadReceipt(currentRoomCode, lastReadId)
      if (!receipt) return
      lastSentReadId = lastReadId
      readReceipts.set(identity.pubkey, { lastReadId, ts: receipt.ts, username: identity.username })
      await saveReadReceipt(currentRoomCode, { reader: identity.pubkey, username: identity.username, lastReadId, ts: receipt.ts })
      broadcast({ ...receipt, roomCode: currentRoomCode })
      sendToRelayRaw({ ...receipt, roomCode: currentRoomCode })
    } catch {}
  }, 500)
}

async function enterRoom(code) {
  const gen = ++enterRoomGeneration
  const stale = () => gen !== enterRoomGeneration
  const msgArea = $('#message-area')
  if (msgArea) {
    const empty = $('#room-empty')
    msgArea.innerHTML = ''
    if (empty) msgArea.appendChild(empty)
  }
  resetRenderState()
  currentRoomCode = normalizeRoomCode(code)
  peerGuard.reset()
  showEmptyState(false)
  if (readReceiptTimer) { clearTimeout(readReceiptTimer); readReceiptTimer = null }
  if (readReceiptSendTimer) { clearTimeout(readReceiptSendTimer); readReceiptSendTimer = null }
  const area = $('#message-area')
  if (area && readScrollListener) area.removeEventListener('scroll', readScrollListener)
  readScrollListener = null
  const topic = await roomCodeToTopic(currentRoomCode)
  if (stale()) return

  const msgs = await loadMessages(currentRoomCode)
  seenMessageIds.clear()
  msgs.forEach(m => seenMessageIds.add(m.id))
  readReceipts.clear()
  lastSentReadId = null
  const storedReceipts = await getReadReceipts(currentRoomCode)
  for (const r of storedReceipts) {
    readReceipts.set(r.reader, { lastReadId: r.lastReadId, ts: r.ts, username: r.username || null })
  }
  let config = await loadConfig(currentRoomCode)
  if (stale()) return
  config = config || getDefaultConfig()
  currentRoomConfig = config

  const keepCount = currentRoomConfig?.max_local_history || 25000
  const msgCount = await getMessageCount(currentRoomCode)
  if (msgCount > keepCount) {
    pruneMessages(currentRoomCode, keepCount).catch(() => {})
  }
  if (config.name) syncRoomNameToRoomList(currentRoomCode, config.name)

  if (currentRoomConfig?.encrypted) {
    try {
      let existingKey = await getRoomKey(currentRoomCode)
      if (!existingKey) {
        await new Promise(r => setTimeout(r, 2000))
        existingKey = await getRoomKey(currentRoomCode)
      }
      if (!existingKey) {
        await initRoomKey(currentRoomCode)
        toast('E2EE room key initialized', 'success')
      }
      await getOrInitKEMKeyPair(currentRoomCode)
    } catch (e) {
      console.warn('E2EE init failed:', e)
    }
  }

  pendingProposals = await getActiveProposals(currentRoomCode)
  resolvedProposalIds = await getResolvedProposalIds(currentRoomCode)
  pendingProposals = pendingProposals.filter(p => !resolvedProposalIds.has(p.id))
  for (const p of pendingProposals) {
    if (p.votes && p.votes.length > 0) {
      p.votes = await filterValidVotes(p.votes)
    }
  }

  const identity = getIdentity()
  const ownReceipt = await getOwnReadReceipt(currentRoomCode, identity.pubkey)
  if (ownReceipt) lastSentReadId = ownReceipt.lastReadId
  const wasApproved = (currentRoomConfig.allow_list || []).includes(identity.pubkey) || currentRoomConfig.creator === identity.pubkey
  isApproved = wasApproved

  const roomData = getRooms().find(r => r.code === currentRoomCode)
  const roomName = currentRoomConfig.name || roomData?.name || formatRoomCode(currentRoomCode)

  renderRoomHeader({ code: currentRoomCode, name: roomName })
  await refreshRoomStatus()

  const memberCount = getApprovedMemberCount()
  const emptyEl = $('#room-empty')

  // Populate knownPeers from loaded messages before first enrichment
  // so mention highlighting works immediately (not just on refreshMessageList re-render)
  knownPeers.set(identity.pubkey, { pubkey: identity.pubkey, username: identity.username })
  for (const m of msgs) {
    if (m.author && m.author !== 'system' && m.username && !knownPeers.has(m.author)) {
      knownPeers.set(m.author, { pubkey: m.author, username: m.username })
    }
  }
  if (currentRoomConfig?.creator && !knownPeers.has(currentRoomConfig.creator)) {
    knownPeers.set(currentRoomConfig.creator, { pubkey: currentRoomConfig.creator, username: 'Creator' })
  }

  const enriched = await enrichMessagesWithPlaintext(msgs)
  currentRoomMessages = enriched
  renderMessages(enriched, identity, readReceipts, knownPeers)

  if (emptyEl) emptyEl.style.display = (msgs.length === 0 && memberCount <= 1) ? '' : 'none'

  renderActiveProposals()

  await addRoom(currentRoomCode, roomName, wasApproved ? 'active' : 'pending')
  renderSidebar(getIdentity(), getRooms())
  updateRoomLastSeen(currentRoomCode)
  knownPeers.clear()
  peerPubkeys.clear()
  pendingJoins.clear()
  clearPeerKEMData()
  knownPeers.set(identity.pubkey, { pubkey: identity.pubkey, username: identity.username })
  for (const m of msgs) {
    if (m.author && m.author !== 'system' && m.username && !knownPeers.has(m.author)) {
      knownPeers.set(m.author, { pubkey: m.author, username: m.username })
    }
  }
  const creator = currentRoomConfig?.creator
  if (creator && !knownPeers.has(creator)) {
    knownPeers.set(creator, { pubkey: creator, username: 'Creator' })
  }
  refreshMessageList().then(() => {
    const area = $('#message-area')
    if (area) requestAnimationFrame(() => { area.scrollTop = area.scrollHeight })
  })
  configVerified = getApprovedMemberCount() <= 1
  configConsensusResponses.clear()
  if (configConsensusTimer) { clearTimeout(configConsensusTimer); configConsensusTimer = null }
  if (configRetryTimer) { clearTimeout(configRetryTimer); configRetryTimer = null }
  if (!configVerified && getApprovedMemberCount() > 1) {
    configRetryTimer = setTimeout(async function retryConfig() {
      if (!currentRoomCode || !configVerified) {
        requestConfigFromPeers()
      }
      if (!configVerified && getApprovedMemberCount() > 1) {
        configRetryTimer = setTimeout(retryConfig, 30000)
      }
    }, 30000)
  }

  const overlay = document.getElementById('approval-overlay')
  if (!wasApproved) {
    if (overlay) overlay.style.display = 'flex'
  } else {
    if (overlay) overlay.style.display = 'none'
  }

  if (stale()) return
  joinExpiryTimer = null
  p2pConnected = false
  updateApprovalOverlay()

  try {
    await joinRoom(currentRoomCode, topic, handlePeerMessage, handlePeerJoin, handlePeerLeave, async (code) => {
      if (!code || code !== currentRoomCode) return
      p2pConnected = false
      updateApprovalOverlay()
      const relays = getRoomRelaysWithGlobal(currentRoomCode)
      for (const url of relays) {
        try {
          await connectRelay(url, currentRoomCode, handleRelayMessage, getIdentity, identitySign, getRelayUsageKey(url))
          toast('Relay reconnected')
          requestRelaySync(currentRoomCode, 0)
        } catch (e) {
          console.warn('Relay reconnect failed:', url, e?.message || e)
        }
      }
    })
    p2pConnected = true
    updateApprovalOverlay()
    updateP2PStatusBtn()
    if (wasApproved) toast('Connected to room', 'success')
    else updateApprovalOverlay()
  } catch (e) {
    if (wasApproved) {
      toast('P2P connection failed. Messages may be delayed.', 'error')
    } else {
      showConnectionError()
    }
  }

  const relays = getRoomRelaysWithGlobal(currentRoomCode)
  for (const url of relays) {
    if (stale()) return
    try {
      await connectRelay(url, currentRoomCode, handleRelayMessage, getIdentity, identitySign, getRelayUsageKey(url))
      toast('Relay connected')
      await refreshRoomStatus({ relayConnected: true })
      requestRelaySync(currentRoomCode, 0)
    } catch (e) {
      toast('Relay connection failed: ' + (url), 'error')
    }
  }

  showView('room')
  closeMobileSidebar()
  $$('.sidebar-room').forEach(el => el.classList.toggle('active', el.dataset.roomCode === currentRoomCode))
  if (wasApproved) {
    $('#input-message')?.focus()
    setTimeout(() => {
      updateVisibleReadPosition()
      setupReadScrollListener()
    }, 500)
    if (lastSentReadId) {
      const receipt = { type: 'read_receipt', reader: identity.pubkey, username: identity.username, lastReadId: lastSentReadId, ts: Date.now(), sig: '' }
      identitySign(JSON.stringify({ type: receipt.type, roomCode: currentRoomCode, reader: receipt.reader, lastReadId: receipt.lastReadId, ts: receipt.ts })).then(sig => {
        receipt.sig = sig
        broadcast({ ...receipt, roomCode: currentRoomCode })
        sendToRelayRaw({ ...receipt, roomCode: currentRoomCode })
      }).catch(() => {})
    }
  }
}

async function admitPeer(peerId, pubkey, username) {
  const shortKey = pubKeyShort(pubkey)
  const displayName = username ? `${username} (${shortKey})` : shortKey
  refreshRoomStatus()

  const msgs = await getMessages(currentRoomCode, 0, MAX_SYNC_MESSAGES)
  const activeProposals = pendingProposals.filter(p => !p.resolved && p.expires > Date.now())
  const configToSend = currentRoomConfig || await loadConfig(currentRoomCode) || getDefaultConfig()
  const roomData = getRooms().find(r => r.code === currentRoomCode)
  const configWithName = {
    ...configToSend,
    name: configToSend.name || roomData?.name || formatRoomCode(currentRoomCode)
  }

  let roomKeyBundle = null
  let roomKeyVersion = 0
  if (currentRoomConfig?.encrypted) {
    try {
      const roomKey = await getRoomKey(currentRoomCode)
      if (roomKey) {
        roomKeyVersion = roomKey.version
        const peerKEMPubKey = getPeerKEMPublicKey(peerId)
        if (peerKEMPubKey) {
          const bundle = await encapsulateRoomKey(roomKey.rawKey, peerKEMPubKey, currentRoomCode)
          roomKeyBundle = serializeKeyBundle(bundle)
        }
      }
    } catch (e) {
      console.warn('Failed to encapsulate room key for peer:', e)
    }
  }

  const joinApproved = {
    type: 'join_approved',
    roomCode: currentRoomCode,
    messages: msgs.slice(-100),
    config: configWithName,
    proposals: activeProposals,
    readReceipts: Array.from(readReceipts.entries()).map(([reader, data]) => ({ reader, ...data })),
    pubkey: getIdentity()?.pubkey,
    username: getIdentity()?.username,
    roomKeyBundle,
    roomKeyVersion
  }

  {
    // Always signed: receivers require a valid signature from the bound,
    // authorized sender before applying config/messages/key bundles.
    const bundleHash = await sha256(JSON.stringify(roomKeyBundle || null))
    const joinApprovedData = JSON.stringify({ type: 'join_approved', roomCode: currentRoomCode, bundleHash, roomKeyVersion, pubkey: joinApproved.pubkey })
    try {
      joinApproved.joinApprovedSig = await identitySign(joinApprovedData)
    } catch {}
  }

  sendToPeer(peerId, joinApproved)
}

function getApprovedMemberCount() {
  const allowList = currentRoomConfig?.allow_list || []
  const creator = currentRoomConfig?.creator
  const banList = currentRoomConfig?.ban_list || []
  const approved = new Set(allowList)
  if (creator) approved.add(creator)
  for (const b of banList) {
    const pk = typeof b === 'object' ? b.pubkey : b
    if (isBanned(banList, pk)) approved.delete(pk)
  }
  return Math.max(1, approved.size)
}

function resolveUsernames(summary, payload) {
  if (!payload?.pubkey) return escapeHtml(summary)
  const rawName = payload.username || pubKeyShort(payload.pubkey)
  const targetHTML = usernameHTML(payload.pubkey, payload.username, knownPeers)
  return escapeHtml(summary).replace(escapeHtml(rawName), targetHTML)
}

function formatJoinRequestSummary(pubkey, username) {
  const short = pubKeyShort(pubkey)
  const name = username ? `${username} (${short})` : short
  return `${name} is requesting to join this room`
}

async function verifySignature(pubkeyHex, signatureB64, data) {
  try {
    const pubKey = await importPublicJWKFromHex(pubkeyHex)
    return cryptoVerify(pubKey, signatureB64, data)
  } catch {
    return false
  }
}

function refreshMembersPanel() {
  const panel = $('#members-panel')
  if (!panel || !panel.classList.contains('open') || !currentRoomCode) return
  const allowList = currentRoomConfig?.allow_list || []
  const creator = currentRoomConfig?.creator
  const members = allowList.map(pubkey => ({
    pubkey,
    username: knownPeers.get(pubkey)?.username || (creator === pubkey ? 'Creator' : null)
  }))
  if (creator && !allowList.includes(creator)) {
    members.unshift({ pubkey: creator, username: 'Creator' })
  }
  renderMembers(members, getIdentity(), {
    mutedList: currentRoomConfig?.muted_list || [],
    proposalBanList: currentRoomConfig?.proposal_ban_list || []
  })
}

function scheduleMemberExpiryCheck() {
  clearTimeout(memberExpiryTimer)
  if (!currentRoomConfig) return
  const now = Date.now()
  let earliest = Infinity
  for (const list of [currentRoomConfig.muted_list || [], currentRoomConfig.ban_list || [], currentRoomConfig.proposal_ban_list || []]) {
    for (const entry of list) {
      if (typeof entry === 'object' && entry.expires != null && entry.expires > now) {
        earliest = Math.min(earliest, entry.expires)
      }
    }
  }
  if (earliest !== Infinity) {
    memberExpiryTimer = setTimeout(() => {
      refreshMembersPanel()
      scheduleMemberExpiryCheck()
    }, earliest - now + 1000)
  }
}

async function isValidIncomingMessage(msg, skipPrevCheck) {
  if (msg.type === 'chat') {
    if (!msg.sig || !msg.author) return false
    const banList = currentRoomConfig?.ban_list || []
    const mutedList = currentRoomConfig?.muted_list || []
    if (isBanned(banList, msg.author) || isMuted(mutedList, msg.author)) return false
    if (!msg.content) return false
    if (currentRoomConfig?.encrypted && !msg.content.encrypted) return false
    if (msg.content.encrypted) {
      if (!msg.content.ciphertext || !msg.content.iv) return false
    } else {
      if (msg.content.text && msg.content.text.length > (1 << 20)) return false
    }
    if (typeof msg.ts !== 'number' || !peerGuard.validateTimestamp(msg.ts)) return false
    // Enforce membership centrally for every ingestion path (live, P2P
    // sync, relay sync, join bundles) once governance state exists, so a
    // kicked user with a fresh identity cannot re-enter via sync.
    if (governanceEstablished() && !isRoomMember(msg.author)) return false
    // prev may reference pruned history; id + signature are sufficient for validation
    // if (!skipPrevCheck && msg.prev !== '0' && !isKnownMessageId(currentRoomCode, msg.prev) && !seenMessageIds.has(msg.prev)) return false
    const idInput = msg.content.encrypted ? msg.content.ciphertext : (msg.content.text || '')
    const expectedId = await sha256(msg.prev + msg.author + msg.ts + idInput)
    if (msg.id !== expectedId) return false
    const msgData = JSON.stringify({ type: msg.type, roomCode: currentRoomCode, id: msg.id, prev: msg.prev, author: msg.author, ts: msg.ts, content: msg.content })
    return verifySignature(msg.author, msg.sig, msgData)
  }
  return false
}

async function isValidProposal(proposal) {
  if (!proposal.author) return false
  if (!proposal.sig) return false
  if (!proposal.payload || !proposal.expires || !proposal.threshold) return false
  if (!/^[0-9a-f]{64}$/.test(proposal.id || '')) return false
  const proposalData = JSON.stringify({ id: proposal.id, roomCode: currentRoomCode, author: proposal.author, action: proposal.action, category: proposal.category, payload: proposal.payload, threshold: proposal.threshold, expires: proposal.expires, speed: proposal.speed, created: proposal.created })
  return verifySignature(proposal.author, proposal.sig, proposalData)
}

async function filterValidVotes(votes) {
  const valid = []
  for (const v of votes) {
    if (!v.sig || !v.voter) continue
    const voteData = JSON.stringify({ type: 'vote', roomCode: currentRoomCode, proposalId: v.proposalId, approve: v.approve, voter: v.voter, ts: v.ts })
    if (await verifySignature(v.voter, v.sig, voteData)) {
      valid.push(v)
    }
  }
  return dedupeVotes(valid)
}

async function handlePeerJoin(peerId) {
  if (!isApproved) {
    updateApprovalOverlay()
  }
  const identity = getIdentity()
  if (!identity || !isApproved) return

  if (!configVerified) {
    requestConfigFromPeers()
  }

  const nonce = (await sha256('challenge' + peerId + Date.now() + Array.from(secureRandomBytes(16)).map(b => b.toString(16).padStart(2, '0')).join(''))).slice(0, 32)
  pendingJoins.set(peerId, { nonce, ts: Date.now() })

  let kemPubKeyData = null
  if (currentRoomConfig?.encrypted && currentRoomCode) {
    try {
      const kemKeyPair = await getOrInitKEMKeyPair(currentRoomCode)
      kemPubKeyData = serializeKEMPublicKey(kemKeyPair.publicKey)
    } catch {}
  }

  const challengePayload = { type: 'challenge', nonce, roomCode: currentRoomCode, pubkey: identity.pubkey, kemPubKey: kemPubKeyData, username: identity.username }
  const challengeSig = await identitySign(JSON.stringify(challengePayload))
  const challenge = { ...challengePayload, username: identity.username, sig: challengeSig }
  sendToPeer(peerId, challenge)
  updateP2PStatusBtn()

  setTimeout(() => {
    if (pendingJoins.has(peerId)) {
      sendToPeer(peerId, challenge)
    }
  }, 3000)
}

async function handlePeerLeave(peerId) {
  const pubkey = peerPubkeys.get(peerId)
  if (pubkey) {
    knownPeers.delete(pubkey)
    pendingJoinRequests.delete(pubkey)
  }
  peerPubkeys.delete(peerId)
  pendingJoins.delete(peerId)
  deletePeerKEMPublicKey(peerId)
  peerGuard.cleanupPeer(peerId, pubkey)

  const memberCount = getApprovedMemberCount()
  if (memberCount <= 1) {
    configVerified = true
    refreshRoomStatus()
  } else if (!configVerified) {
    requestConfigFromPeers()
  }

  refreshRoomStatus()
  updateP2PStatusBtn()
  if (!isApproved) updateApprovalOverlay()
}

function isAuthorizedSender(senderPubkey) {
  if (!senderPubkey) return false
  const allowList = currentRoomConfig?.allow_list || []
  // No creator-less fallback: authorizing "any mapped peer" let an
  // unauthenticated peer claim a member pubkey and approve itself.
  // Rooms created before creator persistence existed must be migrated
  // through a verified config (evaluateConfigConsensus), not bypassed.
  return allowList.includes(senderPubkey) || senderPubkey === currentRoomConfig?.creator
}

// Bootstrap case: a fresh joiner has no local governance yet (empty
// allow-list, no creator), so strict authorization would reject every
// legitimate approver — including the signed join_approved that carries
// the config. In that case the bound peer is accepted as bootstrap
// trust anchor provided it is creator/allow-listed in the delivered
// config (checked by the join_approved handler). Once governance is
// established locally, strict authorization always applies.
function isAuthorizedSenderOrBootstrap(senderPubkey) {
  return !!senderPubkey && (isAuthorizedSender(senderPubkey) || !governanceEstablished())
}

async function sendSignedControl(peerId, type, extra = {}) {
  const me = getIdentity()
  const msg = { type, roomCode: currentRoomCode, pubkey: me?.pubkey, username: me?.username, ...extra }
  try {
    msg.sig = await identitySign(JSON.stringify({ type, roomCode: currentRoomCode, pubkey: me?.pubkey }))
  } catch {}
  sendToPeer(peerId, msg)
}

async function verifyControlMessage(data, boundPubkey) {
  if (!data.sig || data.pubkey !== boundPubkey) return false
  const payload = JSON.stringify({ type: data.type, roomCode: currentRoomCode, pubkey: boundPubkey })
  return verifySignature(boundPubkey, data.sig, payload)
}

async function handlePeerMessage(data, peerId) {
  if (!data || !data.type) return
  if (data.roomCode && data.roomCode !== currentRoomCode) return
  if (!peerGuard.checkPeerEventRate(peerId)) return
  try {
    const serialized = JSON.stringify(data)
    if (serialized.length > MAX_MESSAGE_SIZE) return
  } catch { return }

  if (data.type === 'challenge') {
    // Mandatory: never map peerId -> pubkey (or store a KEM key / username)
    // from an unsigned or invalidly-signed challenge. The signature binds
    // pubkey + KEM pubkey + nonce for this transport peer.
    if (!data.pubkey || !data.sig || !isValidPubkeyHex(data.pubkey)) return
    {
      const challengePayload = { type: 'challenge', nonce: data.nonce, roomCode: data.roomCode, pubkey: data.pubkey, kemPubKey: data.kemPubKey, username: data.username }
      const sigValid = await verifySignature(data.pubkey, data.sig, JSON.stringify(challengePayload))
      if (!sigValid) return
    }
    if (data.pubkey) {
      const oldPeerId = [...peerPubkeys.entries()].find(([_, pk]) => pk === data.pubkey)?.[0]
      if (oldPeerId && oldPeerId !== peerId) {
        peerPubkeys.delete(oldPeerId)
        pendingJoins.delete(oldPeerId)
        deletePeerKEMPublicKey(oldPeerId)
        peerGuard.cleanupPeer(oldPeerId, data.pubkey)
      }
      peerPubkeys.set(peerId, data.pubkey)
      knownPeers.set(data.pubkey, { pubkey: data.pubkey, username: data.username ? String(data.username).slice(0, 64) : null })
    }
    if (data.kemPubKey) {
      storePeerKEMPublicKey(peerId, deserializeKEMPublicKey(data.kemPubKey))
    }
    const identity = getIdentity()
    if (!identity) return

    let kemPubKeyData = null
    if (currentRoomConfig?.encrypted && currentRoomCode) {
      try {
        const kemKeyPair = await getOrInitKEMKeyPair(currentRoomCode)
        kemPubKeyData = serializeKEMPublicKey(kemKeyPair.publicKey)
      } catch {}
    }

    // Solve proof-of-work to deter Sybil join-flood
    // Input binds PoW to room + challenge nonce + requesting pubkey
    const powInput = currentRoomCode + data.nonce + identity.pubkey
    const { nonce: powNonce } = await peerGuard.solvePow(powInput)

    const sigInput = kemPubKeyData
      ? JSON.stringify({ nonce: data.nonce, kemPubKey: kemPubKeyData, roomCode: currentRoomCode, username: identity.username })
      : JSON.stringify({ nonce: data.nonce, roomCode: currentRoomCode, username: identity.username })
    const sig = await identitySign(sigInput)
    sendToPeer(peerId, {
      type: 'join_request',
      nonce: data.nonce,
      powNonce,
      pubkey: identity.pubkey,
      username: identity.username,
      sig,
      roomCode: currentRoomCode,
      kemPubKey: kemPubKeyData
    })
    return
  }

  if (data.type === 'join_request') {
    if (!isApproved) return
    const joinState = pendingJoins.get(peerId)
    if (!joinState || joinState.nonce !== data.nonce) {
      return
    }
    if (Date.now() - joinState.ts > 30000) {
      pendingJoins.delete(peerId)
      return
    }
    pendingJoins.delete(peerId)

    // Verify proof-of-work (anti-Sybil gate)
    const powInput = data.roomCode + data.nonce + data.pubkey
    const powValid = await peerGuard.checkPow(powInput, data.powNonce)
    if (!powValid) return

    const sigInput = data.kemPubKey
      ? JSON.stringify({ nonce: data.nonce, kemPubKey: data.kemPubKey, roomCode: data.roomCode, username: data.username })
      : JSON.stringify({ nonce: data.nonce, roomCode: data.roomCode, username: data.username })
    const valid = await verifySignature(data.pubkey, data.sig, sigInput)
    if (!valid) return

    const banList = currentRoomConfig.ban_list || []
    const mutedList = currentRoomConfig.muted_list || []
    if (isBanned(banList, data.pubkey)) {
      await sendSignedControl(peerId, 'join_rejected', { reason: 'banned' })
      return
    }
    if (isMuted(mutedList, data.pubkey)) {
      await sendSignedControl(peerId, 'join_rejected', { reason: 'muted' })
      return
    }

    peerPubkeys.set(peerId, data.pubkey)
    knownPeers.set(data.pubkey, { pubkey: data.pubkey, username: data.username ? String(data.username).slice(0, 64) : null })
    if (data.kemPubKey) {
      storePeerKEMPublicKey(peerId, deserializeKEMPublicKey(data.kemPubKey))
    }

    const allowList = currentRoomConfig.allow_list || []
    const isCreator = data.pubkey === currentRoomConfig.creator
    const isAllowed = isCreator || allowList.includes(data.pubkey)

    if (!configVerified && isAllowed) {
      sendToPeer(peerId, { type: 'config_request', roomCode: currentRoomCode })
    }

    if (isAllowed) {
      await admitPeer(peerId, data.pubkey, data.username)
    } else if (currentRoomConfig?.join_requestable === false) {
      await sendSignedControl(peerId, 'join_rejected', { reason: 'join_requests_disabled' })
      return
    } else {
      const existingJoinProposal = pendingProposals.find(
        p => p.action === 'join' && p.payload?.pubkey === data.pubkey && !p.resolved
      )
      if (existingJoinProposal) return

      const requestKey = data.pubkey
      if (pendingJoinRequests.has(requestKey)) return
      pendingJoinRequests.add(requestKey)

      await sendSignedControl(peerId, 'join_pending')

      const myPubkey = getIdentity()?.pubkey
      const allApproved = [...new Set([...allowList, currentRoomConfig.creator].filter(Boolean))].sort()
      const designatedProposer = allApproved[0]
      if (myPubkey !== designatedProposer) return

      const proposal = await createProposal(currentRoomCode, 'membership', 'join', {
        pubkey: data.pubkey,
        username: data.username
      }, 'standard')
      proposal.join_request = true
      proposal.summary = formatJoinRequestSummary(data.pubkey, data.username)
      pendingProposals.push(proposal)
      broadcast({ ...proposal, roomCode: currentRoomCode })
      renderActiveProposals()
      toast(`Join request from ${data.username || pubKeyShort(data.pubkey)}`, 'info')
    }
    return
  }

  if (data.type === 'join_pending') {
    // Identity comes only from the verified challenge binding for this
    // transport peer — never from sender-supplied data.pubkey here.
    const senderPubkey = peerPubkeys.get(peerId)
    if (!isAuthorizedSenderOrBootstrap(senderPubkey)) return
    if (!(await verifyControlMessage(data, senderPubkey))) return
    const wasPending = !isApproved
    isApproved = false
    const el = document.getElementById('approval-overlay')
    if (el) el.style.display = 'flex'
    await addRoom(currentRoomCode, currentRoomConfig?.name || formatRoomCode(currentRoomCode), 'pending')
    renderSidebar(getIdentity(), getRooms())
    if (!wasPending) toast('Waiting for room approval...', 'info')
    const expiry = currentRoomConfig?.quick_expiry_ms || 3600000
    if (joinExpiryTimer) clearTimeout(joinExpiryTimer)
    joinExpiryTimer = setTimeout(async () => {
      if (!isApproved && currentRoomCode) {
        toast('Join request expired — no approval received', 'error')
        const code = currentRoomCode
        if (joinExpiryTimer) { clearTimeout(joinExpiryTimer); joinExpiryTimer = null }
        await leaveRoom()
        if (code) await removeRoom(code)
        currentRoomCode = null
        currentRoomConfig = null
        knownPeers.clear()
        peerPubkeys.clear()
        pendingJoins.clear()
        clearPeerKEMData()
        pendingProposals = []
        seenMessageIds.clear()
        readReceipts.clear()
        lastSentReadId = null
        isApproved = true
        const overlay = document.getElementById('approval-overlay')
        if (overlay) overlay.style.display = 'none'
        showHome()
      }
    }, expiry + 60000)
    return
  }

  if (data.type === 'join_rejected') {
    if (!currentRoomCode) return
    const senderPubkey = peerPubkeys.get(peerId)
    if (!isAuthorizedSenderOrBootstrap(senderPubkey)) return
    if (!(await verifyControlMessage(data, senderPubkey))) return
    toast('Your join request was rejected' + (data.reason === 'banned' ? ' — you are banned from this room' : ''), 'error')
    if (joinExpiryTimer) { clearTimeout(joinExpiryTimer); joinExpiryTimer = null }
    const code = currentRoomCode
    await leaveRoom()
    if (code) await removeRoom(code)
    currentRoomCode = null
    currentRoomConfig = null
    knownPeers.clear()
    peerPubkeys.clear()
    pendingJoins.clear()
    clearPeerKEMData()
    pendingProposals = []
    seenMessageIds.clear()
    readReceipts.clear()
    lastSentReadId = null
    isApproved = true
    const overlay = document.getElementById('approval-overlay')
    if (overlay) overlay.style.display = 'none'
    showHome()
    return
  }

  if (data.type === 'join_approved') {
    // The approver must be the pubkey bound to this transport peer by its
    // verified challenge, must be authorized, and must have signed this
    // approval (covering the key bundle hash + version). Self-approval
    // by claiming a member pubkey is impossible without that private key.
    const boundPubkey = peerPubkeys.get(peerId)
    if (!boundPubkey || !data.pubkey || data.pubkey !== boundPubkey) return
    {
      const bundleHash = await sha256(JSON.stringify(data.roomKeyBundle || null))
      const joinApprovedData = JSON.stringify({ type: 'join_approved', roomCode: currentRoomCode, bundleHash, roomKeyVersion: data.roomKeyVersion || 0, pubkey: data.pubkey })
      if (!data.joinApprovedSig || !(await verifySignature(boundPubkey, data.joinApprovedSig, joinApprovedData))) {
        console.warn('join_approved rejected: missing/invalid approver signature')
        return
      }
    }
    if (governanceEstablished()) {
      if (!isAuthorizedSender(boundPubkey)) return
    } else {
      // Fresh-joiner bootstrap: local governance is empty, so verify the
      // approver against the config delivered (and signature-bound) in
      // this very message — creator or allow-listed there.
      const cfg = data.config
      if (!cfg || (boundPubkey !== cfg.creator && !(cfg.allow_list || []).includes(boundPubkey))) return
    }
    const wasAlreadyApproved = isApproved
    isApproved = true
    if (joinExpiryTimer) { clearTimeout(joinExpiryTimer); joinExpiryTimer = null }
    const el = document.getElementById('approval-overlay')
    if (el) el.style.display = 'none'
    if (!wasAlreadyApproved) {
      toast('You\'ve been approved! Welcome to the room.', 'success')
      requestConfigFromPeers()
      sendToPeer(peerId, { type: 'read_receipt_request', roomCode: currentRoomCode })
    }

    if (data.roomKeyBundle) {
      try {
        const bundle = deserializeKeyBundle(data.roomKeyBundle)
        const kemKeyPair = await getOrInitKEMKeyPair(currentRoomCode)
        const rawKey = await decapsulateRoomKey(bundle, kemKeyPair.secretKey, currentRoomCode)
        const version = typeof data.roomKeyVersion === 'number' && data.roomKeyVersion > 0 ? data.roomKeyVersion : 1
        await importRoomKey(currentRoomCode, rawKey, version)
        refreshRoomStatus()
      } catch (e) {
        console.warn('Failed to decapsulate room key:', e)
        toast('E2EE key exchange failed', 'error')
      }
    }
    if (data.messages) {
      let newCount = 0
      const messages = data.messages.slice(0, MAX_SYNC_MESSAGES)
      for (const msg of messages) {
        if (!seenMessageIds.has(msg.id)) {
          if (await isValidIncomingMessage(msg, true)) {
            await saveMessage(currentRoomCode, msg)
            seenMessageIds.add(msg.id)
            newCount++
          }
        }
      }
      if (newCount > 0) {
        await refreshMessageList()
        toast(`Synced ${newCount} message${newCount !== 1 ? 's' : ''} from peer`, 'success')
      }
    }
    if (data.config) {
      const existingConfig = currentRoomConfig || await loadConfig(currentRoomCode) || getDefaultConfig()
      const mergedConfig = { ...getDefaultConfig() }
      for (const [key, value] of Object.entries(existingConfig)) {
        if (value !== undefined && value !== null) {
          mergedConfig[key] = value
        }
      }
      const whitelist = getConfigMergeWhitelist()
      for (const [key, value] of Object.entries(data.config)) {
        if (!whitelist.has(key)) continue
        if (value !== undefined && value !== null) {
          if (value === '' && mergedConfig[key] !== '' && mergedConfig[key] !== undefined) {
            continue
          }
          mergedConfig[key] = value
        }
      }
      if (!mergedConfig.creator && data.config.creator && isValidPubkeyHex(data.config.creator)) {
        mergedConfig.creator = data.config.creator
      }
      currentRoomConfig = mergedConfig
      await updateConfig(currentRoomCode, mergedConfig)
      const roomName = currentRoomConfig.name || formatRoomCode(currentRoomCode)
      renderRoomHeader({ code: currentRoomCode, name: roomName })
      await addRoom(currentRoomCode, roomName, 'active')
      syncRoomNameToRoomList(currentRoomCode, roomName)
      refreshRoomStatus()
      renderSidebar(getIdentity(), getRooms())
    } else {
      await addRoom(currentRoomCode, currentRoomConfig?.name || formatRoomCode(currentRoomCode), 'active')
      refreshRoomStatus()
      renderSidebar(getIdentity(), getRooms())
    }
    if (data.proposals && Array.isArray(data.proposals)) {
      for (const p of data.proposals) {
        if (!pendingProposals.find(existing => existing.id === p.id)) {
          if (await isValidProposal(p)) {
            const allowList = currentRoomConfig?.allow_list || []
            const creator = currentRoomConfig?.creator
            if (!allowList.includes(p.author) && p.author !== creator) continue
            const pBanList = currentRoomConfig?.proposal_ban_list || []
            const pBan = pBanList.find(b => b.pubkey === p.author && (b.expires === null || b.expires > Date.now()))
            if (pBan) continue
            const maxProposals = currentRoomConfig?.max_proposals || 3
            const activeCount = pendingProposals.filter(ep => ep.author === p.author && !ep.resolved && ep.expires > Date.now()).length
            if (activeCount >= maxProposals) continue
            if (p.votes && p.votes.length > 0) {
              p.votes = await filterValidVotes(p.votes)
            }
            pendingProposals.push(p)
            if (currentRoomCode) await saveProposal(currentRoomCode, p)
          }
        }
      }
      renderActiveProposals()
    }
    if (data.readReceipts && Array.isArray(data.readReceipts)) {
      for (const r of data.readReceipts) {
        if (r.reader && r.lastReadId) {
          const existing = readReceipts.get(r.reader)
          if (!existing || (r.ts && r.ts > existing.ts)) {
            readReceipts.set(r.reader, { lastReadId: r.lastReadId, ts: r.ts || 0, username: r.username || null })
            saveReadReceipt(currentRoomCode, { reader: r.reader, username: r.username || null, lastReadId: r.lastReadId, ts: r.ts || 0 }).catch(() => {})
          }
        }
      }
    }
    return
  }

  if (!isApproved) return

  if (data.type === 'sync_request') {
    const senderPubkey = peerPubkeys.get(peerId)
    if (!senderPubkey) return
    const allowList = currentRoomConfig?.allow_list || []
    if (!allowList.includes(senderPubkey) && senderPubkey !== currentRoomConfig?.creator) return
    const since = typeof data.since === 'number' ? data.since : 0
    try {
      const allMsgs = await getMessages(currentRoomCode, since + 1, MAX_SYNC_MESSAGES)
      if (allMsgs.length > 0) {
        const activeProposals = pendingProposals.filter(p => !p.resolved && p.expires > Date.now())
        sendToPeer(peerId, {
          type: 'sync',
          roomCode: currentRoomCode,
          messages: allMsgs,
          proposals: activeProposals,
          config: currentRoomConfig,
          config_version: currentRoomConfig?.config_version || 0
        })
      }
    } catch (e) {
      console.warn('Failed to handle sync_request:', e)
    }
    return
  }

  if (data.type === 'config_request') {
    const requesterPubkey = peerPubkeys.get(peerId)
    if (!requesterPubkey) return
    const allowList = currentRoomConfig?.allow_list || []
    if (!allowList.includes(requesterPubkey) && requesterPubkey !== currentRoomConfig?.creator) return
    const configHash = await computeConfigHash(currentRoomConfig)
    const respPubkey = getIdentity()?.pubkey
    let respSig = ''
    try {
      respSig = await identitySign(JSON.stringify({ type: 'config_response', roomCode: currentRoomCode, pubkey: respPubkey, config_hash: configHash, config_version: currentRoomConfig?.config_version || 0 }))
    } catch {}
    sendToPeer(peerId, {
      type: 'config_response',
      roomCode: currentRoomCode,
      config: currentRoomConfig,
      config_version: currentRoomConfig?.config_version || 0,
      config_hash: configHash,
      pubkey: respPubkey,
      sig: respSig
    })
    return
  }

  if (data.type === 'config_response') {
    // Responder identity is the verified challenge binding for this
    // transport peer only — never a sender-supplied pubkey claim.
    const responderPubkey = peerPubkeys.get(peerId)
    if (!responderPubkey || data.pubkey !== responderPubkey) return
    const allowList = currentRoomConfig?.allow_list || []
    if (!allowList.includes(responderPubkey) && responderPubkey !== currentRoomConfig?.creator) return
    if (!data.config || !data.config_hash) return
    if ((await computeConfigHash(data.config)) !== data.config_hash) return
    {
      const respData = JSON.stringify({ type: 'config_response', roomCode: currentRoomCode, pubkey: responderPubkey, config_hash: data.config_hash, config_version: data.config_version || 0 })
      if (!data.sig || !(await verifySignature(responderPubkey, data.sig, respData))) return
    }
    configConsensusResponses.set(responderPubkey, {
      config: data.config,
      config_version: data.config_version || 0,
      config_hash: data.config_hash,
      isCreator: responderPubkey === currentRoomConfig?.creator
    })
    if (!configConsensusTimer) {
      configConsensusTimer = setTimeout(async () => {
        await evaluateConfigConsensus()
        configConsensusTimer = null
      }, 2000)
    }
    return
  }

  if (data.type === 'sync' && data.messages) {
    const senderPubkey = peerPubkeys.get(peerId)
    if (!senderPubkey) return
    if (data.messages.length > MAX_SYNC_MESSAGES) return

    let newCount = 0
    for (const msg of data.messages) {
      if (!seenMessageIds.has(msg.id)) {
        if (await isValidIncomingMessage(msg, true)) {
          await saveMessage(currentRoomCode, msg)
          seenMessageIds.add(msg.id)
          registerMessageId(currentRoomCode, msg.id)
          newCount++
        }
      }
    }
    if (data.config) {
      // Config changes must come via config_update with proposal validation
      // Sync only provides messages and proposals, not config changes
    }
    if (data.proposals && Array.isArray(data.proposals)) {
      for (const p of data.proposals) {
        if (!pendingProposals.find(existing => existing.id === p.id)) {
          if (await isValidProposal(p)) {
            const allowList = currentRoomConfig?.allow_list || []
            const creator = currentRoomConfig?.creator
            if (!allowList.includes(p.author) && p.author !== creator) continue
            const pBanList = currentRoomConfig?.proposal_ban_list || []
            const pBan = pBanList.find(b => b.pubkey === p.author && (b.expires === null || b.expires > Date.now()))
            if (pBan) continue
            const maxProposals = currentRoomConfig?.max_proposals || 3
            const activeCount = pendingProposals.filter(ep => ep.author === p.author && !ep.resolved && ep.expires > Date.now()).length
            if (activeCount >= maxProposals) continue
            if (p.votes && p.votes.length > 0) {
              p.votes = await filterValidVotes(p.votes)
            }
            pendingProposals.push(p)
            if (currentRoomCode) await saveProposal(currentRoomCode, p)
          }
        }
      }
      renderActiveProposals()
    }
    if (data.readReceipts && Array.isArray(data.readReceipts)) {
      for (const r of data.readReceipts) {
        if (r.reader && r.lastReadId) {
          const existing = readReceipts.get(r.reader)
          if (!existing || (r.ts && r.ts > existing.ts)) {
            readReceipts.set(r.reader, { lastReadId: r.lastReadId, ts: r.ts || 0, username: r.username || null })
            saveReadReceipt(currentRoomCode, { reader: r.reader, username: r.username || null, lastReadId: r.lastReadId, ts: r.ts || 0 }).catch(() => {})
          }
        }
      }
    }
    if (newCount > 0) {
      await refreshMessageList()
      toast(`Synced ${newCount} message${newCount !== 1 ? 's' : ''} from peer`, 'success')
    }
    return
  }

  if (data.type === 'chat') {
    if (seenMessageIds.has(data.id)) return
    const banList = currentRoomConfig?.ban_list || []
    const mutedList = currentRoomConfig?.muted_list || []
    if (data.author && (isBanned(banList, data.author) || isMuted(mutedList, data.author))) return
    if (!data.sig || !data.author) return
    const allowList = currentRoomConfig?.allow_list || []
    if (!allowList.includes(data.author) && data.author !== currentRoomConfig?.creator) return
    if (!data.content) return
    if (currentRoomConfig?.encrypted && !data.content.encrypted) return
    if (!data.content.encrypted && data.content.text && data.content.text.length > (1 << 20)) return
    if (typeof data.ts !== 'number' || !peerGuard.validateTimestamp(data.ts)) return
    if (!peerGuard.checkChatRateLimit(data.author, currentRoomConfig)) return
    const idInput = data.content.encrypted ? data.content.ciphertext : (data.content.text || '')
    const expectedId = await sha256(data.prev + data.author + data.ts + idInput)
    if (data.id !== expectedId) return
    const msgData = JSON.stringify({ type: data.type, roomCode: currentRoomCode, id: data.id, prev: data.prev, author: data.author, ts: data.ts, content: data.content })
    const valid = await verifySignature(data.author, data.sig, msgData)
    if (!valid) return
    if (getPingEnabled()) {
      // Fire-and-forget: decrypt is async but we don't block message
      // rendering on the ping check.  getMessageTextInline returns ''
      // on any error, so this won't reject in practice.
      getMessageTextInline(data).then(text => {
        if (!text) return
        const me = getIdentity()
        if (!me || data.author === me.pubkey) return
        const myUsername = me.username?.toLowerCase()
        const myShort = pubKeyShort(me.pubkey)
        const lowerText = text.toLowerCase()
        if (
          lowerText.includes('@room') ||
          (myUsername && lowerText.includes('@' + myUsername)) ||
          text.includes(myShort) ||
          // Loose substring match — catches mentions even when the
          // pubkey appears inline without @-prefix (e.g. code blocks)
          (me.pubkey && text.includes(me.pubkey))
        ) {
          playPingSound()
        }
      }).catch(() => {})
    }
    await appendSingleMessage(data)
  }

  if (data.type === 'read_receipt') {
    if (!data.reader || !data.lastReadId) return
    const allowList = currentRoomConfig?.allow_list || []
    if (!allowList.includes(data.reader) && data.reader !== currentRoomConfig?.creator) return
    const existing = readReceipts.get(data.reader)
    if (existing && existing.ts >= data.ts) return
    if (!data.sig || typeof data.ts !== 'number' || data.ts < 0 || data.ts > Date.now() + 300000) return
    {
      const receiptData = JSON.stringify({ type: data.type, roomCode: currentRoomCode, reader: data.reader, lastReadId: data.lastReadId, ts: data.ts })
      const valid = await verifySignature(data.reader, data.sig, receiptData)
      if (!valid) return
    }
    readReceipts.set(data.reader, { lastReadId: data.lastReadId, ts: data.ts, username: data.username || null })
    if (data.username) knownPeers.set(data.reader, { pubkey: data.reader, username: data.username })
    await saveReadReceipt(currentRoomCode, { reader: data.reader, username: data.username || null, lastReadId: data.lastReadId, ts: data.ts })
    updateReadRails(currentRoomMessages, getIdentity(), readReceipts, knownPeers)
    return
  }

  if (data.type === 'system') return

  if (data.type === 'proposal') {
    if (!await isValidProposal(data)) return
    if (pendingProposals.find(p => p.id === data.id)) return
    if (resolvedProposalIds.has(data.id)) return
    if (data.join_request && data.action === 'join' && data.payload?.pubkey) {
      const existingJoinProposal = pendingProposals.find(
        p => p.action === 'join' && p.payload?.pubkey === data.payload.pubkey && !p.resolved
      )
      if (existingJoinProposal) return
    }
    const pBanList = currentRoomConfig?.proposal_ban_list || []
    const pBan = pBanList.find(b => b.pubkey === data.author && (b.expires === null || b.expires > Date.now()))
    if (pBan) return
    const allowList = currentRoomConfig?.allow_list || []
    const creator = currentRoomConfig?.creator
    if (!allowList.includes(data.author) && data.author !== creator) return
    if (!peerGuard.checkProposalCooldown(data.author, currentRoomConfig)) return
    // Enforce max_proposals limit on incoming proposals per author
    const maxProposals = currentRoomConfig?.max_proposals || 3
    const activeCountBefore = pendingProposals.filter(p => p.author === data.author && !p.resolved && p.expires > Date.now()).length
    if (activeCountBefore >= maxProposals) return
    pendingProposals.push(data)
    if (currentRoomCode) await saveProposal(currentRoomCode, data)
    toast(data.join_request ? (data.summary || 'Join request received') : ('New proposal: ' + (data.summary || 'Vote requested')), 'info')
    renderActiveProposals()
  }

  if (data.type === 'vote') {
    const voteKey = `${data.proposalId}:${data.voter}`
    if (seenMessageIds.has(voteKey)) return
    const proposal = pendingProposals.find(p => p.id === data.proposalId)
    if (proposal && !proposal.resolved) {
      if (!proposal.votes) proposal.votes = []
      if (!data.sig || !data.voter) return
      const allowList = currentRoomConfig?.allow_list || []
      const creator = currentRoomConfig?.creator
      if (!allowList.includes(data.voter) && data.voter !== creator) return
      const banList = currentRoomConfig?.ban_list || []
      if (isBanned(banList, data.voter)) return
      const mutedList = currentRoomConfig?.muted_list || []
      if (isMuted(mutedList, data.voter)) return
      if (!peerGuard.checkVoteRateLimit(data.voter)) return
      if (hasVoted(currentRoomCode, data.proposalId, data.voter)) {
        const existingLocalVote = proposal.votes?.find(v => v.voter === data.voter)
        if (existingLocalVote && existingLocalVote.ts >= data.ts) return
      }
      const voteData = JSON.stringify({ type: 'vote', roomCode: currentRoomCode, proposalId: data.proposalId, approve: data.approve, voter: data.voter, ts: data.ts })
      const valid = await verifySignature(data.voter, data.sig, voteData)
      if (!valid) return

      seenMessageIds.add(voteKey)
      const existingIdx = proposal.votes.findIndex(v => v.voter === data.voter)
      if (existingIdx >= 0) {
        proposal.votes[existingIdx] = data
      } else {
        proposal.votes.push(data)
        addVoteRecord(currentRoomCode, data.proposalId, data.voter)
      }
      if (currentRoomCode) await saveProposal(currentRoomCode, proposal)
      renderActiveProposals()
        if (proposal.resolved) return
        const result = tallyVotes(proposal, getApprovedMemberCount())
        if (result.passed) {
          proposal.resolved = true
          resolvedProposalIds.add(proposal.id)
          await saveResolvedProposalId(currentRoomCode, proposal.id)
          await saveProposal(currentRoomCode, proposal)
          await withVoteLock(() => applyProposal(proposal))
          pendingProposals = pendingProposals.filter(p => p.id !== proposal.id)
          const sysMsg = await createSystemMessage(currentRoomCode, 'proposal_passed', {
            text: `${proposal.join_request ? '✅' : 'Proposal passed'} ${proposal.summary} (${(proposal.votes || []).filter(v => v.approve).length || 0}/${getApprovedMemberCount()} approved, threshold ${(proposal.threshold * 100).toFixed(0)}%)`
          })
          await refreshMessageList()
          renderActiveProposals()
        } else if (result.failed) {
          proposal.resolved = true
          resolvedProposalIds.add(proposal.id)
          await saveResolvedProposalId(currentRoomCode, proposal.id)
          await saveProposal(currentRoomCode, proposal)
          pendingProposals = pendingProposals.filter(p => p.id !== proposal.id)
          if (proposal.action === 'join' && proposal.payload?.pubkey) {
            for (const [pid, pk] of peerPubkeys) {
              if (pk === proposal.payload.pubkey) {
                await sendSignedControl(pid, 'join_rejected', { reason: 'vote_failed' })
                break
              }
            }
          }
          const sysMsg = await createSystemMessage(currentRoomCode, 'proposal_defeated', {
            text: `❌ ${proposal.join_request ? 'Join request denied' : 'Proposal defeated'} ${proposal.summary} (${(proposal.votes || []).filter(v => v.approve).length || 0}/${getApprovedMemberCount()} approved, threshold ${(proposal.threshold * 100).toFixed(0)}%)`
          })
          await refreshMessageList()
          renderActiveProposals()
        }
    }
  }

  if (data.type === 'typing') {
    if (!currentRoomCode || data.roomCode !== currentRoomCode) return
    const identity = getIdentity()
    if (data.author === identity?.pubkey) return
    if (!isAuthorizedSender(data.author)) return
    typingPeers.set(data.author, { username: data.username, ts: Date.now() })
    renderTypingIndicator()
    setTimeout(() => {
      const entry = typingPeers.get(data.author)
      if (entry && Date.now() - entry.ts >= TYPING_TIMEOUT) {
        typingPeers.delete(data.author)
        renderTypingIndicator()
      }
    }, TYPING_TIMEOUT + 100)
    return
  }

  if (data.type === 'read_receipt_request') {
    if (lastSentReadId && currentRoomCode) {
      const identity = getIdentity()
      if (identity) {
        const receipt = { type: 'read_receipt', reader: identity.pubkey, username: identity.username, lastReadId: lastSentReadId, ts: Date.now(), sig: '' }
        identitySign(JSON.stringify({ type: receipt.type, roomCode: currentRoomCode, reader: receipt.reader, lastReadId: receipt.lastReadId, ts: receipt.ts })).then(sig => {
          receipt.sig = sig
          sendToPeer(peerId, { ...receipt, roomCode: currentRoomCode })
        }).catch(() => {})
      }
    }
    return
  }

  if (data.type === 'config_update') {
    if (!data.proposal) return
    const proposal = data.proposal
    
    if (!await isValidProposal(proposal)) return
    
    if (appliedConfigUpdates.has(proposal.id)) return
    // Mark applied immediately (synchronously after the check): duplicate
    // deliveries arriving during the awaits below must not double-apply.
    appliedConfigUpdates.add(proposal.id)
    if (proposal.expires && proposal.expires < Date.now()) return

    if (!data.from || !data.sig) return
    const bundlesHash = await sha256(JSON.stringify(data.keyRotationBundles || []))
    const configUpdateSigData = JSON.stringify({ type: data.type, roomCode: data.roomCode, proposalId: proposal.id, from: data.from, bundlesHash })
    if (!await verifySignature(data.from, data.sig, configUpdateSigData)) return

    const proposalAllowList = currentRoomConfig?.allow_list || []
    const proposalCreator = currentRoomConfig?.creator
    if (!proposalAllowList.includes(data.from) && data.from !== proposalCreator) return

    if (data.from !== proposal.author) return

    const proposalPBanList = currentRoomConfig?.proposal_ban_list || []
    const proposalPBan = proposalPBanList.find(b => b.pubkey === data.from && (b.expires === null || b.expires > Date.now()))
    if (proposalPBan) return
    
    const validVotes = []
    const allowList = currentRoomConfig?.allow_list || []
    const creator = currentRoomConfig?.creator
    for (const vote of proposal.votes || []) {
      if (!vote.sig || !vote.voter) continue
      const voteData = JSON.stringify({ type: 'vote', roomCode: currentRoomCode, proposalId: proposal.id, approve: vote.approve, voter: vote.voter, ts: vote.ts })
      if (!await verifySignature(vote.voter, vote.sig, voteData)) continue
      if (!allowList.includes(vote.voter) && vote.voter !== creator) continue
      validVotes.push(vote)
    }
    
    proposal.votes = dedupeVotes(validVotes)
    const memberCount = getApprovedMemberCount()
    const result = tallyVotes(proposal, memberCount)
    if (!result.passed) return
    
    const { action, payload } = proposal
    let configChanges = {}
    
    switch (action) {
      case 'change_name': {
        if (currentRoomConfig?.name !== payload.name) {
          configChanges.name = payload.name
        }
        break
      }
      case 'change_threshold': {
        if (typeof payload.threshold !== 'number' || payload.threshold < 0.5 || payload.threshold > 1.0) return
        if (currentRoomConfig?.vote_threshold !== payload.threshold) {
          configChanges.vote_threshold = payload.threshold
        }
        break
      }
      case 'toggle_join_requests': {
        if (currentRoomConfig?.join_requestable !== payload.enabled) {
          configChanges.join_requestable = payload.enabled
        }
        break
      }
      case 'kick': {
        const kickBanList = [...(currentRoomConfig?.ban_list || [])]
        const existingKick = kickBanList.findIndex(b => typeof b === 'object' ? b.pubkey === payload.pubkey : b === payload.pubkey)
        const kickEntry = payload.duration_minutes === 0
          ? payload.pubkey
          : { pubkey: payload.pubkey, expires: Date.now() + payload.duration_minutes * 60000 }
        if (existingKick >= 0) kickBanList[existingKick] = kickEntry
        else kickBanList.push(kickEntry)
        const kickAllowList = [...(currentRoomConfig?.allow_list || [])].filter(pk => pk !== payload.pubkey)
        configChanges.ban_list = kickBanList
        configChanges.allow_list = kickAllowList
        try {
          const newKey = await rotateRoomKey(currentRoomCode)
          pendingKeyRotationBundles = await buildKeyRotationBundles(newKey)
        } catch {}
        break
      }
      case 'join': {
        const allowList = [...(currentRoomConfig?.allow_list || [])]
        if (!allowList.includes(payload.pubkey)) {
          allowList.push(payload.pubkey)
          configChanges.allow_list = allowList
        }
        break
      }
      case 'mute': {
        const mutedList = [...(currentRoomConfig?.muted_list || [])]
        const existingMute = mutedList.findIndex(b => typeof b === 'object' ? b.pubkey === payload.pubkey : b === payload.pubkey)
        const muteEntry = payload.duration_minutes === 0
          ? payload.pubkey
          : { pubkey: payload.pubkey, expires: Date.now() + payload.duration_minutes * 60000 }
        if (existingMute >= 0) mutedList[existingMute] = muteEntry
        else mutedList.push(muteEntry)
        configChanges.muted_list = mutedList
        break
      }
      case 'unmute': {
        const mutedList = [...(currentRoomConfig?.muted_list || [])]
        if (mutedList.includes(payload.pubkey)) {
          configChanges.muted_list = mutedList.filter(pk => pk !== payload.pubkey)
        }
        break
      }
      case 'ban_proposals': {
        const pBanList = [...(currentRoomConfig?.proposal_ban_list || [])]
        const existing = pBanList.findIndex(b => b.pubkey === payload.pubkey)
        const entry = { pubkey: payload.pubkey, expires: payload.duration_minutes === 0 ? null : Date.now() + payload.duration_minutes * 60000 }
        if (existing >= 0) pBanList[existing] = entry
        else pBanList.push(entry)
        configChanges.proposal_ban_list = pBanList
        break
      }
      case 'unban_proposals': {
        const pBanList = [...(currentRoomConfig?.proposal_ban_list || [])]
        if (pBanList.some(b => b.pubkey === payload.pubkey)) {
          configChanges.proposal_ban_list = pBanList.filter(b => b.pubkey !== payload.pubkey)
        }
        break
      }
      case 'delete_message': {
        const db = await import('./storage.js')
        const msgs = await db.getMessages(currentRoomCode)
        const targetMsg = msgs.find(m => m.id === payload.message_id)
        if (targetMsg) {
          const tombstone = { id: targetMsg.id, type: targetMsg.type, author: targetMsg.author, ts: targetMsg.ts, content: { text: '[message deleted]', event: 'deleted' }, _deleted: true }
          await db.saveMessage(currentRoomCode, tombstone)
          await refreshMessageList()
        }
        if (proposal.payload.preview) proposal.payload.preview = '[redacted]'
        redactProposalPreview(currentRoomCode, proposal.id).catch(() => {})
        const memProposal = pendingProposals.find(p => p.id === proposal.id)
        if (memProposal?.payload?.preview) memProposal.payload.preview = '[redacted]'
        break
      }
      default:
        return
    }
    
    appliedConfigUpdates.add(proposal.id)
    
    if (Object.keys(configChanges).length === 0 && action !== 'delete_message') return

    const sysMsg = await createSystemMessage(currentRoomCode, 'proposal_applied', {
      text: `${proposal.join_request ? '✅' : 'Proposal applied'} ${proposal.summary || (proposal.action + ' proposal')} (${(proposal.votes || []).filter(v => v.approve).length}/${getApprovedMemberCount()} approved)`
    })
    
    currentRoomConfig = { ...currentRoomConfig, ...configChanges }
    currentRoomConfig.config_version = (currentRoomConfig.config_version || 0) + 1
    await updateConfig(currentRoomCode, { ...configChanges, config_version: currentRoomConfig.config_version })
    await refreshMessageList()

    const selfPubkey = getIdentity()?.pubkey
    if (selfPubkey && action === 'kick' && payload.pubkey === selfPubkey) {
      toast('You have been kicked from this room', 'error')
      const kickedCode = currentRoomCode
      if (joinExpiryTimer) { clearTimeout(joinExpiryTimer); joinExpiryTimer = null }
      await leaveRoom()
      await removeRoom(kickedCode)
      currentRoomCode = null
      currentRoomConfig = null
      knownPeers.clear()
      peerPubkeys.clear()
      pendingJoins.clear()
      clearPeerKEMData()
      pendingProposals = []
      seenMessageIds.clear()
      readReceipts.clear()
      lastSentReadId = null
      isApproved = true
      const overlay = document.getElementById('approval-overlay')
      if (overlay) overlay.style.display = 'none'
      showHome()
      renderSidebar(getIdentity(), getRooms())
      return
    }

    if (action === 'join') {
      const identity = getIdentity()
      if (identity && payload.pubkey === identity.pubkey) {
        isApproved = true
        const overlay = document.getElementById('approval-overlay')
        if (overlay) overlay.style.display = 'none'
      }
      const rooms = getRooms()
      const room = rooms.find(r => r.code === currentRoomCode)
      if (room && room.status === 'pending') {
        await addRoom(currentRoomCode, currentRoomConfig.name || formatRoomCode(currentRoomCode), 'active')
      }
    }
    renderRoomHeader({ code: currentRoomCode, name: currentRoomConfig.name })
    syncRoomNameToRoomList(currentRoomCode, currentRoomConfig.name)

    if (data.keyRotationBundles && Array.isArray(data.keyRotationBundles)) {
      const identity = getIdentity()
      const myPubkey = identity?.pubkey
      for (const kb of data.keyRotationBundles) {
        if (kb.targetPubkey !== myPubkey) continue
        try {
          const bundle = deserializeKeyBundle(kb.roomKeyBundle)
          const kemKeyPair = await getOrInitKEMKeyPair(currentRoomCode)
          const rawKey = await decapsulateRoomKey(bundle, kemKeyPair.secretKey, currentRoomCode)
          const existingKey = await getRoomKey(currentRoomCode)
          if (typeof kb.keyVersion !== 'number' || kb.keyVersion <= 0) continue
          if (existingKey && kb.keyVersion !== existingKey.version + 1) continue
          const version = kb.keyVersion
          await importRoomKey(currentRoomCode, rawKey, version)
          refreshRoomStatus()
        } catch (e) {
          console.warn('Failed to import room key from config_update:', e)
        }
        break
      }
    }

    refreshRoomStatus()
    renderSidebar(getIdentity(), getRooms())
  }

  if (data.type === 'key_rotation' && data.roomKeyBundle) {
    if (!isApproved) return
    const senderPubkey = peerPubkeys.get(peerId)
    if (!isAuthorizedSender(senderPubkey)) return
    // The signer must be the pubkey bound to this transport peer.
    if (!data.sig || !data.from || data.from !== senderPubkey) return
    if (typeof data.keyVersion !== 'number') return
    const bundleHash = await sha256(JSON.stringify(data.roomKeyBundle))
    const signData = JSON.stringify({ type: data.type, roomCode: data.roomCode, keyVersion: data.keyVersion, bundleHash })
    const valid = await verifySignature(data.from, data.sig, signData)
    if (!valid) return
    try {
      const existingKey = await getRoomKey(currentRoomCode)
      // Strict monotonic step: a huge claimed version would permanently
      // lock out legitimate future rotations.
      if (data.keyVersion <= 0 || (existingKey && data.keyVersion !== existingKey.version + 1)) return
      const bundle = deserializeKeyBundle(data.roomKeyBundle)
      const kemKeyPair = await getOrInitKEMKeyPair(currentRoomCode)
      const rawKey = await decapsulateRoomKey(bundle, kemKeyPair.secretKey, currentRoomCode)
      const version = data.keyVersion
      await importRoomKey(currentRoomCode, rawKey, version)
      toast('E2EE key rotated', 'success')
      refreshRoomStatus()
      await refreshMessageList()
    } catch (e) {
      console.warn('Key rotation failed:', e)
      toast('E2EE key rotation failed', 'error')
    }
    return
  }
}

async function evaluateConfigConsensus() {
  if (configConsensusResponses.size === 0) {
    const identity = getIdentity()
    if (identity?.pubkey === currentRoomConfig?.creator) {
      configVerified = true
      refreshRoomStatus()
    }
    return
  }
  const myConfigHash = await computeConfigHash(currentRoomConfig)
  const groups = new Map()
  for (const [pubkey, resp] of configConsensusResponses) {
    const hash = resp.config_hash
    if (!groups.has(hash)) groups.set(hash, { weight: 0, config: resp.config, version: resp.config_version, peers: [] })
    const group = groups.get(hash)
    group.weight += resp.isCreator ? 2 : 1
    group.peers.push(pubkey)
    if (resp.config_version > group.version) group.version = resp.config_version
  }
  const myGroup = groups.get(myConfigHash)
  const myWeight = myGroup ? myGroup.weight : 0
  let bestHash = myConfigHash
  let bestWeight = myWeight
  for (const [hash, group] of groups) {
    if (group.weight > bestWeight) {
      bestWeight = group.weight
      bestHash = hash
    }
  }
  if (groups.size === 1 && myConfigHash === bestHash) {
    configVerified = true
    refreshRoomStatus()
    toast('Config verified by consensus', 'success')
    return
  }
  if (bestHash !== myConfigHash) {
    const bestGroup = groups.get(bestHash)
    const myVersion = currentRoomConfig?.config_version || 0
    if (bestGroup.version > myVersion || bestWeight > myWeight) {
      const newConfig = bestGroup.config
      // Adopt through the same whitelist/immutable rules as proposals —
      // never assign an untrusted config wholesale (it could overwrite
      // creator, allow-lists, and other protected fields in memory).
      const merged = { ...getDefaultConfig(), ...currentRoomConfig }
      const whitelist = getConfigMergeWhitelist()
      for (const [k, v] of Object.entries(newConfig)) {
        if (whitelist.has(k) && v !== undefined && v !== null && v !== '') merged[k] = v
      }
      if (!merged.creator && newConfig.creator && isValidPubkeyHex(newConfig.creator)) {
        merged.creator = newConfig.creator
      }
      currentRoomConfig = merged
      await updateConfig(currentRoomCode, currentRoomConfig)
      configVerified = true
      refreshRoomStatus()
      renderRoomHeader({ code: currentRoomCode, name: currentRoomConfig.name })
      syncRoomNameToRoomList(currentRoomCode, currentRoomConfig.name)
      toast('Config synced with room', 'info')
    } else {
      configVerified = true
      refreshRoomStatus()
    }
    return
  }
  if (myWeight > 0 && bestHash === myConfigHash) {
    configVerified = true
    refreshRoomStatus()
    toast('Config verified by consensus', 'success')
  }
}

function requestConfigFromPeers() {
  configConsensusResponses.clear()
  refreshRoomStatus()
  const myPubkey = getIdentity()?.pubkey
  for (const [peerId, pubkey] of peerPubkeys) {
    if (pubkey !== myPubkey) {
      sendToPeer(peerId, { type: 'config_request', roomCode: currentRoomCode })
    }
  }
  if (configConsensusTimer) clearTimeout(configConsensusTimer)
  configConsensusTimer = setTimeout(async () => {
    await evaluateConfigConsensus()
    configConsensusTimer = null
  }, 5000)
}

function handleRelayMessage(data) {
  if (!currentRoomCode) return
  if (data.type === 'message' && data.message) {
    handlePeerMessage(data.message, 'relay')
  }
  if (data.type === 'sync_response' && data.messages) {
    if (data.roomId && data.roomId !== currentRoomCode) return
    ;(async () => {
      let newCount = 0
      for (const msg of data.messages) {
        if (!seenMessageIds.has(msg.id)) {
          if (await isValidIncomingMessage(msg, true)) {
            await saveMessage(currentRoomCode, msg)
            seenMessageIds.add(msg.id)
            registerMessageId(currentRoomCode, msg.id)
            newCount++
          }
        }
      }
      if (newCount > 0) {
        await refreshMessageList()
        toast(`Synced ${newCount} message${newCount !== 1 ? 's' : ''} from relay`, 'success')
      }
    })()
  }
  if (data.type === 'read_receipt' && data.reader && data.lastReadId) {
    handlePeerMessage(data, 'relay')
  }
  if (data.type === 'read_receipt_request') {
    if (lastSentReadId && currentRoomCode) {
      const identity = getIdentity()
      if (identity) {
        const receipt = { type: 'read_receipt', reader: identity.pubkey, username: identity.username, lastReadId: lastSentReadId, ts: Date.now(), sig: '' }
        identitySign(JSON.stringify({ type: receipt.type, roomCode: currentRoomCode, reader: receipt.reader, lastReadId: receipt.lastReadId, ts: receipt.ts })).then(sig => {
          receipt.sig = sig
          sendToRelayRaw({ ...receipt, roomCode: currentRoomCode })
        }).catch(() => {})
      }
    }
  }
}

async function sendMessage() {
  const input = $('#input-message')
  if (!input || !input.value.trim()) return
  if (!currentRoomCode) return
  if (!isApproved) {
    toast('Wait for room approval before sending messages', 'info')
    return
  }
  const identity = getIdentity()
  const mutedList = currentRoomConfig?.muted_list || []
  if (identity && isMuted(mutedList, identity.pubkey)) {
    toast('You are muted in this room', 'error')
    return
  }

  const text = input.value.trim()

  try {
    const msg = await createChatMessage(currentRoomCode, text, currentRoomConfig)
    input.value = ''
    autoResizeTextarea(input)
    seenMessageIds.add(msg.id)
    broadcast({ ...msg, roomCode: currentRoomCode })
    sendToRelay({ ...msg, roomCode: currentRoomCode })
    await refreshMessageList()
  } catch (e) {
    // Draft is still in the textarea (cleared only on success above).
    toast('Failed to send: ' + e.message, 'error')
  }
}

function scrollToMessage(msgId) {
  const area = $('#message-area')
  if (!area || !msgId) return
  const el = area.querySelector(`[data-id="${msgId}"]`)
  if (!el) return
  el.scrollIntoView({ behavior: 'smooth', block: 'center' })
  el.classList.add('msg-highlight')
  setTimeout(() => el.classList.remove('msg-highlight'), 2000)
}

function renderActiveProposals() {
  const container = $('#active-proposals')
  if (!container) return
  container.innerHTML = ''

  pendingProposals = pendingProposals.filter(p => !p.resolved && p.expires > Date.now())
  for (const proposal of pendingProposals) {
    if (proposal.resolved || proposal.expires < Date.now()) continue
    const banner = document.createElement('div')
    banner.className = 'vote-banner'
    banner.dataset.proposalId = proposal.id

    const yesCount = (proposal.votes || []).filter(v => v.approve).length
    const noCount = (proposal.votes || []).filter(v => !v.approve).length
    const totalMembers = getApprovedMemberCount()
    const remaining = Math.max(0, Math.round((proposal.expires - Date.now()) / 60000))
    const identity = getIdentity()
    const myVote = (proposal.votes || []).find(v => v.voter === identity?.pubkey)

    const banBtn = proposal.action === 'join' && proposal.payload?.pubkey
      ? `<button class="btn btn-ghost btn-sm" data-ban-pubkey="${escapeAttr(proposal.payload.pubkey)}" data-ban-username="${escapeAttr(proposal.payload.username || '')}" title="Propose ban">🚫</button>`
      : ''

    const proposalAuthor = usernameHTML(proposal.author, proposal.username, knownPeers)
    let proposalText
    if (proposal.join_request) {
      proposalText = `Request: ${usernameHTML(proposal.payload.pubkey, proposal.payload.username, knownPeers)} is requesting to join this room`
    } else if (proposal.action === 'delete_message') {
      const delTarget = usernameHTML(proposal.payload.author, proposal.payload.username, knownPeers)
      proposalText = `${proposalAuthor} proposed: Delete ${delTarget}'s <a href="#" class="scroll-to-msg" data-msg-id="${escapeAttr(proposal.payload.message_id || '')}">message</a>`
    } else {
      proposalText = `${proposalAuthor} proposed: ${resolveUsernames(proposal.summary, proposal.payload)}`
    }

    banner.innerHTML = `
      <span class="proposal-text">${proposalText}</span>
      <span class="vote-info">${yesCount + noCount}/${totalMembers} voted · ${remaining}m left${myVote ? ` · you voted ${myVote.approve ? '👍' : '👎'}` : ''}</span>
      <div class="vote-btns">
        <button class="btn btn-ghost btn-sm${myVote?.approve ? ' active' : ''}" data-vote-yes="${escapeAttr(proposal.id)}">👍 ${yesCount}</button>
        <button class="btn btn-ghost btn-sm${myVote && !myVote.approve ? ' active' : ''}" data-vote-no="${escapeAttr(proposal.id)}">👎 ${noCount}</button>
        ${banBtn}
      </div>
    `
    container.appendChild(banner)
  }

  const activeCount = pendingProposals.filter(p => !p.resolved && p.expires > Date.now()).length
  const badge = $('#proposals-badge')
  if (badge) {
    badge.textContent = activeCount
    badge.style.display = activeCount > 0 ? 'flex' : 'none'
  }

  if ($('#proposals-panel')?.classList.contains('open')) renderProposalsPanel()
}

function renderProposalsPanel() {
  const list = $('#proposals-panel-list')
  if (!list) return
  list.innerHTML = ''
  const active = pendingProposals.filter(p => !p.resolved && p.expires > Date.now())
  if (active.length === 0) {
    list.innerHTML = '<p class="hint" style="text-align:center;padding:var(--sp-4) 0">No active proposals</p>'
    return
  }
  active.forEach(proposal => {
    const banner = document.createElement('div')
    banner.className = 'vote-banner'
    banner.dataset.proposalId = proposal.id

    const yesCount = (proposal.votes || []).filter(v => v.approve).length
    const noCount = (proposal.votes || []).filter(v => !v.approve).length
    const totalMembers = getApprovedMemberCount()
    const remaining = Math.max(0, Math.round((proposal.expires - Date.now()) / 60000))
    const identity = getIdentity()
    const myVote = (proposal.votes || []).find(v => v.voter === identity?.pubkey)

    const banBtn = proposal.action === 'join' && proposal.payload?.pubkey
      ? `<button class="btn btn-ghost btn-sm" data-ban-pubkey="${escapeAttr(proposal.payload.pubkey)}" data-ban-username="${escapeAttr(proposal.payload.username || '')}" title="Propose ban">🚫</button>`
      : ''

    const proposalAuthor = usernameHTML(proposal.author, proposal.username, knownPeers)
    let proposalText
    if (proposal.join_request) {
      proposalText = `Request: ${usernameHTML(proposal.payload.pubkey, proposal.payload.username, knownPeers)} is requesting to join this room`
    } else if (proposal.action === 'delete_message') {
      const delTarget = usernameHTML(proposal.payload.author, proposal.payload.username, knownPeers)
      proposalText = `${proposalAuthor} proposed: Delete ${delTarget}'s <a href="#" class="scroll-to-msg" data-msg-id="${escapeAttr(proposal.payload.message_id || '')}">message</a>`
    } else {
      proposalText = `${proposalAuthor} proposed: ${resolveUsernames(proposal.summary, proposal.payload)}`
    }

    banner.innerHTML = `
      <span class="proposal-text">${proposalText}</span>
      <span class="vote-info">${yesCount + noCount}/${totalMembers} voted · ${remaining}m left${myVote ? ` · you voted ${myVote.approve ? '👍' : '👎'}` : ''}</span>
      <div class="vote-btns">
        <button class="btn btn-ghost btn-sm${myVote?.approve ? ' active' : ''}" data-vote-yes="${escapeAttr(proposal.id)}">👍 ${yesCount}</button>
        <button class="btn btn-ghost btn-sm${myVote && !myVote.approve ? ' active' : ''}" data-vote-no="${escapeAttr(proposal.id)}">👎 ${noCount}</button>
        ${banBtn}
      </div>
    `
    list.appendChild(banner)
  })
}

async function wireEvents() {
  const usernameInput = $('#input-username')
  const getStartedBtn = $('#btn-get-started')

  usernameInput?.addEventListener('input', () => {
    getStartedBtn.disabled = !usernameInput.value.trim()
  })

  usernameInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !getStartedBtn.disabled) getStartedBtn.click()
  })

  getStartedBtn?.addEventListener('click', async () => {
    pendingUsername = usernameInput.value.trim()
    const secretcodeCb = $('#cb-enable-secretcode')
    const secretcodeInput = $('#input-secretcode')
    const secretcodeConfirmInput = $('#input-secretcode-confirm')
    let secretcode = null
    if (secretcodeCb?.checked) {
      const sc = secretcodeInput?.value || ''
      const scConfirm = secretcodeConfirmInput?.value || ''
      if (sc.length < 12) {
        toast('Secret phrase must be at least 12 characters', 'error')
        return
      }
      if (sc !== scConfirm) {
        toast('Secret phrases do not match', 'error')
        return
      }
      secretcode = sc
    }
    try {
      const identity = await createIdentity(pendingUsername, secretcode)
      pendingMnemonic = identity.mnemonic
      renderRecoveryPhrase(pendingMnemonic)
      showOverlay('recovery')
    } catch (e) {
      toast('Failed to create identity: ' + e.message, 'error')
    }
  })

  $('#btn-show-import')?.addEventListener('click', () => {
    renderImportGrid()
    showOverlay('import')
    setTimeout(() => $('.import-word-input')?.focus(), 100)
  })

  $('#import-words')?.addEventListener('input', debounce(async () => {
    const words = getImportWords()
    const restoreBtn = $('#btn-restore')
    const errEl = $('#import-error')
    if (words.length === 12 && await validateMnemonic(words)) {
      restoreBtn.disabled = false
      errEl.style.display = 'none'
    } else {
      restoreBtn.disabled = true
      if (words.length >= 12) {
        errEl.textContent = 'Invalid recovery phrase. Check your words.'
        errEl.style.display = 'block'
      } else {
        errEl.style.display = 'none'
      }
    }
  }, 300))

  $('#btn-restore')?.addEventListener('click', async () => {
    const words = getImportWords()
    if (words.length < 12) {
      toast('Enter all 12 words', 'error')
      return
    }
    if (!(await validateMnemonic(words))) {
      toast('Invalid recovery phrase — check your words', 'error')
      return
    }
    const importSecretcodeCb = $('#cb-import-secretcode')
    const importSecretcodeInput = $('#input-import-secretcode')
    let secretcode = null
    if (importSecretcodeCb?.checked && importSecretcodeInput?.value) {
      secretcode = importSecretcodeInput.value
    }
    try {
      await restoreIdentity(words, secretcode)
      toast('Identity restored!', 'success')
      showHome()
    } catch (e) {
      console.error('Restore failed:', e)
      toast('Restore failed: ' + e.message, 'error')
    }
  })

  $('#btn-back-welcome')?.addEventListener('click', () => showOverlay('welcome'))

  $('#btn-saved-phrase')?.addEventListener('click', () => {
    pendingMnemonic = null
    hideOverlay()
    showHome()
  })

  $('#btn-copy-phrase')?.addEventListener('click', () => {
    if (pendingMnemonic) {
      navigator.clipboard.writeText(pendingMnemonic.join(' ')).then(() => toast('Copied!', 'success')).catch(() => toast('Failed to copy', 'error'))
    }
  })

  // --- Secretcode toggle on welcome screen ---
  $('#cb-enable-secretcode')?.addEventListener('change', (e) => {
    const group = $('#welcome-secretcode-group')
    if (group) group.style.display = e.target.checked ? 'block' : 'none'
  })

  // --- Secretcode toggle on import screen ---
  $('#cb-import-secretcode')?.addEventListener('change', (e) => {
    const group = $('#import-secretcode-group')
    if (group) group.style.display = e.target.checked ? 'block' : 'none'
  })

  // --- Unlock overlay (for returning users with secretcode) ---
  $('#btn-unlock')?.addEventListener('click', async () => {
    const input = $('#input-unlock-secretcode')
    const errEl = $('#unlock-error')
    const secretcode = input?.value || ''
    if (!secretcode) {
      if (errEl) { errEl.textContent = 'Enter your secret phrase'; errEl.style.display = 'block' }
      return
    }
    try {
      const identity = await loadIdentity(secretcode)
      if (!identity || identity._needsSecretcode) {
        if (errEl) { errEl.textContent = 'Incorrect secret phrase'; errEl.style.display = 'block' }
        return
      }
      pendingIdentityStub = null
      await syncRoomsFromIndexedDB()
      renderSidebar(identity, getRooms())
      showView('room')
      showOverlay(null)
      showEmptyState(true)
      initMarkdown()
      if (pendingInviteCode) {
        const inviteCode = pendingInviteCode
        pendingInviteCode = null
        history.replaceState(null, '', location.pathname)
        await enterRoom(inviteCode)
      }
    } catch (e) {
      if (errEl) { errEl.textContent = 'Decryption failed'; errEl.style.display = 'block' }
    }
  })

  $('#input-unlock-secretcode')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#btn-unlock')?.click()
  })

  $('#btn-unlock-clear')?.addEventListener('click', async () => {
    if (await confirm('This will delete all your data. Continue?')) {
      await clearAllData()
      showOverlay('welcome')
    }
  })

  // --- Secretcode settings ---
  $('#btn-enable-secretcode')?.addEventListener('click', async () => {
    const input = $('#input-enable-secretcode')
    const confirmInput = $('#input-enable-secretcode-confirm')
    const errEl = $('#enable-secretcode-error')
    const sc = input?.value || ''
    const scConfirm = confirmInput?.value || ''
    if (sc.length < 12) {
      if (errEl) { errEl.textContent = 'Secret phrase must be at least 12 characters'; errEl.style.display = 'block' }
      return
    }
    if (sc !== scConfirm) {
      if (errEl) { errEl.textContent = 'Secret phrases do not match'; errEl.style.display = 'block' }
      return
    }
    try {
      await enableSecretcode(sc)
      toast('Secret phrase enabled!', 'success')
      updateSecretcodeSettingsUI()
    } catch (e) {
      toast('Failed: ' + e.message, 'error')
    }
  })

  $('#btn-change-secretcode')?.addEventListener('click', () => {
    const form = $('#secretcode-change-form')
    if (form) form.style.display = 'block'
  })
  $('#btn-change-secretcode-cancel')?.addEventListener('click', () => {
    const form = $('#secretcode-change-form')
    if (form) form.style.display = 'none'
  })
  $('#btn-change-secretcode-confirm')?.addEventListener('click', async () => {
    const oldInput = $('#input-old-secretcode')
    const newInput = $('#input-new-secretcode')
    const confirmInput = $('#input-new-secretcode-confirm')
    const errEl = $('#change-secretcode-error')
    const oldSc = oldInput?.value || ''
    const newSc = newInput?.value || ''
    const newScConfirm = confirmInput?.value || ''
    if (newSc.length < 12) {
      if (errEl) { errEl.textContent = 'New phrase must be at least 12 characters'; errEl.style.display = 'block' }
      return
    }
    if (newSc !== newScConfirm) {
      if (errEl) { errEl.textContent = 'New phrases do not match'; errEl.style.display = 'block' }
      return
    }
    try {
      await changeSecretcode(oldSc, newSc)
      toast('Secret phrase changed!', 'success')
      const form = $('#secretcode-change-form')
      if (form) form.style.display = 'none'
    } catch (e) {
      if (errEl) { errEl.textContent = e.message; errEl.style.display = 'block' }
    }
  })

  $('#btn-disable-secretcode')?.addEventListener('click', () => {
    const form = $('#secretcode-disable-form')
    if (form) form.style.display = 'block'
  })
  $('#btn-disable-secretcode-cancel')?.addEventListener('click', () => {
    const form = $('#secretcode-disable-form')
    if (form) form.style.display = 'none'
  })
  $('#btn-disable-secretcode-confirm')?.addEventListener('click', async () => {
    const input = $('#input-disable-secretcode')
    const errEl = $('#disable-secretcode-error')
    const sc = input?.value || ''
    try {
      await disableSecretcode(sc)
      toast('Secret phrase removed', 'success')
      const form = $('#secretcode-disable-form')
      if (form) form.style.display = 'none'
      updateSecretcodeSettingsUI()
    } catch (e) {
      if (errEl) { errEl.textContent = e.message; errEl.style.display = 'block' }
    }
  })

  $('#btn-new-room')?.addEventListener('click', () => { showModal('newroom'); const inp = $('#input-room-name'); if (inp) inp.value = '' })

  $('#input-room-name')?.addEventListener('input', (e) => {
    $('#btn-newroom-confirm').disabled = !e.target.value.trim()
  })

  $('#input-room-name')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !$('#btn-newroom-confirm').disabled) {
      e.preventDefault()
      $('#btn-newroom-confirm').click()
    }
  })

  $('#btn-newroom-confirm')?.addEventListener('click', async () => {
    const name = $('#input-room-name').value.trim()
    if (!name) return
    hideModal('newroom')
    const code = generateRoomCode()
    const identity = getIdentity()
    await updateConfig(code, { name, creator: identity?.pubkey || '', allow_list: identity?.pubkey ? [identity.pubkey] : [] })
    await addRoom(code, name, 'active')
    toast(`Room created! Code: ${formatRoomCode(code)}`, 'success')
    await enterRoom(code)
  })

  $('#btn-newroom-cancel')?.addEventListener('click', () => hideModal('newroom'))

  $('#btn-join-room')?.addEventListener('click', () => {
    $('#input-join-code').value = ''
    $('#btn-join-confirm').disabled = true
    showModal('join')
  })

  $('#input-join-code')?.addEventListener('input', (e) => {
    const raw = e.target.value
    const clean = normalizeRoomCode(raw)
    if (clean.length > 0) {
      e.target.value = formatRoomCode(clean)
    }
    $('#btn-join-confirm').disabled = clean.length < 10
  })

  $('#input-join-code')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !$('#btn-join-confirm').disabled) {
      $('#btn-join-confirm').click()
    }
  })

  $('#btn-join-confirm')?.addEventListener('click', async () => {
    const code = normalizeRoomCode($('#input-join-code').value)
    if (code.length !== 10) return
    hideModal('join')
    await enterRoom(code)
  })

  $('#btn-join-cancel')?.addEventListener('click', () => hideModal('join'))

  const roomList = $('#room-list-items')
  if (roomList) {
    roomList.addEventListener('click', async (e) => {
      const leaveBtn = e.target.closest('.sidebar-room-leave')
      if (leaveBtn) {
        e.stopPropagation()
        e.preventDefault()
        const code = leaveBtn.dataset.leaveRoom
        if (code) {
          const room = getRooms().find(r => r.code === code)
          const isPending = room?.status === 'pending'
          const config = code === currentRoomCode ? currentRoomConfig : null
          const onAllowList = config && (config.allow_list || []).includes(getIdentity()?.pubkey)
          const msg = isPending 
            ? 'This will cancel your join request and remove the room. You can rejoin later.'
            : onAllowList
              ? 'You will leave this room. Since you\'re an approved member, you can rejoin without needing approval.'
              : 'You will be removed from this room. You will need to request to join again.'
          const ok = await confirm('Leave room?', msg)
          if (!ok) return
          const wasCurrent = currentRoomCode === code
          if (wasCurrent) {
            if (joinExpiryTimer) { clearTimeout(joinExpiryTimer); joinExpiryTimer = null }
            await leaveRoom()
          }
          await removeRoom(code)
          if (wasCurrent) {
            currentRoomCode = null
            currentRoomConfig = null
            knownPeers.clear()
            peerPubkeys.clear()
            pendingJoins.clear()
            clearPeerKEMData()
            pendingProposals = []
            seenMessageIds.clear()
            readReceipts.clear()
            lastSentReadId = null
            isApproved = true
            const overlay = document.getElementById('approval-overlay')
            if (overlay) overlay.style.display = 'none'
            showHome()
          }
          const identity = getIdentity()
          if (identity) renderSidebar(identity, getRooms())
        }
        return
      }
      const roomEl = e.target.closest('.sidebar-room')
      if (roomEl && roomEl.dataset.roomCode) {
        showView('room')
        enterRoom(roomEl.dataset.roomCode).catch(e => console.warn('enterRoom failed:', e))
        closeMobileSidebar()
      }
    })
  }

  $('#btn-leave-room')?.addEventListener('click', async () => {
    const code = currentRoomCode
    if (!code) return
    const room = getRooms().find(r => r.code === code)
    const isPending = room?.status === 'pending'
    const onAllowList = (currentRoomConfig?.allow_list || []).includes(getIdentity()?.pubkey)
    const msg = isPending
      ? 'This will cancel your join request and remove the room. You can rejoin later.'
      : onAllowList
        ? 'You will leave this room. Since you\'re an approved member, you can rejoin without needing approval.'
        : 'You will be removed from this room. You will need to request to join again.'
    const ok = await confirm('Leave room?', msg)
    if (!ok) return
    if (joinExpiryTimer) { clearTimeout(joinExpiryTimer); joinExpiryTimer = null }
    await leaveRoom()
    await removeRoom(code)
    currentRoomCode = null
    currentRoomConfig = null
    knownPeers.clear()
    peerPubkeys.clear()
    pendingJoins.clear()
    clearPeerKEMData()
    pendingProposals = []
    seenMessageIds.clear()
    readReceipts.clear()
    lastSentReadId = null
    isApproved = true
    const overlay = document.getElementById('approval-overlay')
    if (overlay) overlay.style.display = 'none'
    showHome()
  })

  $('#btn-back-home-waiting')?.addEventListener('click', () => {
    if (joinExpiryTimer) { clearTimeout(joinExpiryTimer); joinExpiryTimer = null }
    const overlay = document.getElementById('approval-overlay')
    if (overlay) overlay.style.display = 'none'
    showHome()
  })

  $('#btn-cancel-join')?.addEventListener('click', async () => {
    const ok = await confirm('Cancel join request?', 'You will be removed from the waiting list and will need to request to join again.')
    if (!ok) return
    if (joinExpiryTimer) { clearTimeout(joinExpiryTimer); joinExpiryTimer = null }
    const code = currentRoomCode
    await leaveRoom()
    if (code) await removeRoom(code)
    currentRoomCode = null
    currentRoomConfig = null
    knownPeers.clear()
    peerPubkeys.clear()
    pendingJoins.clear()
    clearPeerKEMData()
    pendingProposals = []
    seenMessageIds.clear()
    readReceipts.clear()
    lastSentReadId = null
    isApproved = true
    const overlay = document.getElementById('approval-overlay')
    if (overlay) overlay.style.display = 'none'
    showHome()
  })

  $('#room-code')?.addEventListener('click', async () => {
    if (currentRoomCode) {
      try {
        await navigator.clipboard.writeText(formatRoomCode(currentRoomCode))
        toast('Room code copied!', 'success')
      } catch { toast('Failed to copy', 'error') }
    }
  })

  $('#btn-copy-code')?.addEventListener('click', async () => {
    if (currentRoomCode) {
      try {
        const url = location.origin + location.pathname + '#' + normalizeRoomCode(currentRoomCode)
        await navigator.clipboard.writeText(url)
        toast('Invite link copied!', 'success')
      } catch { toast('Failed to copy', 'error') }
    }
  })

  document.addEventListener('click', async (e) => {
    const mention = e.target.closest('.mention')
    if (!mention) return
    e.stopImmediatePropagation()

    const type = mention.dataset.mention

    if (type === 'room') {
      if (!currentRoomCode) return
      try {
        await navigator.clipboard.writeText(formatRoomCode(currentRoomCode))
        toast('Room code copied!', 'success')
      } catch { toast('Failed to copy', 'error') }
      return
    }

    if (type === 'user' || type === 'key') {
      const pubkey = mention.dataset.pubkey
      if (!pubkey) return

      // Full pubkey mentions copy the username (you already see the key)
      if (mention.dataset.action === 'copy-username') {
        const peer = knownPeers?.get(pubkey)
        const username = peer?.username
        if (username) {
          try {
            await navigator.clipboard.writeText(username)
            toast(`Username "${username}" copied!`, 'success')
          } catch { toast('Failed to copy', 'error') }
          return
        }
        // fall through to copy pubkey if username isn't known
      }

      try {
        await navigator.clipboard.writeText(pubkey)
        toast('Public key copied!', 'success')
      } catch { toast('Failed to copy', 'error') }
      return
    }
  })

  $('#btn-members')?.addEventListener('click', () => {
    const panel = $('#members-panel')
    panel.classList.toggle('open')
    if (panel.classList.contains('open')) {
      refreshMembersPanel()
      scheduleMemberExpiryCheck()
    } else {
      clearTimeout(memberExpiryTimer)
      memberExpiryTimer = null
    }
  })

  $('#btn-proposals')?.addEventListener('click', () => {
    const panel = $('#proposals-panel')
    panel.classList.toggle('open')
    if (panel.classList.contains('open')) renderProposalsPanel()
  })

  $('#btn-close-proposals')?.addEventListener('click', () => {
    $('#proposals-panel')?.classList.remove('open')
  })

  document.addEventListener('click', async (e) => {
    const author = e.target.closest('[data-pubkey]')
    if (author) {
      const pubkey = author.dataset.pubkey
      if (pubkey) {
        navigator.clipboard.writeText(pubkey).then(() => toast('Public key copied!', 'success')).catch(() => toast('Failed to copy', 'error'))
      }
      return
    }

    const delBtn = e.target.closest('[data-delete-msg]')
    if (delBtn && currentRoomCode) {
      const ok = await confirm('Propose message deletion?', 'This will create a vote for all members to decide.')
      if (ok) {
        const me = getIdentity()
        const pBanList = currentRoomConfig?.proposal_ban_list || []
        const pBan = pBanList.find(b => b.pubkey === me?.pubkey)
        if (pBan && (pBan.expires === null || pBan.expires > Date.now())) {
          toast('Your proposal rights have been revoked in this room', 'error')
          return
        }
        const activeCount = pendingProposals.filter(p => p.author === me?.pubkey && !p.resolved && p.expires > Date.now()).length
        const maxProposals = currentRoomConfig?.max_proposals || 3
        if (activeCount >= maxProposals) {
          toast(`Too many active proposals (max ${maxProposals})`, 'error')
          return
        }
        try {
          const msgEl = delBtn.closest('.message')
          const msgTextEl = msgEl?.querySelector('.msg-text')
          const preview = (msgTextEl?.textContent || '').trim().slice(0, 120)
          const proposal = await createProposal(currentRoomCode, 'moderation', 'delete_message', {
            message_id: delBtn.dataset.deleteMsg,
            author: delBtn.dataset.deleteAuthor,
            username: delBtn.dataset.deleteUsername,
            pubkey: delBtn.dataset.deleteAuthor,
            preview
          })
          pendingProposals.push(proposal)
          broadcast({ ...proposal, roomCode: currentRoomCode })
          renderActiveProposals()
          toast('Deletion proposal created', 'success')
        } catch (err) {
          toast('Failed: ' + err.message, 'error')
        }
      }
    }
  })

  $('#btn-close-members')?.addEventListener('click', () => {
    $('#members-panel').classList.remove('open')
    clearTimeout(memberExpiryTimer)
    memberExpiryTimer = null
  })

  const msgInput = $('#input-message')
  msgInput?.addEventListener('input', () => {
    autoResizeTextarea(msgInput)
    if (!currentRoomCode || !isApproved) return
    const now = Date.now()
    if (now - lastTypingBroadcast < TYPING_BROADCAST_INTERVAL) {
      if (typingTimer) clearTimeout(typingTimer)
      typingTimer = setTimeout(() => { typingTimer = null }, TYPING_TIMEOUT)
      return
    }
    lastTypingBroadcast = now
    broadcast({ type: 'typing', roomCode: currentRoomCode, author: getIdentity()?.pubkey, username: getIdentity()?.username, ts: now })
    if (typingTimer) clearTimeout(typingTimer)
    typingTimer = setTimeout(() => { typingTimer = null }, TYPING_TIMEOUT)
  })
  msgInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      sendMessage()
    }
  })

  $('#btn-send')?.addEventListener('click', sendMessage)

  const imgInput = $('#input-image')
  $('#btn-img')?.addEventListener('click', () => imgInput?.click())
  imgInput?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    await handleFileUpload(file)
    e.target.value = ''
  })

  msgInput?.addEventListener('paste', async (e) => {
    const items = e.clipboardData?.items
    if (!items) return
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        e.preventDefault()
        const file = item.getAsFile()
        if (!file) continue
        await handleImageFile(file)
        return
      }
    }
  })

  const inputArea = document.querySelector('.message-input-area')
  if (inputArea) {
    inputArea.addEventListener('dragover', (e) => {
      if (e.dataTransfer?.types?.includes('Files')) {
        e.preventDefault()
        inputArea.classList.add('drag-over')
      }
    })
    inputArea.addEventListener('dragleave', (e) => {
      if (!inputArea.contains(e.relatedTarget)) inputArea.classList.remove('drag-over')
    })
    inputArea.addEventListener('drop', async (e) => {
      inputArea.classList.remove('drag-over')
      const file = e.dataTransfer?.files?.[0]
      if (!file) return
      e.preventDefault()
      await handleFileUpload(file)
    })
  }

  $('#btn-propose')?.addEventListener('click', () => {
    if (!currentRoomCode || !isApproved) return
    renderProposalFields()
    showModal('proposal')
  })

  $$('#speed-toggle .btn').forEach(btn => {
    btn.addEventListener('click', () => {
      $$('#speed-toggle .btn').forEach(b => b.classList.remove('active'))
      btn.classList.add('active')
      proposalSpeed = btn.dataset.speed
    })
  })

  $('#btn-proposal-cancel')?.addEventListener('click', () => hideModal('proposal'))

  $('#btn-proposal-submit')?.addEventListener('click', async () => {
    if (!currentRoomCode || !isApproved) return
    const identity = getIdentity()
    const pBanList = currentRoomConfig?.proposal_ban_list || []
    const pBan = pBanList.find(b => b.pubkey === identity?.pubkey)
    if (pBan && (pBan.expires === null || pBan.expires > Date.now())) {
      toast('Your proposal rights have been revoked in this room', 'error')
      return
    }
    const activeCount = pendingProposals.filter(p => p.author === identity?.pubkey && !p.resolved && p.expires > Date.now()).length
    const maxProposals = currentRoomConfig?.max_proposals || 3
    if (activeCount >= maxProposals) {
      toast(`Too many active proposals (max ${maxProposals})`, 'error')
      return
    }
    const category = $('#select-proposal-category').value
    const action = $('#select-proposal-action')?.value || 'change_name'
    const payload = getProposalPayload(action)
    if (!payload) { toast('Fill in the proposal details', 'error'); return }
    try {
      const proposal = await createProposal(currentRoomCode, category, action, payload, proposalSpeed)
      pendingProposals.push(proposal)
      broadcast({ ...proposal, roomCode: currentRoomCode })
      sendToRelay({ ...proposal, roomCode: currentRoomCode })
      hideModal('proposal')
      toast('Proposal submitted!', 'success')
      renderActiveProposals()
    } catch (e) {
      toast('Failed: ' + e.message, 'error')
    }
  })

  document.addEventListener('click', (e) => {
    const yesBtn = e.target.closest('[data-vote-yes]')
    const noBtn = e.target.closest('[data-vote-no]')
    const banBtn = e.target.closest('[data-ban-pubkey]')
    const scrollBtn = e.target.closest('.scroll-to-msg')
    if (yesBtn) handleVote(yesBtn.dataset.voteYes, true)
    if (noBtn) handleVote(noBtn.dataset.voteNo, false)
    if (banBtn) {
      const pubkey = banBtn.dataset.banPubkey
      const username = banBtn.dataset.banUsername || ''
      showBanModal(pubkey, username)
    }
    if (scrollBtn) {
      e.preventDefault()
      scrollToMessage(scrollBtn.dataset.msgId)
    }
  })

  $('#btn-back-home')?.addEventListener('click', () => {
    if (window.innerWidth <= 900) {
      openMobileSidebar()
    } else {
      showHome()
    }
  })

  $('#btn-back-settings')?.addEventListener('click', () => {
    showView('room')
    showEmptyState(!currentRoomCode)
    if (currentRoomCode) refreshMessageList()
  })

  $('#btn-update-username')?.addEventListener('click', async () => {
    const name = $('#settings-username').value.trim()
    if (name) {
      await updateUsername(name)
      const identity = getIdentity()
      if (identity?.pubkey) {
        knownPeers.set(identity.pubkey, { pubkey: identity.pubkey, username: identity.username })
      }
      renderSidebar(getIdentity(), getRooms())
      if (currentRoomCode) await refreshMessageList()
      toast('Username updated!', 'success')
    }
  })

  let phraseRevealed = false
  $('#btn-reveal-phrase')?.addEventListener('click', () => {
    const identity = getIdentity()
    if (!identity?.mnemonic) return
    phraseRevealed = !phraseRevealed
    renderSettingsRecovery(identity.mnemonic, phraseRevealed)
    $('#btn-reveal-phrase').textContent = phraseRevealed ? 'Hide' : 'Reveal'
  })

  $('#btn-add-relay')?.addEventListener('click', async () => {
    let url = $('#input-relay-url').value.trim()
    if (!url || !(url.startsWith('wss://') || url.startsWith('ws://'))) { toast('Invalid relay URL (must start with ws:// or wss://)', 'error'); return }
    // The relay WebSocket endpoint lives at /ws/ — a bare host URL (as the
    // old placeholder suggested) connects to the info page and fails.
    try {
      const u = new URL(url)
      if (u.pathname === '/' || u.pathname === '') u.pathname = '/ws/'
      url = u.href
    } catch { toast('Invalid relay URL', 'error'); return }
    const usageKey = $('#input-relay-usage-key')?.value?.trim() || ''
    const rc = currentRoomCode || 'global'
    const relays = getRelays(rc)
    if (!relays.includes(url)) {
      relays.push(url)
      await setRelays(rc, relays)
      if (usageKey) await setRelayUsageKey(url, usageKey)
      renderRelays(relays)
      $('#input-relay-url').value = ''
      const keyInput = $('#input-relay-usage-key')
      if (keyInput) keyInput.value = ''
      toast('Relay added', 'success')
      // Connect immediately when already in a room: previously the relay
      // was only saved, and nothing connected until the next room entry —
      // which read as "relay connection failing" with zero server hits.
      if (currentRoomCode) {
        try {
          await connectRelay(url, currentRoomCode, handleRelayMessage, getIdentity, identitySign, usageKey || getRelayUsageKey(url))
          toast('Relay connected', 'success')
          requestRelaySync(currentRoomCode, 0)
        } catch (e) {
          toast('Relay connection failed: ' + (e?.message || e), 'error')
        }
      }
    }
  })

  on('[data-remove-relay]', 'click', async (e, el) => {
    const idx = parseInt(el.dataset.removeRelay)
    const rc = currentRoomCode || 'global'
    const relays = getRelays(rc)
    relays.splice(idx, 1)
    await setRelays(rc, relays)
    renderRelays(relays)
  })

  const imgbbInput = $('#input-imgbb-key')
  if (imgbbInput) imgbbInput.value = getImgbbKey()
  $('#btn-save-imgbb')?.addEventListener('click', () => {
    const key = imgbbInput?.value?.trim() || ''
    setImgbbKey(key)
    toast(key ? 'imgbb API key saved' : 'imgbb API key removed', 'success')
  })

  const slinkInput = $('#input-slink-key')
  if (slinkInput) slinkInput.value = getSlinkKey()
  const slinkUrlInput = $('#input-slink-url')
  if (slinkUrlInput) slinkUrlInput.value = getSlinkUrl()
  $('#btn-save-slink')?.addEventListener('click', () => {
    const key = slinkInput?.value?.trim() || ''
    setSlinkKey(key)
    const url = slinkUrlInput?.value?.trim() || ''
    setSlinkUrl(url)
    toast('Slink settings saved', 'success')
  })

  // P2P Signaling settings
  let p2pManageType = null  // 'nostr' or 'torrent'
  let p2pDraftItems = null  // working copy edited by add/remove, persisted on Save
  
  function renderP2PToggles() {
    const nostrOverride = getNostrOverride()
    const torrentOverride = getTorrentOverride()
    const stunOverride = getStunOverride()
    const turnOverride = getTurnOverride()

    const nostrCheckbox = $('#toggle-nostr-override')
    const nostrStatus = $('#nostr-override-status')
    const nostrBtn = $('#btn-manage-nostr')

    const torrentCheckbox = $('#toggle-torrent-override')
    const torrentStatus = $('#torrent-override-status')
    const torrentBtn = $('#btn-manage-torrent')

    const stunCheckbox = $('#toggle-stun-override')
    const stunStatus = $('#stun-override-status')
    const stunBtn = $('#btn-manage-stun')

    const turnCheckbox = $('#toggle-turn-override')
    const turnStatus = $('#turn-override-status')
    const turnBtn = $('#btn-manage-turn')

    if (nostrCheckbox) nostrCheckbox.checked = nostrOverride
    if (nostrStatus) nostrStatus.textContent = nostrOverride ? 'Using curated' : 'Using Trystero defaults'
    if (nostrBtn) nostrBtn.style.display = nostrOverride ? 'inline-flex' : 'none'

    if (torrentCheckbox) torrentCheckbox.checked = torrentOverride
    if (torrentStatus) torrentStatus.textContent = torrentOverride ? 'Using curated' : 'Using Trystero defaults'
    if (torrentBtn) torrentBtn.style.display = torrentOverride ? 'inline-flex' : 'none'

    if (stunCheckbox) stunCheckbox.checked = stunOverride
    if (stunStatus) stunStatus.textContent = stunOverride ? 'Using custom' : 'Using defaults'
    if (stunBtn) stunBtn.style.display = stunOverride ? 'inline-flex' : 'none'

    if (turnCheckbox) turnCheckbox.checked = turnOverride
    if (turnStatus) turnStatus.textContent = turnOverride ? 'Using custom' : 'Using defaults'
    if (turnBtn) turnBtn.style.display = turnOverride ? 'inline-flex' : 'none'
  }
  
  function renderP2PManageList(items) {
    const list = $('#p2p-manage-list')
    if (!list) return
    if (items.length === 0) {
      list.innerHTML = '<p class="hint" style="text-align:center;padding:20px 0">No servers configured</p>'
      return
    }
    list.innerHTML = items.map((item, i) => {
      const url = typeof item === 'string' ? item : (item?.url || '')
      const hasCreds = typeof item === 'object' && item?.username
      const display = hasCreds ? `${url} (${item.username})` : url
      return `
        <div class="relay-item" style="margin-bottom:4px">
          <span style="font-size:.8rem">${escapeHtml(display)}</span>
          <button class="btn btn-ghost btn-sm" data-remove-p2p="${i}" style="padding:2px 8px">✕</button>
        </div>
      `
    }).join('')
  }
  
function openP2PModal(type) {
    p2pManageType = type
    {
      const src = type === 'nostr' ? getNostrRelays() : type === 'torrent' ? getTorrentTrackers() : type === 'stun' ? getStunServers() : getTurnServers()
      p2pDraftItems = src.map(x => (x && typeof x === 'object') ? { ...x } : x)
    }
    const title = $('#p2p-manage-title')
    const input = $('#input-p2p-url')
    const csvInput = $('#input-p2p-csv')
    const turnCreds = $('#turn-credentials')

    if (type === 'nostr') {
      if (title) title.textContent = 'Manage Nostr Relays'
      if (input) input.placeholder = 'wss://relay.example.com'
      renderP2PManageList(p2pDraftItems || [])
      if (turnCreds) turnCreds.style.display = 'none'
    } else if (type === 'torrent') {
      if (title) title.textContent = 'Manage Torrent Trackers'
      if (input) input.placeholder = 'wss://tracker.example.com'
      renderP2PManageList(p2pDraftItems || [])
      if (turnCreds) turnCreds.style.display = 'none'
    } else if (type === 'stun') {
      if (title) title.textContent = 'Manage STUN Servers'
      if (input) input.placeholder = 'stun:stun.example.com:3478'
      renderP2PManageList(p2pDraftItems || [])
      if (turnCreds) turnCreds.style.display = 'none'
    } else if (type === 'turn') {
      if (title) title.textContent = 'Manage TURN Servers'
      if (input) input.placeholder = 'turn:turn.example.com:3478 or turns:...'
      renderP2PManageList(p2pDraftItems || [])
      if (turnCreds) turnCreds.style.display = 'block'
    }

    if (input) input.value = ''
    if (csvInput) csvInput.value = ''
    showModal('p2p-manage')
  }

  $('#toggle-nostr-override')?.addEventListener('change', (e) => {
    setNostrOverride(e.target.checked)
    renderP2PToggles()
  })
  
$('#toggle-torrent-override')?.addEventListener('change', (e) => {
    setTorrentOverride(e.target.checked)
    renderP2PToggles()
  })

  $('#toggle-stun-override')?.addEventListener('change', (e) => {
    setStunOverride(e.target.checked)
    renderP2PToggles()
  })

  $('#toggle-turn-override')?.addEventListener('change', (e) => {
    setTurnOverride(e.target.checked)
    renderP2PToggles()
  })

  $('#btn-manage-nostr')?.addEventListener('click', () => openP2PModal('nostr'))
  $('#btn-manage-torrent')?.addEventListener('click', () => openP2PModal('torrent'))
  $('#btn-manage-stun')?.addEventListener('click', () => openP2PModal('stun'))
  $('#btn-manage-turn')?.addEventListener('click', () => openP2PModal('turn'))

  $('#btn-p2p-add')?.addEventListener('click', () => {
    const input = $('#input-p2p-url')
    const url = input?.value?.trim()
    if (!url) return

    let items
    if (p2pManageType === 'nostr' || p2pManageType === 'torrent') {
      if (!url.startsWith('wss://')) {
        toast('URL must start with wss://', 'error')
        return
      }
      items = p2pDraftItems
      if (!items.includes(url)) {
        items.push(url)
      }
    } else if (p2pManageType === 'stun') {
      if (!url.startsWith('stun:')) {
        toast('STUN URL must start with stun:', 'error')
        return
      }
      items = p2pDraftItems
      if (!items.includes(url)) {
        items.push(url)
      }
    } else if (p2pManageType === 'turn') {
      if (!url.startsWith('turn:') && !url.startsWith('turns:')) {
        toast('TURN URL must start with turn: or turns:', 'error')
        return
      }
      items = p2pDraftItems
      const username = $('#input-turn-username')?.value?.trim()
      const password = $('#input-turn-password')?.value?.trim()

      const newServer = { url }
      if (username) newServer.username = username
      if (password) newServer.credential = password

      const exists = items.some(s => s.url === url && s.username === username)
      if (!exists) {
        items.push(newServer)
      }

      $('#input-turn-username').value = ''
      $('#input-turn-password').value = ''
    }

    if (items) {
      renderP2PManageList(items)
      if (input) input.value = ''
    }
  })
  
on('[data-remove-p2p]', 'click', (e, el) => {
    const idx = parseInt(el.dataset.removeP2p)
    let items = p2pDraftItems
    if (items && items[idx]) {
      items.splice(idx, 1)
      renderP2PManageList(items)
    }
  })
  
  $('#btn-p2p-save')?.addEventListener('click', async () => {
    const csvInput = $('#input-p2p-csv')
    const csvText = csvInput?.value?.trim()

    if (p2pManageType === 'nostr') {
      let items = p2pDraftItems || getNostrRelays()
      if (csvText) {
        const lines = csvText.split(/[\n,]/).map(s => s.trim()).filter(s => s.startsWith('wss://'))
        for (const url of lines) { if (!items.includes(url)) items.push(url) }
      }
      await setNostrRelays(items)
    } else if (p2pManageType === 'torrent') {
      let items = p2pDraftItems || getTorrentTrackers()
      if (csvText) {
        const lines = csvText.split(/[\n,]/).map(s => s.trim()).filter(s => s.startsWith('wss://'))
        for (const url of lines) { if (!items.includes(url)) items.push(url) }
      }
      await setTorrentTrackers(items)
    } else if (p2pManageType === 'stun') {
      let items = p2pDraftItems || getStunServers()
      if (csvText) {
        const lines = csvText.split(/[\n,]/).map(s => s.trim()).filter(s => s.startsWith('stun:'))
        for (const url of lines) { if (!items.includes(url)) items.push(url) }
      }
      await setStunServers(items)
    } else if (p2pManageType === 'turn') {
      await setTurnServers(p2pDraftItems || getTurnServers())
    }

    hideModal('p2p-manage')
  })
  
  $('#btn-p2p-cancel')?.addEventListener('click', () => hideModal('p2p-manage'))
  
  function updateSecretcodeSettingsUI() {
    const enabled = isSecretcodeEnabled()
    const enabledUi = $('#secretcode-enabled-ui')
    const disabledUi = $('#secretcode-disabled-ui')
    const statusText = $('#secretcode-status-text')
    if (enabled) {
      if (enabledUi) enabledUi.style.display = 'block'
      if (disabledUi) disabledUi.style.display = 'none'
      if (statusText) statusText.textContent = 'Identity is protected with a secret phrase'
    } else {
      if (enabledUi) enabledUi.style.display = 'none'
      if (disabledUi) disabledUi.style.display = 'block'
      if (statusText) statusText.textContent = 'Identity is not protected with a secret phrase'
    }
  }

  function openSettings() {
    const identity = getIdentity()
    if (identity) {
      $('#settings-username').value = identity.username
      const pkField = $('#settings-pubkey')
      if (pkField) pkField.value = identity.pubkey
    }
    renderRelays(getRelays(currentRoomCode || 'global'))
    renderSettingsRecovery([], false)
    renderP2PToggles()
    renderAccentPicker(getAccentColor())
    updateSecretcodeSettingsUI()
    showView('settings')
    showEmptyState(false)
    closeMobileSidebar()
  }

  $$('details').forEach(d => {
    const summary = d.querySelector('summary')
    const content = d.querySelector('.details-content')
    if (!summary || !content) return
    let animating = false
    summary.addEventListener('click', e => {
      e.preventDefault()
      if (animating) return
      animating = true
      const opening = !d.open
      if (opening) {
        d.open = true
        content.style.maxHeight = '0px'
        content.style.opacity = '0'
        content.offsetHeight
        content.style.maxHeight = content.scrollHeight + 'px'
        content.style.opacity = '1'
      } else {
        const h = content.scrollHeight
        d.classList.add('closing')
        content.style.maxHeight = h + 'px'
        content.style.opacity = '1'
        content.offsetHeight
        content.style.maxHeight = '0px'
        content.style.opacity = '0'
      }
      let done = false
      const finish = () => {
        if (done) return
        done = true
        if (!opening) {
          d.classList.remove('closing')
          d.removeAttribute('open')
        }
        content.style.maxHeight = ''
        content.style.opacity = ''
        content.style.overflow = ''
        animating = false
      }
      content.addEventListener('transitionend', function handler(ev) {
        if (ev.target !== content || ev.propertyName !== 'max-height') return
        content.removeEventListener('transitionend', handler)
        finish()
      })
      setTimeout(finish, 400)
    })
  })

  $('#btn-sidebar-settings')?.addEventListener('click', (e) => {
    e.stopPropagation()
    openSettings()
  })

  const p2pPanel = $('#p2p-status-panel')
  $('#btn-p2p-status')?.addEventListener('click', (e) => {
    e.stopPropagation()
    if (p2pPanel) {
      p2pPanel.classList.toggle('open')
      if (p2pPanel.classList.contains('open')) renderP2PStatus()
    }
  })
  $('#btn-close-p2p')?.addEventListener('click', () => {
    p2pPanel?.classList.remove('open')
  })
  document.addEventListener('click', (e) => {
    if (p2pPanel?.classList.contains('open') && !e.target.closest('#p2p-status-panel') && !e.target.closest('#btn-p2p-status')) {
      p2pPanel.classList.remove('open')
    }
  })

  document.addEventListener('click', (e) => {
    if (e.target.closest('#status-config-verify')) {
      renderConfigDebug()
      showModal('config-debug')
    }
  })
  $('#btn-config-debug-close')?.addEventListener('click', () => hideModal('config-debug'))
  $('#btn-config-verify')?.addEventListener('click', () => {
    requestConfigFromPeers()
    toast('Config verification requested', 'info')
  })

  $('#sidebar-user')?.addEventListener('click', openSettings)

  $('#sidebar-pubkey')?.addEventListener('click', (e) => {
    e.stopPropagation()
    const identity = getIdentity()
    if (identity?.pubkey) {
      navigator.clipboard.writeText(identity.pubkey).then(() => toast('Public key copied', 'success')).catch(() => toast('Failed to copy', 'error'))
    }
  })

  $('#btn-copy-pubkey')?.addEventListener('click', () => {
    const identity = getIdentity()
    if (identity?.pubkey) {
      navigator.clipboard.writeText(identity.pubkey).then(() => toast('Public key copied', 'success')).catch(() => toast('Failed to copy', 'error'))
    }
  })

  $('#btn-theme-dark')?.addEventListener('click', () => setTheme('dark'))
  $('#btn-theme-light')?.addEventListener('click', () => setTheme('light'))
  $('#btn-theme-system')?.addEventListener('click', () => setTheme('system'))
  
  on('.accent-swatch', 'click', (e, el) => {
    const color = el.dataset.accent
    if (color) {
      setAccentColor(color)
      applyAccentColor(color)
      renderAccentPicker(color)
    }
  })

  const setPingActive = (on) => {
    $('#btn-ping-on')?.classList.toggle('active', on)
    $('#btn-ping-off')?.classList.toggle('active', !on)
  }
  setPingActive(getPingEnabled())
  $('#btn-ping-on')?.addEventListener('click', () => { setPingEnabled(true); setPingActive(true) })
  $('#btn-ping-off')?.addEventListener('click', () => { setPingEnabled(false); setPingActive(false) })

  $('#btn-bubble-flat')?.addEventListener('click', () => {
    setBubbleMode(false)
    document.getElementById('message-area')?.classList.remove('bubble-mode')
    $('#btn-bubble-flat')?.classList.add('active')
    $('#btn-bubble-bubbles')?.classList.remove('active')
  })
  $('#btn-bubble-bubbles')?.addEventListener('click', () => {
    setBubbleMode(true)
    document.getElementById('message-area')?.classList.add('bubble-mode')
    $('#btn-bubble-bubbles')?.classList.add('active')
    $('#btn-bubble-flat')?.classList.remove('active')
  })
  


  $('#btn-clear-data')?.addEventListener('click', async () => {
    const ok = await confirm('Clear All Data?', 'This will permanently delete your identity and all messages. This cannot be undone.')
    if (ok) {
      await leaveRoom()
      await clearAllData()
      await clearAllE2EEData()
      location.reload()
    }
  })

  $('#btn-export-backup')?.addEventListener('click', () => {
    exportScope = 'light'
    showModal('export')
    const scopeBtns = $$('#export-scope-toggle .btn')
    scopeBtns.forEach(b => b.classList.toggle('active', b.dataset.scope === 'light'))
    $('#export-scope-hint').textContent = 'Exports identity, rooms, and settings (no messages).'
    $('#export-encrypt-toggle').checked = true
    $('#export-password-group').style.display = 'block'
    $('#export-password-group').style.display = 'none'
    $('#export-password').value = ''
    $('#export-password-confirm').value = ''
    $('#export-password-error').style.display = 'none'
  })

  on('#export-scope-toggle .btn', 'click', (e, el) => {
    exportScope = el.dataset.scope
    $$('#export-scope-toggle .btn').forEach(b => b.classList.toggle('active', b === el))
    $('#export-scope-hint').textContent = exportScope === 'full'
      ? 'Exports everything including all messages. File may be large.'
      : 'Exports identity, rooms, and settings (no messages).'
  })

  $('#export-encrypt-toggle')?.addEventListener('change', (e) => {
    $('#export-password-group').style.display = e.target.checked ? '' : 'none'
    $('#export-password-error').style.display = 'none'
  })

  $('#btn-export-cancel')?.addEventListener('click', () => hideModal('export'))

  $('#btn-export-confirm')?.addEventListener('click', async () => {
    const encrypt = $('#export-encrypt-toggle')?.checked
    let password = null
    if (encrypt) {
      const pw = $('#export-password').value
      const pw2 = $('#export-password-confirm').value
      if (!pw || pw.length < 12) {
        $('#export-password-error').textContent = 'Password must be at least 12 characters.'
        $('#export-password-error').style.display = ''
        return
      }
      if (pw !== pw2) {
        $('#export-password-error').textContent = 'Passwords do not match.'
        $('#export-password-error').style.display = ''
        return
      }
      password = pw
    }
    try {
      hideModal('export')
      toast('Exporting backup...', 'info')
      const data = await exportBackup(exportScope, password)
      downloadBackup(data)
      toast('Backup exported!', 'success')
    } catch (e) {
      toast('Export failed: ' + e.message, 'error')
    }
  })

  async function startImportBackup() {
    const fileData = await pickBackupFile()
    if (!fileData) return
    try {
      const peeked = await peekBackup(fileData)
      pendingImportFileData = fileData
      if (peeked.encrypted) {
        pendingImportData = { scope: peeked.scope, ts: peeked.ts, encrypted: true, data: null }
        renderImportSummary(pendingImportData)
        $('#import-password-group').style.display = ''
        $('#import-password').value = ''
        $('#import-password-error').style.display = 'none'
      } else {
        pendingImportData = { scope: peeked.scope, ts: peeked.ts, encrypted: false, data: peeked.data }
        renderImportSummary(pendingImportData)
        $('#import-password-group').style.display = 'none'
      }
      showModal('import')
    } catch (e) {
      toast('Failed to read backup: ' + e.message, 'error')
    }
  }

  $('#btn-import-backup-settings')?.addEventListener('click', startImportBackup)
  $('#btn-import-backup-welcome')?.addEventListener('click', startImportBackup)

  $('#btn-import-cancel')?.addEventListener('click', () => {
    pendingImportData = null
    pendingImportFileData = null
    hideModal('import')
  })

  $('#btn-import-confirm')?.addEventListener('click', async () => {
    if (!pendingImportData) return
    try {
      let data = pendingImportData.data
      if (pendingImportData.encrypted) {
        const pw = $('#import-password').value
        if (!pw) {
          $('#import-password-error').textContent = 'Password required.'
          $('#import-password-error').style.display = ''
          return
        }
        try {
          const result = await importBackup(pendingImportFileData, pw)
          data = result.data
        } catch (e) {
          $('#import-password-error').textContent = 'Wrong password or corrupt backup.'
          $('#import-password-error').style.display = ''
          return
        }
      }
      hideModal('import')
      toast('Restoring backup...', 'info')
      await leaveRoom()
      await restoreBackup(data)
      pendingImportData = null
      pendingImportFileData = null
      location.reload()
    } catch (e) {
      toast('Import failed: ' + e.message, 'error')
      pendingImportData = null
      pendingImportFileData = null
    }
  })

  function renderImportSummary(parsed) {
    const { scope, ts, data, encrypted } = parsed
    const date = ts ? new Date(ts).toLocaleString() : 'Unknown'
    const roomCount = data?.rooms?.length ?? (encrypted ? '(encrypted)' : '?')
    const msgCount = data?.roomsData
      ? Object.values(data.roomsData).reduce((sum, r) => sum + (r.messages?.length || 0), 0)
      : (encrypted ? '(encrypted)' : 0)
    const el = $('#import-backup-summary')
    el.innerHTML = `
      <div style="margin-bottom:8px">
        <div><strong>Date:</strong> ${escapeHtml(date)}</div>
        <div><strong>Scope:</strong> ${scope === 'full' ? 'Full (with messages)' : 'Identity & Config'}</div>
        <div><strong>Rooms:</strong> ${roomCount}</div>
        ${scope === 'full' ? `<div><strong>Messages:</strong> ${typeof msgCount === 'number' ? msgCount.toLocaleString() : msgCount}</div>` : ''}
        <div><strong>Encrypted:</strong> ${encrypted ? 'Yes' : 'No'}</div>
      </div>
    `
  }

  if (location.hash) {
    const code = normalizeRoomCode(location.hash.slice(1))
    if (code.length === 10) {
      const identity = await loadIdentity()
      if (identity && !identity._needsSecretcode) {
        await enterRoom(code)
        history.replaceState(null, '', location.pathname)
      } else if (identity?._needsSecretcode) {
        // Enter after unlock (handled in the unlock flow); entering now
        // with a stub identity would crash/mutate room state.
        pendingInviteCode = code
      }
    }
  }
  
  window.addEventListener('beforeunload', () => {
    const identity = getIdentity()
    if (identity) {
      identity._privateKey = null
    }
  })
}

function showBanModal(pubkey, username) {
  if (!currentRoomCode) return
  $('#select-proposal-category').value = 'membership'
  renderProposalFields()
  $('#select-proposal-action').value = 'ban'
  renderPayloadFields()
  const pubkeyInput = $('#proposal-pubkey')
  if (pubkeyInput) pubkeyInput.value = pubkey
  showModal('proposal')
}

let proposalFieldAbort = null

function renderProposalFields() {
  if (proposalFieldAbort) { proposalFieldAbort.abort(); proposalFieldAbort = null }
  proposalFieldAbort = new AbortController()
  const signal = proposalFieldAbort.signal

  const category = $('#select-proposal-category').value
  const container = $('#proposal-form-fields')
  if (!container) return

  const actionOptions = {
    settings: [
      { value: 'change_name', label: 'Change room name' }
    ],
    membership: [
      { value: 'kick', label: 'Kick a member' },
      { value: 'join', label: 'Approve a member to join' }
    ],
    moderation: [
      { value: 'mute', label: 'Mute a member' },
      { value: 'unmute', label: 'Unmute a member' }
    ],
    governance: [
      { value: 'change_threshold', label: 'Change vote threshold' },
      { value: 'ban_proposals', label: 'Revoke proposal rights' },
      { value: 'unban_proposals', label: 'Restore proposal rights' },
      { value: 'toggle_join_requests', label: 'Toggle join requests' }
    ]
  }

  const options = actionOptions[category] || []
  container.innerHTML = `
    <div class="form-group">
      <label for="select-proposal-action">Action</label>
      <select id="select-proposal-action" class="input">
        ${options.map(o => `<option value="${o.value}">${o.label}</option>`).join('')}
      </select>
    </div>
    <div id="proposal-payload-fields" class="form-group"></div>
  `

  $('#select-proposal-category')?.addEventListener('change', () => renderProposalFields(), { signal })
  $('#select-proposal-action')?.addEventListener('change', () => renderPayloadFields(), { signal })
  renderPayloadFields()
}

function renderPayloadFields() {
  const action = $('#select-proposal-action')?.value
  const container = $('#proposal-payload-fields')
  if (!container) return

  switch (action) {
    case 'change_name':
      container.innerHTML = '<input type="text" id="proposal-name" class="input" placeholder="New room name" maxlength="64" aria-label="New room name">'
      break
    case 'kick':
    case 'mute':
      container.innerHTML = '<input type="text" id="proposal-pubkey" class="input mono" placeholder="Member public key" style="font-size:.8rem" aria-label="Member public key"><div class="form-group" style="margin-top:8px"><label for="proposal-duration">Duration in minutes (0 = indefinite)</label><input type="number" id="proposal-duration" class="input" placeholder="0" min="0" step="1" value="0" aria-label="Duration in minutes"></div>'
      break
    case 'join':
    case 'unmute':
    case 'unban_proposals':
      container.innerHTML = '<input type="text" id="proposal-pubkey" class="input mono" placeholder="Member public key" style="font-size:.8rem" aria-label="Member public key">'
      break
    case 'ban_proposals':
      container.innerHTML = '<input type="text" id="proposal-pubkey" class="input mono" placeholder="Member public key" style="font-size:.8rem" aria-label="Member public key"><div class="form-group" style="margin-top:8px"><label for="proposal-duration">Duration in minutes (0 = indefinite)</label><input type="number" id="proposal-duration" class="input" placeholder="0" min="0" step="1" value="0" aria-label="Ban duration in minutes"></div>'
      break
    case 'change_threshold':
      container.innerHTML = '<input type="number" id="proposal-threshold" class="input" placeholder="0.51" min="0.01" max="1.0" step="0.01" value="0.51" aria-label="Vote threshold">'
      break
    case 'toggle_join_requests':
      container.innerHTML = '<p class="dimmed" style="margin:8px 0">' + (currentRoomConfig?.join_requestable !== false ? 'Disable' : 'Enable') + ' join requests for this room. Members not on the allow list will be rejected immediately.</p>'
      break
    default:
      container.innerHTML = ''
  }
}

function getProposalPayload(action) {
  switch (action) {
    case 'change_name': {
      const name = $('#proposal-name')?.value?.trim()
      if (!name) return null
      return { name }
    }
    case 'kick':
    case 'mute': {
      const pubkey = $('#proposal-pubkey')?.value?.trim()
      if (!pubkey) return null
      const duration = parseInt($('#proposal-duration')?.value, 10)
      if (isNaN(duration) || duration < 0) return null
      const known = knownPeers.get(pubkey)
      return { pubkey, username: known?.username || '', duration_minutes: duration }
    }
    case 'join':
    case 'unmute':
    case 'unban_proposals': {
      const pubkey = $('#proposal-pubkey')?.value?.trim()
      if (!pubkey) return null
      const known = knownPeers.get(pubkey)
      return { pubkey, username: known?.username || '' }
    }
    case 'ban_proposals': {
      const pubkey = $('#proposal-pubkey')?.value?.trim()
      if (!pubkey) return null
      const duration = parseInt($('#proposal-duration')?.value, 10)
      if (isNaN(duration) || duration < 0) return null
      const known = knownPeers.get(pubkey)
      return { pubkey, username: known?.username || '', duration_minutes: duration }
    }
    case 'change_threshold': {
      const threshold = parseFloat($('#proposal-threshold')?.value)
      if (isNaN(threshold) || threshold < 0.01 || threshold > 1.0) return null
      return { threshold }
    }
    case 'toggle_join_requests':
      return { enabled: !(currentRoomConfig?.join_requestable ?? true) }
    default:
      return {}
  }
}

async function handleVote(proposalId, approve) {
  const identity = getIdentity()
  if (!identity) return

  const proposal = pendingProposals.find(p => p.id === proposalId)
  if (!proposal) return
  if (proposal.resolved || proposal.expires < Date.now()) return

  if (!proposal.votes) proposal.votes = []
  const existingIdx = proposal.votes.findIndex(v => v.voter === identity.pubkey)
  const changing = existingIdx >= 0
  if (changing && proposal.votes[existingIdx].approve === approve) {
    toast('You already voted ' + (approve ? 'yes' : 'no'), 'info')
    return
  }

  const vote = {
    type: 'vote',
    proposalId,
    approve,
    voter: identity.pubkey,
    username: identity.username,
    ts: Date.now()
  }
  vote.sig = await identitySign(JSON.stringify({ type: 'vote', roomCode: currentRoomCode, proposalId, approve, voter: identity.pubkey, ts: vote.ts }))

  broadcast({ ...vote, roomCode: currentRoomCode })
  sendToRelay({ ...vote, roomCode: currentRoomCode })

  if (changing) {
    proposal.votes[existingIdx] = vote
  } else {
    proposal.votes.push(vote)
    addVoteRecord(currentRoomCode, proposalId, identity.pubkey)
  }
  if (currentRoomCode) await saveProposal(currentRoomCode, proposal)
  renderActiveProposals()

  const result = tallyVotes(proposal, getApprovedMemberCount())
  if (result.passed) {
    proposal.resolved = true
    resolvedProposalIds.add(proposal.id)
    await saveResolvedProposalId(currentRoomCode, proposal.id)
    await saveProposal(currentRoomCode, proposal)
    await withVoteLock(() => applyProposal(proposal))
    pendingProposals = pendingProposals.filter(p => p.id !== proposalId)
    const sysMsg = await createSystemMessage(currentRoomCode, 'proposal_passed', {
      text: `${proposal.join_request ? '✅' : 'Proposal passed'} ${proposal.summary} (${proposal.votes?.filter(v => v.approve).length || 0}/${getApprovedMemberCount()} approved, threshold ${(proposal.threshold * 100).toFixed(0)}%)`
    })
    broadcast({ ...sysMsg, roomCode: currentRoomCode })
    await refreshMessageList()
    renderActiveProposals()
    toast('Vote passed: ' + proposal.summary, 'success')
  } else if (result.failed) {
    proposal.resolved = true
    resolvedProposalIds.add(proposal.id)
    await saveResolvedProposalId(currentRoomCode, proposal.id)
    await saveProposal(currentRoomCode, proposal)
    pendingProposals = pendingProposals.filter(p => p.id !== proposalId)
    if (proposal.action === 'join' && proposal.payload?.pubkey) {
      for (const [pid, pk] of peerPubkeys) {
        if (pk === proposal.payload.pubkey) {
          await sendSignedControl(pid, 'join_rejected', { reason: 'vote_failed' })
          break
        }
      }
    }
    const defeatMsg = await createSystemMessage(currentRoomCode, 'proposal_defeated', {
      text: `❌ ${proposal.join_request ? 'Join request denied' : 'Proposal defeated'} ${proposal.summary} (${proposal.votes?.filter(v => v.approve).length || 0}/${getApprovedMemberCount()} approved, threshold ${(proposal.threshold * 100).toFixed(0)}%)`
    })
    broadcast({ ...defeatMsg, roomCode: currentRoomCode })
    await refreshMessageList()
    renderActiveProposals()
  } else if (changing) {
    toast('Vote changed to ' + (approve ? 'yes' : 'no'), 'success')
  }
}

async function applyProposal(proposal) {
  if (!currentRoomCode) return
  const identity = getIdentity()
  const { action, payload } = proposal
  switch (action) {
    case 'change_name':
      currentRoomConfig = await updateConfig(currentRoomCode, { name: payload.name })
      renderRoomHeader({ code: currentRoomCode, name: currentRoomConfig.name })
      syncRoomNameToRoomList(currentRoomCode, currentRoomConfig.name)
      break
    case 'change_threshold':
      if (typeof payload.threshold !== 'number' || payload.threshold < 0.5 || payload.threshold > 1.0) break
      currentRoomConfig = await updateConfig(currentRoomCode, { vote_threshold: payload.threshold })
      toast(`Vote threshold changed to ${(payload.threshold * 100).toFixed(0)}%`, 'success')
      break
    case 'toggle_join_requests':
      currentRoomConfig = await updateConfig(currentRoomCode, { join_requestable: payload.enabled })
      toast(payload.enabled ? 'Join requests enabled' : 'Join requests disabled', 'success')
      break
    case 'kick': {
      const kickBanList = currentRoomConfig.ban_list || []
      const existingKick = kickBanList.findIndex(b => typeof b === 'object' ? b.pubkey === payload.pubkey : b === payload.pubkey)
      const kickEntry = payload.duration_minutes === 0
        ? payload.pubkey
        : { pubkey: payload.pubkey, expires: Date.now() + payload.duration_minutes * 60000 }
      if (existingKick >= 0) kickBanList[existingKick] = kickEntry
      else kickBanList.push(kickEntry)
      const kickAllowList = (currentRoomConfig.allow_list || []).filter(pk => pk !== payload.pubkey)
      currentRoomConfig = await updateConfig(currentRoomCode, { ban_list: kickBanList, allow_list: kickAllowList })
      const kickPeerId = [...peerPubkeys.entries()].find(([_, pk]) => pk === payload.pubkey)?.[0]
      if (kickPeerId) {
        knownPeers.delete(payload.pubkey)
        peerPubkeys.delete(kickPeerId)
        deletePeerKEMPublicKey(kickPeerId)
      }
      try {
        const newKey = await rotateRoomKey(currentRoomCode)
        pendingKeyRotationBundles = await buildKeyRotationBundles(newKey)
      } catch {}
      toast(`Member kicked${payload.duration_minutes === 0 ? ' permanently' : ` for ${payload.duration_minutes}m`}`, 'success')
      break
    }
    case 'join': {
      const allowList = currentRoomConfig.allow_list || []
      if (!allowList.includes(payload.pubkey)) {
        allowList.push(payload.pubkey)
        currentRoomConfig = await updateConfig(currentRoomCode, { allow_list: allowList })
      }
      break
    }
    case 'mute': {
      const mutedList = currentRoomConfig.muted_list || []
      const existingMute = mutedList.findIndex(b => typeof b === 'object' ? b.pubkey === payload.pubkey : b === payload.pubkey)
      const muteEntry = payload.duration_minutes === 0
        ? payload.pubkey
        : { pubkey: payload.pubkey, expires: Date.now() + payload.duration_minutes * 60000 }
      if (existingMute >= 0) mutedList[existingMute] = muteEntry
      else mutedList.push(muteEntry)
      currentRoomConfig = await updateConfig(currentRoomCode, { muted_list: mutedList })
      break
    }
    case 'unmute': {
      const mutedList = currentRoomConfig.muted_list || []
      const updated = mutedList.filter(pk => pk !== payload.pubkey)
      currentRoomConfig = await updateConfig(currentRoomCode, { muted_list: updated })
      break
    }
    case 'ban_proposals': {
      const pBanList = currentRoomConfig.proposal_ban_list || []
      const existing = pBanList.findIndex(b => b.pubkey === payload.pubkey)
      const entry = {
        pubkey: payload.pubkey,
        expires: payload.duration_minutes === 0 ? null : Date.now() + payload.duration_minutes * 60000
      }
      if (existing >= 0) pBanList[existing] = entry
      else pBanList.push(entry)
      currentRoomConfig = await updateConfig(currentRoomCode, { proposal_ban_list: pBanList })
      break
    }
    case 'unban_proposals': {
      const pBanList = currentRoomConfig.proposal_ban_list || []
      const updated = pBanList.filter(b => b.pubkey !== payload.pubkey)
      currentRoomConfig = await updateConfig(currentRoomCode, { proposal_ban_list: updated })
      break
    }
    case 'delete_message': {
      const db = await import('./storage.js')
      const msgs = await db.getMessages(currentRoomCode)
      const targetMsg = msgs.find(m => m.id === payload.message_id)
      if (targetMsg) {
        const tombstone = { id: targetMsg.id, type: targetMsg.type, author: targetMsg.author, ts: targetMsg.ts, content: { text: '[message deleted]', event: 'deleted' }, _deleted: true }
        await db.saveMessage(currentRoomCode, tombstone)
        await refreshMessageList()
      }
      if (proposal.payload.preview) proposal.payload.preview = '[redacted]'
      redactProposalPreview(currentRoomCode, proposal.id).catch(() => {})
      const memProposal = pendingProposals.find(p => p.id === proposal.id)
      if (memProposal?.payload?.preview) memProposal.payload.preview = '[redacted]'
      break
    }
  }
  currentRoomConfig.config_version = (currentRoomConfig.config_version || 0) + 1
  await updateConfig(currentRoomCode, { config_version: currentRoomConfig.config_version })

  if (action === 'join' && payload.pubkey) {
    for (const [pid, pk] of peerPubkeys) {
      if (pk === payload.pubkey) {
        await admitPeer(pid, payload.pubkey, payload.username || pubKeyShort(payload.pubkey))
        break
      }
    }
  }

  appliedConfigUpdates.add(proposal.id)

  const configUpdateMsg = {
    type: 'config_update',
    roomCode: currentRoomCode,
    proposal,
    from: identity.pubkey
  }

  if (pendingKeyRotationBundles) {
    configUpdateMsg.keyRotationBundles = pendingKeyRotationBundles.map(b => ({
      targetPubkey: b.targetPubkey,
      roomKeyBundle: b.bundle,
      keyVersion: b.keyVersion
    }))
    pendingKeyRotationBundles = null
  }

  const bundlesHash = await sha256(JSON.stringify(configUpdateMsg.keyRotationBundles || []))
  const configUpdateSigData = JSON.stringify({ type: configUpdateMsg.type, roomCode: configUpdateMsg.roomCode, proposalId: proposal.id, from: configUpdateMsg.from, bundlesHash })
  configUpdateMsg.sig = await identitySign(configUpdateSigData)

  broadcast(configUpdateMsg)
  refreshRoomStatus()
  renderSidebar(getIdentity(), getRooms())

  if (!configVerified) requestConfigFromPeers()
  else if (getApprovedMemberCount() > 1) requestConfigFromPeers()
}

async function getMessageTextInline(data) {
  if (!data.content?.encrypted) {
    return data.content?.text || ''
  }
  try {
    const roomKey = (await getRoomKey(currentRoomCode, data.content.keyVersion).catch(() => null)) || (await getRoomKey(currentRoomCode))
    if (!roomKey) return ''
    const ct = atob(data.content.ciphertext)
    const ctBytes = new Uint8Array(ct.length)
    for (let i = 0; i < ct.length; i++) ctBytes[i] = ct.charCodeAt(i)
    const iv = atob(data.content.iv)
    const ivBytes = new Uint8Array(iv.length)
    for (let i = 0; i < iv.length; i++) ivBytes[i] = iv.charCodeAt(i)
    return await decryptMessage(roomKey.key, ctBytes, ivBytes, currentRoomCode)
  } catch {
    return ''
  }
}

// Reuse a single AudioContext to avoid exhausting the browser limit
// (~6 concurrent contexts in Chrome).  Created lazily on first ping.
let _pingAudioCtx = null
function _getPingAudioCtx() {
  if (!_pingAudioCtx) {
    _pingAudioCtx = new (window.AudioContext || window.webkitAudioContext)()
  }
  if (_pingAudioCtx.state === 'suspended') {
    _pingAudioCtx.resume()
  }
  return _pingAudioCtx
}

function playPingSound() {
  try {
    const ctx = _getPingAudioCtx()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.type = 'sine'
    osc.frequency.setValueAtTime(880, ctx.currentTime)
    osc.frequency.setValueAtTime(1100, ctx.currentTime + 0.08)
    osc.frequency.setValueAtTime(1320, ctx.currentTime + 0.16)
    gain.gain.setValueAtTime(0.15, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.3)
    osc.start(ctx.currentTime)
    osc.stop(ctx.currentTime + 0.3)
  } catch {}
}

boot().catch(e => {
  console.error('fChat boot failed:', e)
  document.body.innerHTML = '<div style="padding:2rem;color:var(--danger)">fChat failed to start. Check console for details.</div>'
})
