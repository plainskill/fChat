import { $, $$, on, normalizeRoomCode, formatRoomCode, generateRoomCode, roomCodeToTopic, debounce, pubKeyShort, sha256, escapeHtml, secureRandomBytes } from './utils.js'
import { showView, showOverlay, hideOverlay, showModal, hideModal, toast, renderRecoveryPhrase, renderImportGrid, getImportWords, renderSidebar, renderRoomHeader, renderRoomStatus, renderMessages, renderMembers, renderRelays, renderSettingsRecovery, renderAccentPicker, applyAccentColor, autoResizeTextarea, setTheme, confirm, initConfirmHandler, initRoomStatusClickHandlers, dismissBootLoader, openMobileSidebar, closeMobileSidebar, usernameHTML } from './ui.js'
import { createIdentity, restoreIdentity, loadIdentity, getIdentity, updateUsername, getRooms, addRoom, removeRoom, updateRoomLastSeen, getRelays, setRelays, getRelayUsageKey, setRelayUsageKey, clearAllData, sign as identitySign, syncRoomsFromIndexedDB, getTorrentTrackers, setTorrentTrackers, getNostrRelays, setNostrRelays, getNostrOverride, setNostrOverride, getTorrentOverride, setTorrentOverride, getAccentColor, setAccentColor, getStunServers, setStunServers, getStunOverride, setStunOverride, getTurnServers, setTurnServers, getTurnOverride, setTurnOverride, getBubbleMode, setBubbleMode } from './identity.js'
import { exportBackup, importBackup, peekBackup, restoreBackup, downloadBackup, pickBackupFile } from './backup.js'
import { validateMnemonic, wordsFromInput } from './bip39.js'
import { joinRoom, leaveRoom, broadcast, getPeerCount, getPeerIds, sendToPeer, sendToRelay, sendToRelayRaw, requestRelaySync, connectRelay } from './network.js'
import * as peerGuard from './peerGuard.js'
import { createChatMessage, createSystemMessage, createReadReceipt, loadMessages, loadConfig, updateConfig, getDefaultConfig, getConfigMergeWhitelist, isKnownMessageId, registerMessageId, incrementConfigVersion, computeConfigHash } from './room.js'
import { createProposal, tallyVotes, formatProposalSummary } from './voting.js'
import { saveMessage, saveMessages, addVoteRecord, hasVoted, saveProposal, getActiveProposals, getResolvedProposalIds, saveResolvedProposalId, saveReadReceipt, getReadReceipts, getOwnReadReceipt, pruneMessages, redactProposalPreview } from './storage.js'
import { importPublicJWKFromHex, verify as cryptoVerify } from './crypto.js'

let currentRoomCode = null
let currentRoomConfig = null
let pendingMnemonic = null
let pendingUsername = ''
let proposalSpeed = 'standard'
let markdownReady = false
let markedFn = null
let DOMPurifyFn = null
let knownPeers = new Map()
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
let configVerified = false
let p2pConnected = false
let configConsensusResponses = new Map()
let configConsensusTimer = null
let configRetryTimer = null
let memberExpiryTimer = null
const MAX_SYNC_MESSAGES = 500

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

let exportScope = 'light'
let pendingImportData = null
let pendingImportFileData = null

if (typeof window !== 'undefined') {
  window.__fChatClearConfigTimer = () => {
    if (configConsensusTimer) { clearTimeout(configConsensusTimer); configConsensusTimer = null }
    if (configRetryTimer) { clearTimeout(configRetryTimer); configRetryTimer = null }
  }
}
const MAX_MESSAGE_SIZE = 65536

async function initMarkdown() {
  if (markdownReady) return
  try {
    const [m, d] = await Promise.all([import('marked'), import('dompurify')])
    markedFn = m.marked || m.default
    DOMPurifyFn = d.default || d
    markedFn.setOptions({ breaks: true, gfm: true })
    markdownReady = true
  } catch (e) {
    console.warn('Markdown loading failed:', e)
  }
}

function renderMarkdown(text) {
  if (!markdownReady || !markedFn || !DOMPurifyFn) return text
  try {
    const html = markedFn.parse(text)
    return DOMPurifyFn.sanitize(html)
  } catch {
    return text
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
  if (window.innerWidth <= 768 && show) {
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
  showEmptyState(true)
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

function refreshRoomStatus() {
  if (!currentRoomCode) return
  const memberCount = getApprovedMemberCount()
  renderRoomStatus({
    memberCount,
    voteThreshold: currentRoomConfig?.vote_threshold || 0.51,
    encrypted: currentRoomConfig?.encrypted || false,
    relayConnected: false,
    configVerified
  })
  const emptyEl = $('#room-empty')
  if (emptyEl) emptyEl.style.display = memberCount <= 1 ? '' : 'none'
}

async function refreshMessageList() {
  if (!currentRoomCode) return
  const msgs = await loadMessages(currentRoomCode)
  const identity = getIdentity()
  renderMessages(msgs.map(m => ({
    ...m,
    _html: m.type === 'chat' ? renderMarkdown(m.content?.text || '') : undefined
  })), identity, readReceipts, knownPeers)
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
  const msgArea = $('#message-area')
  if (msgArea) {
    const empty = $('#room-empty')
    msgArea.innerHTML = ''
    if (empty) msgArea.appendChild(empty)
  }
  currentRoomCode = normalizeRoomCode(code)
  peerGuard.reset()
  showEmptyState(false)
  if (readReceiptTimer) { clearTimeout(readReceiptTimer); readReceiptTimer = null }
  if (readReceiptSendTimer) { clearTimeout(readReceiptSendTimer); readReceiptSendTimer = null }
  const area = $('#message-area')
  if (area && readScrollListener) area.removeEventListener('scroll', readScrollListener)
  readScrollListener = null
  const topic = await roomCodeToTopic(currentRoomCode)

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
  config = config || getDefaultConfig()
  currentRoomConfig = config

  pruneMessages(currentRoomCode).catch(() => {})
  // Sync config name to room list
  if (config.name) syncRoomNameToRoomList(currentRoomCode, config.name)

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
  renderRoomStatus({
    memberCount: getApprovedMemberCount(),
    voteThreshold: currentRoomConfig?.vote_threshold || 0.51,
    encrypted: currentRoomConfig.encrypted,
    relayConnected: false,
    configVerified
  })

  const memberCount = getApprovedMemberCount()
  const emptyEl = $('#room-empty')

  renderMessages(msgs.map(m => ({
    ...m,
    _html: m.type === 'chat' ? renderMarkdown(m.content?.text || '') : undefined
  })), identity, readReceipts, knownPeers)

  if (emptyEl) emptyEl.style.display = (msgs.length === 0 && memberCount <= 1) ? '' : 'none'

  renderActiveProposals()

  await addRoom(currentRoomCode, roomName, wasApproved ? 'active' : 'pending')
  renderSidebar(getIdentity(), getRooms())
  updateRoomLastSeen(currentRoomCode)
  knownPeers.clear()
  peerPubkeys.clear()
  pendingJoins.clear()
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
  refreshMessageList()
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

  joinExpiryTimer = null
  p2pConnected = false
  updateApprovalOverlay()

  try {
    await joinRoom(currentRoomCode, topic, handlePeerMessage, handlePeerJoin, handlePeerLeave)
    p2pConnected = true
    updateApprovalOverlay()
    if (wasApproved) toast('Connected to room', 'success')
    else updateApprovalOverlay()
  } catch (e) {
    if (wasApproved) {
      toast('P2P connection failed. Messages may be delayed.', 'error')
    } else {
      showConnectionError()
    }
  }

  const relays = getRelays(currentRoomCode)
  for (const url of relays) {
    try {
      await connectRelay(url, currentRoomCode, handleRelayMessage, getIdentity, identitySign, getRelayUsageKey(url))
      toast('Relay connected')
      renderRoomStatus({ memberCount: getApprovedMemberCount(), voteThreshold: currentRoomConfig?.vote_threshold || 0.51, encrypted: currentRoomConfig.encrypted, relayConnected: true, configVerified })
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
      identitySign(JSON.stringify({ type: receipt.type, reader: receipt.reader, lastReadId: receipt.lastReadId, ts: receipt.ts })).then(sig => {
        receipt.sig = sig
        broadcast({ ...receipt, roomCode: currentRoomCode })
        sendToRelayRaw({ ...receipt, roomCode: currentRoomCode })
      }).catch(() => {})
    }
  }
}

async function admitPeer(peerId, pubkey, username) {
  const shortKey = pubkey.slice(2, 6)
  const displayName = username ? `${username} (${shortKey})` : pubKeyShort(pubkey)
  refreshRoomStatus()

  const msgs = await loadMessages(currentRoomCode)
  const activeProposals = pendingProposals.filter(p => !p.resolved && p.expires > Date.now())
  // Ensure config has room name from localStorage if currentRoomConfig doesn't have it
  const configToSend = currentRoomConfig || await loadConfig(currentRoomCode) || getDefaultConfig()
  const roomData = getRooms().find(r => r.code === currentRoomCode)
  const configWithName = {
    ...configToSend,
    name: configToSend.name || roomData?.name || formatRoomCode(currentRoomCode)
  }
  sendToPeer(peerId, {
    type: 'join_approved',
    roomCode: currentRoomCode,
    messages: msgs.slice(-100),
    config: configWithName,
    proposals: activeProposals,
    readReceipts: Array.from(readReceipts.entries()).map(([reader, data]) => ({ reader, ...data })),
    pubkey: getIdentity()?.pubkey,
    username: getIdentity()?.username
  })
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
  const shortKey = pubkey.slice(2, 6)
  const name = username ? `${username} (@${shortKey})` : `@${shortKey}…`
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
    if (msg.content?.text && msg.content.text.length > (currentRoomConfig?.max_msg_length || 10240)) return false
    if (msg.ts && !peerGuard.validateTimestamp(msg.ts)) return false
    if (!skipPrevCheck && msg.prev !== '0' && !isKnownMessageId(currentRoomCode, msg.prev) && !seenMessageIds.has(msg.prev)) return false
    const expectedId = await sha256(msg.prev + msg.author + msg.ts + (msg.content?.text || ''))
    if (msg.id !== expectedId) return false
    const msgData = JSON.stringify({ type: msg.type, id: msg.id, prev: msg.prev, author: msg.author, ts: msg.ts, content: msg.content })
    return verifySignature(msg.author, msg.sig, msgData)
  }
  return false
}

async function isValidProposal(proposal) {
  if (!proposal.author) return false
  if (!proposal.sig) return false
  if (!proposal.payload || !proposal.expires || !proposal.threshold) return false
  const proposalData = JSON.stringify({ id: proposal.id, author: proposal.author, action: proposal.action, category: proposal.category, payload: proposal.payload, threshold: proposal.threshold, expires: proposal.expires, speed: proposal.speed, created: proposal.created })
  return verifySignature(proposal.author, proposal.sig, proposalData)
}

async function filterValidVotes(votes) {
  const valid = []
  for (const v of votes) {
    if (!v.sig || !v.voter) continue
    const voteData = JSON.stringify({ type: 'vote', proposalId: v.proposalId, approve: v.approve, voter: v.voter, ts: v.ts })
    if (await verifySignature(v.voter, v.sig, voteData)) {
      valid.push(v)
    }
  }
  return valid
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

  const challenge = {
    type: 'challenge',
    nonce,
    roomCode: currentRoomCode,
    pubkey: identity.pubkey,
    username: identity.username
  }
  sendToPeer(peerId, challenge)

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
  peerGuard.cleanupPeer(peerId, pubkey)

  const memberCount = getApprovedMemberCount()
  if (memberCount <= 1) {
    configVerified = true
    refreshRoomStatus()
  } else if (!configVerified) {
    requestConfigFromPeers()
  }

  refreshRoomStatus()
  if (!isApproved) updateApprovalOverlay()
}

function isAuthorizedSender(senderPubkey) {
  if (!senderPubkey) return false
  const allowList = currentRoomConfig?.allow_list || []
  if (allowList.includes(senderPubkey) || senderPubkey === currentRoomConfig?.creator) return true
  if (!currentRoomConfig?.creator) {
    for (const pk of peerPubkeys.values()) {
      if (pk === senderPubkey) return true
    }
  }
  return false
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
    if (data.pubkey && !peerPubkeys.has(peerId)) {
      peerPubkeys.set(peerId, data.pubkey)
      knownPeers.set(data.pubkey, { pubkey: data.pubkey, username: data.username || null })
    }
    const identity = getIdentity()
    if (!identity) return
    const sig = await identitySign(data.nonce)
    sendToPeer(peerId, {
      type: 'join_request',
      nonce: data.nonce,
      pubkey: identity.pubkey,
      username: identity.username,
      sig,
      roomCode: currentRoomCode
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

    const valid = await verifySignature(data.pubkey, data.sig, data.nonce)
    if (!valid) return

    const banList = currentRoomConfig.ban_list || []
    const mutedList = currentRoomConfig.muted_list || []
    if (isBanned(banList, data.pubkey)) {
      sendToPeer(peerId, {
        type: 'join_rejected',
        reason: 'banned',
        roomCode: currentRoomCode,
        pubkey: getIdentity()?.pubkey,
        username: getIdentity()?.username
      })
      return
    }
    if (isMuted(mutedList, data.pubkey)) {
      sendToPeer(peerId, {
        type: 'join_rejected',
        reason: 'muted',
        roomCode: currentRoomCode,
        pubkey: getIdentity()?.pubkey,
        username: getIdentity()?.username
      })
      return
    }

    peerPubkeys.set(peerId, data.pubkey)
    knownPeers.set(data.pubkey, { pubkey: data.pubkey, username: data.username })

    const allowList = currentRoomConfig.allow_list || []
    const isCreator = data.pubkey === currentRoomConfig.creator
    const isAllowed = isCreator || allowList.includes(data.pubkey)

    if (!configVerified && isAllowed) {
      sendToPeer(peerId, { type: 'config_request', roomCode: currentRoomCode })
    }

    if (isAllowed) {
      await admitPeer(peerId, data.pubkey, data.username)
    } else {
      const existingJoinProposal = pendingProposals.find(
        p => p.action === 'join' && p.payload?.pubkey === data.pubkey && !p.resolved
      )
      if (existingJoinProposal) return

      const requestKey = data.pubkey
      if (pendingJoinRequests.has(requestKey)) return
      pendingJoinRequests.add(requestKey)

      sendToPeer(peerId, {
        type: 'join_pending',
        roomCode: currentRoomCode,
        pubkey: getIdentity()?.pubkey,
        username: getIdentity()?.username
      })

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
    if (data.pubkey && !peerPubkeys.has(peerId)) {
      peerPubkeys.set(peerId, data.pubkey)
      knownPeers.set(data.pubkey, { pubkey: data.pubkey, username: data.username || null })
    }
    const senderPubkey = peerPubkeys.get(peerId)
    if (!isAuthorizedSender(senderPubkey)) return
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
    if (data.pubkey && !peerPubkeys.has(peerId)) {
      peerPubkeys.set(peerId, data.pubkey)
      knownPeers.set(data.pubkey, { pubkey: data.pubkey, username: data.username || null })
    }
    const senderPubkey = peerPubkeys.get(peerId)
    if (!isAuthorizedSender(senderPubkey)) return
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
    if (data.pubkey && !peerPubkeys.has(peerId)) {
      peerPubkeys.set(peerId, data.pubkey)
      knownPeers.set(data.pubkey, { pubkey: data.pubkey, username: data.username || null })
    }
    const senderPubkey = peerPubkeys.get(peerId)
    if (!isAuthorizedSender(senderPubkey)) {
      return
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

  if (data.type === 'config_request') {
    const requesterPubkey = peerPubkeys.get(peerId)
    if (!requesterPubkey) return
    const allowList = currentRoomConfig?.allow_list || []
    if (!allowList.includes(requesterPubkey) && requesterPubkey !== currentRoomConfig?.creator) return
    const configHash = await computeConfigHash(currentRoomConfig)
    sendToPeer(peerId, {
      type: 'config_response',
      roomCode: currentRoomCode,
      config: currentRoomConfig,
      config_version: currentRoomConfig?.config_version || 0,
      config_hash: configHash,
      pubkey: getIdentity()?.pubkey
    })
    return
  }

  if (data.type === 'config_response') {
    const responderPubkey = peerPubkeys.get(peerId) || data.pubkey
    if (!responderPubkey) return
    const allowList = currentRoomConfig?.allow_list || []
    if (!allowList.includes(responderPubkey) && responderPubkey !== currentRoomConfig?.creator) return
    if (!data.config || !data.config_hash) return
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
    if (data.content?.text && data.content.text.length > (currentRoomConfig?.max_msg_length || 10240)) return
    if (data.ts && !peerGuard.validateTimestamp(data.ts)) return
    if (!peerGuard.checkChatRateLimit(data.author, currentRoomConfig)) return
    const expectedId = await sha256(data.prev + data.author + data.ts + (data.content?.text || ''))
    if (data.id !== expectedId) return
    const msgData = JSON.stringify({ type: data.type, id: data.id, prev: data.prev, author: data.author, ts: data.ts, content: data.content })
    const valid = await verifySignature(data.author, data.sig, msgData)
    if (!valid) return
    seenMessageIds.add(data.id)
    registerMessageId(currentRoomCode, data.id)
    await saveMessage(currentRoomCode, data)
    if (data.author && data.username) {
      knownPeers.set(data.author, { pubkey: data.author, username: data.username })
    }
    await refreshMessageList()
  }

  if (data.type === 'read_receipt') {
    if (!data.reader || !data.lastReadId) return
    const allowList = currentRoomConfig?.allow_list || []
    if (!allowList.includes(data.reader) && data.reader !== currentRoomConfig?.creator) return
    const existing = readReceipts.get(data.reader)
    if (existing && existing.ts >= data.ts) return
    if (data.sig) {
      const receiptData = JSON.stringify({ type: data.type, reader: data.reader, lastReadId: data.lastReadId, ts: data.ts })
      const valid = await verifySignature(data.reader, data.sig, receiptData)
      if (!valid) return
    }
    readReceipts.set(data.reader, { lastReadId: data.lastReadId, ts: data.ts, username: data.username || null })
    if (data.username) knownPeers.set(data.reader, { pubkey: data.reader, username: data.username })
    await saveReadReceipt(currentRoomCode, { reader: data.reader, username: data.username || null, lastReadId: data.lastReadId, ts: data.ts })
    await refreshMessageList()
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
      const voteData = JSON.stringify({ type: 'vote', proposalId: data.proposalId, approve: data.approve, voter: data.voter, ts: data.ts })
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
          await applyProposal(proposal)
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
                sendToPeer(pid, { type: 'join_rejected', reason: 'vote_failed', roomCode: currentRoomCode, pubkey: getIdentity()?.pubkey, username: getIdentity()?.username })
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

  if (data.type === 'read_receipt_request') {
    if (lastSentReadId && currentRoomCode) {
      const identity = getIdentity()
      if (identity) {
        const receipt = { type: 'read_receipt', reader: identity.pubkey, username: identity.username, lastReadId: lastSentReadId, ts: Date.now(), sig: '' }
        identitySign(JSON.stringify({ type: receipt.type, reader: receipt.reader, lastReadId: receipt.lastReadId, ts: receipt.ts })).then(sig => {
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
    if (proposal.expires && proposal.expires < Date.now()) return

    const proposalAllowList = currentRoomConfig?.allow_list || []
    const proposalCreator = currentRoomConfig?.creator
    if (!proposalAllowList.includes(proposal.author) && proposal.author !== proposalCreator) return
    const proposalPBanList = currentRoomConfig?.proposal_ban_list || []
    const proposalPBan = proposalPBanList.find(b => b.pubkey === proposal.author && (b.expires === null || b.expires > Date.now()))
    if (proposalPBan) return
    
    const validVotes = []
    const allowList = currentRoomConfig?.allow_list || []
    const creator = currentRoomConfig?.creator
    for (const vote of proposal.votes || []) {
      if (!vote.sig || !vote.voter) continue
      const voteData = JSON.stringify({ type: 'vote', proposalId: proposal.id, approve: vote.approve, voter: vote.voter, ts: vote.ts })
      if (!await verifySignature(vote.voter, vote.sig, voteData)) continue
      if (!allowList.includes(vote.voter) && vote.voter !== creator) continue
      validVotes.push(vote)
    }
    
    proposal.votes = validVotes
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
      case 'toggle_encryption': {
        if (currentRoomConfig?.encrypted !== payload.enable) {
          configChanges.encrypted = payload.enable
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
    refreshRoomStatus()
    renderSidebar(getIdentity(), getRooms())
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
      currentRoomConfig = { ...getDefaultConfig(), ...newConfig }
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
        identitySign(JSON.stringify({ type: receipt.type, reader: receipt.reader, lastReadId: receipt.lastReadId, ts: receipt.ts })).then(sig => {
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
  input.value = ''
  autoResizeTextarea(input)

  try {
    const msg = await createChatMessage(currentRoomCode, text)
    seenMessageIds.add(msg.id)
    broadcast({ ...msg, roomCode: currentRoomCode })
    sendToRelay({ ...msg, roomCode: currentRoomCode })
    await refreshMessageList()
  } catch (e) {
    toast('Failed to send: ' + e.message, 'error')
  }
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
    const summary = proposal.join_request ? proposal.summary : resolveUsernames(proposal.summary, proposal.payload)
    const identity = getIdentity()
    const myVote = (proposal.votes || []).find(v => v.voter === identity?.pubkey)

    const banBtn = proposal.action === 'join' && proposal.payload?.pubkey
      ? `<button class="btn btn-ghost btn-sm" data-ban-pubkey="${proposal.payload.pubkey}" data-ban-username="${proposal.payload.username || ''}" title="Propose ban">🚫</button>`
      : ''

    const proposalAuthor = usernameHTML(proposal.author, proposal.username, knownPeers)
    const proposalText = proposal.join_request
      ? `Request: ${usernameHTML(proposal.payload.pubkey, proposal.payload.username, knownPeers)} is requesting to join this room`
      : `${proposalAuthor} proposed: ${summary}`

    banner.innerHTML = `
      <span class="proposal-text">${proposalText}</span>
      <span class="vote-info">${yesCount + noCount}/${totalMembers} voted · ${remaining}m left${myVote ? ` · you voted ${myVote.approve ? '👍' : '👎'}` : ''}</span>
      <div class="vote-btns">
        <button class="btn btn-ghost btn-sm${myVote?.approve ? ' active' : ''}" data-vote-yes="${proposal.id}">👍 ${yesCount}</button>
        <button class="btn btn-ghost btn-sm${myVote && !myVote.approve ? ' active' : ''}" data-vote-no="${proposal.id}">👎 ${noCount}</button>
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
    const summary = proposal.join_request ? proposal.summary : resolveUsernames(proposal.summary, proposal.payload)
    const identity = getIdentity()
    const myVote = (proposal.votes || []).find(v => v.voter === identity?.pubkey)

    const banBtn = proposal.action === 'join' && proposal.payload?.pubkey
      ? `<button class="btn btn-ghost btn-sm" data-ban-pubkey="${proposal.payload.pubkey}" data-ban-username="${proposal.payload.username || ''}" title="Propose ban">🚫</button>`
      : ''

    const proposalAuthor = usernameHTML(proposal.author, proposal.username, knownPeers)
    const proposalText = proposal.join_request
      ? `Request: ${usernameHTML(proposal.payload.pubkey, proposal.payload.username, knownPeers)} is requesting to join this room`
      : `${proposalAuthor} proposed: ${summary}`

    banner.innerHTML = `
      <span class="proposal-text">${proposalText}</span>
      <span class="vote-info">${yesCount + noCount}/${totalMembers} voted · ${remaining}m left${myVote ? ` · you voted ${myVote.approve ? '👍' : '👎'}` : ''}</span>
      <div class="vote-btns">
        <button class="btn btn-ghost btn-sm${myVote?.approve ? ' active' : ''}" data-vote-yes="${proposal.id}">👍 ${yesCount}</button>
        <button class="btn btn-ghost btn-sm${myVote && !myVote.approve ? ' active' : ''}" data-vote-no="${proposal.id}">👎 ${noCount}</button>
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
    try {
      const identity = await createIdentity(pendingUsername)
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
    try {
      await restoreIdentity(words)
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
          if (currentRoomCode === code) {
            if (joinExpiryTimer) { clearTimeout(joinExpiryTimer); joinExpiryTimer = null }
            await leaveRoom()
            currentRoomCode = null
            currentRoomConfig = null
            knownPeers.clear()
            peerPubkeys.clear()
            pendingJoins.clear()
            pendingProposals = []
            seenMessageIds.clear()
            readReceipts.clear()
            lastSentReadId = null
            isApproved = true
            const overlay = document.getElementById('approval-overlay')
            if (overlay) overlay.style.display = 'none'
            showHome()
          }
          await removeRoom(code)
          const identity = getIdentity()
          if (identity) renderSidebar(identity, getRooms())
        }
        return
      }
      const roomEl = e.target.closest('.sidebar-room')
      if (roomEl && roomEl.dataset.roomCode) {
        enterRoom(roomEl.dataset.roomCode)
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
  msgInput?.addEventListener('input', () => autoResizeTextarea(msgInput))
  msgInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      sendMessage()
    }
  })

  $('#btn-send')?.addEventListener('click', sendMessage)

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
    if (yesBtn) handleVote(yesBtn.dataset.voteYes, true)
    if (noBtn) handleVote(noBtn.dataset.voteNo, false)
    if (banBtn) {
      const pubkey = banBtn.dataset.banPubkey
      const username = banBtn.dataset.banUsername || ''
      showBanModal(pubkey, username)
    }
  })

  $('#btn-back-home')?.addEventListener('click', () => {
    if (window.innerWidth <= 768) {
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
    const url = $('#input-relay-url').value.trim()
    if (!url || !url.startsWith('ws')) { toast('Invalid relay URL', 'error'); return }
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

  // P2P Signaling settings
  let p2pManageType = null  // 'nostr' or 'torrent'
  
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
          <span style="font-size:.8rem">${display}</span>
          <button class="btn btn-ghost btn-sm" data-remove-p2p="${i}" style="padding:2px 8px">✕</button>
        </div>
      `
    }).join('')
  }
  
function openP2PModal(type) {
    p2pManageType = type
    const title = $('#p2p-manage-title')
    const input = $('#input-p2p-url')
    const csvInput = $('#input-p2p-csv')
    const turnCreds = $('#turn-credentials')

    if (type === 'nostr') {
      if (title) title.textContent = 'Manage Nostr Relays'
      if (input) input.placeholder = 'wss://relay.example.com'
      renderP2PManageList(getNostrRelays())
      if (turnCreds) turnCreds.style.display = 'none'
    } else if (type === 'torrent') {
      if (title) title.textContent = 'Manage Torrent Trackers'
      if (input) input.placeholder = 'wss://tracker.example.com'
      renderP2PManageList(getTorrentTrackers())
      if (turnCreds) turnCreds.style.display = 'none'
    } else if (type === 'stun') {
      if (title) title.textContent = 'Manage STUN Servers'
      if (input) input.placeholder = 'stun:stun.example.com:3478'
      renderP2PManageList(getStunServers())
      if (turnCreds) turnCreds.style.display = 'none'
    } else if (type === 'turn') {
      if (title) title.textContent = 'Manage TURN Servers'
      if (input) input.placeholder = 'turn:turn.example.com:3478 or turns:...'
      renderP2PManageList(getTurnServers())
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
      items = p2pManageType === 'nostr' ? getNostrRelays() : getTorrentTrackers()
      if (!items.includes(url)) {
        items.push(url)
      }
    } else if (p2pManageType === 'stun') {
      if (!url.startsWith('stun:')) {
        toast('STUN URL must start with stun:', 'error')
        return
      }
      items = getStunServers()
      if (!items.includes(url)) {
        items.push(url)
      }
    } else if (p2pManageType === 'turn') {
      if (!url.startsWith('turn:') && !url.startsWith('turns:')) {
        toast('TURN URL must start with turn: or turns:', 'error')
        return
      }
      items = getTurnServers()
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
    let items
    if (p2pManageType === 'nostr') {
      items = getNostrRelays()
    } else if (p2pManageType === 'torrent') {
      items = getTorrentTrackers()
    } else if (p2pManageType === 'stun') {
      items = getStunServers()
    } else if (p2pManageType === 'turn') {
      items = getTurnServers()
    }
    if (items && items[idx]) {
      items.splice(idx, 1)
      renderP2PManageList(items)
    }
  })
  
  $('#btn-p2p-save')?.addEventListener('click', async () => {
    const csvInput = $('#input-p2p-csv')
    const csvText = csvInput?.value?.trim()

    if (p2pManageType === 'nostr') {
      let items = getNostrRelays()
      if (csvText) {
        const lines = csvText.split(/[\n,]/).map(s => s.trim()).filter(s => s.startsWith('wss://'))
        for (const url of lines) { if (!items.includes(url)) items.push(url) }
      }
      await setNostrRelays(items)
    } else if (p2pManageType === 'torrent') {
      let items = getTorrentTrackers()
      if (csvText) {
        const lines = csvText.split(/[\n,]/).map(s => s.trim()).filter(s => s.startsWith('wss://'))
        for (const url of lines) { if (!items.includes(url)) items.push(url) }
      }
      await setTorrentTrackers(items)
    } else if (p2pManageType === 'stun') {
      let items = getStunServers()
      if (csvText) {
        const lines = csvText.split(/[\n,]/).map(s => s.trim()).filter(s => s.startsWith('stun:'))
        for (const url of lines) { if (!items.includes(url)) items.push(url) }
      }
      await setStunServers(items)
    } else if (p2pManageType === 'turn') {
      // TURN items are already in the list, just save (no CSV import for TURN with creds)
      await setTurnServers(getTurnServers())
    }

    hideModal('p2p-manage')
  })
  
  $('#btn-p2p-cancel')?.addEventListener('click', () => hideModal('p2p-manage'))
  
  function openSettings() {
    const identity = getIdentity()
    if (identity) {
      $('#settings-username').value = identity.username
      const pkField = $('#settings-pubkey')
      if (pkField) pkField.value = identity.pubkey
    }
    renderRelays(getRelays(currentRoomCode || ''))
    renderSettingsRecovery([], false)
    renderP2PToggles()
    renderAccentPicker(getAccentColor())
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
      clearAllData()
      location.reload()
    }
  })

  $('#btn-export-backup')?.addEventListener('click', () => {
    exportScope = 'light'
    showModal('export')
    const scopeBtns = $$('#export-scope-toggle .btn')
    scopeBtns.forEach(b => b.classList.toggle('active', b.dataset.scope === 'light'))
    $('#export-scope-hint').textContent = 'Exports identity, rooms, and settings (no messages).'
    $('#export-encrypt-toggle').checked = false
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
      if (!pw || pw.length < 4) {
        $('#export-password-error').textContent = 'Password must be at least 4 characters.'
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
      if (identity) {
        await enterRoom(code)
        history.replaceState(null, '', location.pathname)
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
      { value: 'change_name', label: 'Change room name' },
      { value: 'toggle_encryption', label: 'Toggle E2EE' }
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
      { value: 'unban_proposals', label: 'Restore proposal rights' }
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
    case 'toggle_encryption':
      container.innerHTML = '<p class="hint">This will toggle end-to-end encryption for the room.</p>'
      break
    case 'change_threshold':
      container.innerHTML = '<input type="number" id="proposal-threshold" class="input" placeholder="0.51" min="0.01" max="1.0" step="0.01" value="0.51" aria-label="Vote threshold">'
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
    case 'toggle_encryption':
      return { enable: true }
    case 'change_threshold': {
      const threshold = parseFloat($('#proposal-threshold')?.value)
      if (isNaN(threshold) || threshold < 0.01 || threshold > 1.0) return null
      return { threshold }
    }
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
  vote.sig = await identitySign(JSON.stringify({ type: 'vote', proposalId, approve, voter: identity.pubkey, ts: vote.ts }))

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
    await applyProposal(proposal)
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
          sendToPeer(pid, { type: 'join_rejected', reason: 'vote_failed', roomCode: currentRoomCode, pubkey: getIdentity()?.pubkey, username: getIdentity()?.username })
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
    case 'toggle_encryption':
      currentRoomConfig = await updateConfig(currentRoomCode, { encrypted: payload.enable })
      refreshRoomStatus()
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
      }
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
  broadcast({
    type: 'config_update',
    roomCode: currentRoomCode,
    proposal
  })
  refreshRoomStatus()
  renderSidebar(getIdentity(), getRooms())

  if (!configVerified) requestConfigFromPeers()
  else if (getApprovedMemberCount() > 1) requestConfigFromPeers()
}

boot().catch(e => {
  console.error('fChat boot failed:', e)
  document.body.innerHTML = '<div style="padding:2rem;color:var(--danger)">fChat failed to start. Check console for details.</div>'
})
