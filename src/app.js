import { $, $$, on, normalizeRoomCode, formatRoomCode, generateRoomCode, roomCodeToTopic, debounce, pubKeyShort, formatUserDisplay, sha256 } from './utils.js'
import { showView, showOverlay, hideOverlay, showModal, hideModal, toast, renderRecoveryPhrase, renderImportGrid, getImportWords, renderSidebar, renderRoomHeader, renderRoomStatus, renderMessages, renderMembers, renderRelays, renderSettingsRecovery, renderAccentPicker, applyAccentColor, autoResizeTextarea, setTheme, confirm, initConfirmHandler } from './ui.js'
import { createIdentity, restoreIdentity, loadIdentity, getIdentity, updateUsername, getRooms, addRoom, removeRoom, updateRoomLastSeen, getRelays, setRelays, getRelayUsageKey, setRelayUsageKey, clearAllData, sign as identitySign, syncRoomsFromIndexedDB, getTorrentTrackers, setTorrentTrackers, getNostrRelays, setNostrRelays, getNostrOverride, setNostrOverride, getTorrentOverride, setTorrentOverride, getAccentColor, setAccentColor } from './identity.js'
import { validateMnemonic, wordsFromInput } from './bip39.js'
import { joinRoom, leaveRoom, broadcast, getPeerCount, getPeerIds, sendToPeer, sendToRelay, requestRelaySync, connectRelay } from './network.js'
import { createChatMessage, createSystemMessage, loadMessages, loadConfig, updateConfig, getDefaultConfig } from './room.js'
import { createProposal, tallyVotes } from './voting.js'
import { saveMessage, saveMessages, addVoteRecord, hasVoted, saveProposal, getActiveProposals } from './storage.js'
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

  const theme = localStorage.getItem('fchat_theme') || 'system'
  setTheme(theme)
  
  const accent = getAccentColor()
  applyAccentColor(accent)

  const identity = await loadIdentity()
  if (identity) {
    await syncRoomsFromIndexedDB()
    renderSidebar(identity, getRooms())
    showView('room')
    showOverlay(null)
  } else {
    showOverlay('welcome')
  }

  wireEvents()
  initMarkdown()
}

function showHome() {
  const identity = getIdentity()
  if (!identity) return
  renderSidebar(identity, getRooms())
  showView('room')
  currentRoomCode = null
  currentRoomConfig = null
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
    relayConnected: false
  })
}

async function refreshMessageList() {
  if (!currentRoomCode) return
  const msgs = await loadMessages(currentRoomCode)
  const identity = getIdentity()
  renderMessages(msgs.map(m => ({
    ...m,
    _html: m.type === 'chat' ? renderMarkdown(m.content?.text || '') : undefined
  })), identity)
}

async function enterRoom(code) {
  currentRoomCode = normalizeRoomCode(code)
  const topic = await roomCodeToTopic(currentRoomCode)

  const msgs = await loadMessages(currentRoomCode)
  seenMessageIds.clear()
  msgs.forEach(m => seenMessageIds.add(m.id))
  let config = await loadConfig(currentRoomCode)
  config = config || getDefaultConfig()
  currentRoomConfig = config
  // Sync config name to room list
  if (config.name) syncRoomNameToRoomList(currentRoomCode, config.name)

  pendingProposals = await getActiveProposals(currentRoomCode)

  const identity = getIdentity()
  const wasApproved = (currentRoomConfig.allow_list || []).includes(identity.pubkey) || currentRoomConfig.creator === identity.pubkey
  isApproved = wasApproved

  const roomData = getRooms().find(r => r.code === currentRoomCode)
  const roomName = currentRoomConfig.name || roomData?.name || formatRoomCode(currentRoomCode)

  renderRoomHeader({ code: currentRoomCode, name: roomName })
  renderRoomStatus({
    memberCount: getApprovedMemberCount(),
    voteThreshold: currentRoomConfig?.vote_threshold || 0.51,
    encrypted: currentRoomConfig.encrypted,
    relayConnected: false
  })

  renderMessages(msgs.map(m => ({
    ...m,
    _html: m.type === 'chat' ? renderMarkdown(m.content?.text || '') : undefined
  })), identity)

  renderActiveProposals()

  addRoom(currentRoomCode, roomName, wasApproved ? 'active' : 'pending')
  renderSidebar(getIdentity(), getRooms())
  updateRoomLastSeen(currentRoomCode)
  knownPeers.clear()
  peerPubkeys.clear()
  pendingJoins.clear()
  knownPeers.set(identity.pubkey, { pubkey: identity.pubkey, username: identity.username })

  const overlay = document.getElementById('approval-overlay')
  if (!wasApproved) {
    if (overlay) overlay.style.display = 'flex'
  } else {
    if (overlay) overlay.style.display = 'none'
  }

  joinExpiryTimer = null

  try {
    await joinRoom(currentRoomCode, topic, handlePeerMessage, handlePeerJoin, handlePeerLeave)
    if (wasApproved) toast('Connected to room', 'success')
    else toast('Connected — waiting for approval', 'info')
  } catch (e) {
    toast('P2P connecting — peers will appear when they join', 'info')
  }

  const relays = getRelays(currentRoomCode)
  for (const url of relays) {
    try {
      await connectRelay(url, currentRoomCode, handleRelayMessage, getIdentity, identitySign, getRelayUsageKey(url))
      toast('Relay connected')
      renderRoomStatus({ memberCount: getApprovedMemberCount(), voteThreshold: currentRoomConfig?.vote_threshold || 0.51, encrypted: currentRoomConfig.encrypted, relayConnected: true })
      requestRelaySync(currentRoomCode, 0)
    } catch {}
  }

  showView('room')
  $('#sidebar')?.classList.remove('mobile-open')
  $$('.sidebar-room').forEach(el => el.classList.toggle('active', el.dataset.roomCode === currentRoomCode))
  if (wasApproved) $('#input-message')?.focus()
}

const seenMessageIds = new Set()

async function admitPeer(peerId, pubkey, username) {
  const shortKey = pubkey.slice(2, 6)
  const displayName = username ? `${username} (${shortKey})` : pubKeyShort(pubkey)
  const sysMsg = await createSystemMessage(currentRoomCode, 'peer_join', {
    text: `${displayName} joined the room`,
  })
  broadcast({ ...sysMsg, roomCode: currentRoomCode })
  refreshRoomStatus()
  refreshMessageList()

  const msgs = await loadMessages(currentRoomCode)
  const rooms = getRooms().map(r => ({ code: r.code, name: r.name }))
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
    rooms
  })
}

function getApprovedMemberCount() {
  const allowList = currentRoomConfig?.allow_list || []
  const creator = currentRoomConfig?.creator
  const approved = new Set(allowList)
  if (creator) approved.add(creator)
  return Math.max(1, approved.size)
}

function resolveUsernames(summary, payload) {
  if (!payload?.pubkey) return summary
  const known = knownPeers.get(payload.pubkey)
  const username = payload.username || known?.username
  if (username) {
    const shortKey = payload.pubkey.slice(2, 6)
    const displayName = `${username} (${shortKey})`
    return summary
      .replace(pubKeyShort(payload.pubkey), displayName)
      .replace(payload.pubkey.slice(0, 8) + '…', displayName)
      .replace(payload.pubkey, displayName)
  }
  return summary
}

async function verifySignature(pubkeyHex, signatureB64, data) {
  try {
    const pubKey = await importPublicJWKFromHex(pubkeyHex)
    return cryptoVerify(pubKey, signatureB64, data)
  } catch {
    return false
  }
}

async function isValidIncomingMessage(msg) {
  if (msg.type === 'chat') {
    if (!msg.sig || !msg.author) return false
    const banList = currentRoomConfig?.ban_list || []
    const mutedList = currentRoomConfig?.muted_list || []
    if (banList.includes(msg.author) || mutedList.includes(msg.author)) return false
    const expectedId = await sha256(msg.prev + msg.author + msg.ts + (msg.content?.text || ''))
    if (msg.id !== expectedId) return false
    const msgData = JSON.stringify({ type: msg.type, id: msg.id, prev: msg.prev, author: msg.author, ts: msg.ts, content: msg.content })
    return verifySignature(msg.author, msg.sig, msgData)
  }
  if (msg.type === 'system') {
    return msg.author === 'system' && msg.content?.event
  }
  return false
}

async function isValidProposal(proposal) {
  if (!proposal.author) return false
  if (proposal.sig) {
    const proposalData = JSON.stringify({ id: proposal.id, author: proposal.author, action: proposal.action, category: proposal.category, created: proposal.created })
    return verifySignature(proposal.author, proposal.sig, proposalData)
  }
  return false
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
  if (!isApproved) return
  const identity = getIdentity()
  if (!identity) return

  const nonce = (await sha256('challenge' + peerId + Date.now() + Math.random())).slice(0, 32)
  pendingJoins.set(peerId, { nonce, ts: Date.now() })

  sendToPeer(peerId, {
    type: 'challenge',
    nonce,
    roomCode: currentRoomCode
  })
}

async function handlePeerLeave(peerId) {
  const pubkey = peerPubkeys.get(peerId)
  if (pubkey) knownPeers.delete(pubkey)
  peerPubkeys.delete(peerId)
  pendingJoins.delete(peerId)

  const sysMsg = await createSystemMessage(currentRoomCode, 'peer_leave', {
    text: `A peer left the room`,
    peerId
  })
  broadcast({ ...sysMsg, roomCode: currentRoomCode })
  refreshRoomStatus()
  refreshMessageList()
}

async function handlePeerMessage(data, peerId) {
  if (!data || !data.type) return
  if (data.roomCode && data.roomCode !== currentRoomCode) return

  if (data.type === 'challenge') {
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
    pendingJoins.delete(peerId)

    const valid = await verifySignature(data.pubkey, data.sig, data.nonce)
    if (!valid) return

    const banList = currentRoomConfig.ban_list || []
    const mutedList = currentRoomConfig.muted_list || []
    if (banList.includes(data.pubkey)) {
      sendToPeer(peerId, {
        type: 'join_rejected',
        reason: 'banned',
        roomCode: currentRoomCode
      })
      return
    }
    if (mutedList.includes(data.pubkey)) {
      sendToPeer(peerId, {
        type: 'join_rejected',
        reason: 'muted',
        roomCode: currentRoomCode
      })
      return
    }

    peerPubkeys.set(peerId, data.pubkey)
    knownPeers.set(data.pubkey, { pubkey: data.pubkey, username: data.username })

    const allowList = currentRoomConfig.allow_list || []
    const isCreator = data.pubkey === currentRoomConfig.creator
    const isAllowed = isCreator || allowList.includes(data.pubkey)

    if (isAllowed) {
      await admitPeer(peerId, data.pubkey, data.username)
    } else {
      const requestKey = data.pubkey
      if (pendingJoinRequests.has(requestKey)) return
      pendingJoinRequests.add(requestKey)
      
      const existingJoinProposal = pendingProposals.find(
        p => p.action === 'join' && p.payload?.pubkey === data.pubkey && !p.resolved && p.expires > Date.now()
      )
      if (!existingJoinProposal) {
        const proposal = await createProposal(currentRoomCode, 'membership', 'join', {
          pubkey: data.pubkey,
          username: data.username
        }, 'standard')
        pendingProposals.push(proposal)
        broadcast({ ...proposal, roomCode: currentRoomCode })
        renderActiveProposals()
        const shortKey = data.pubkey.slice(2, 6)
        const displayName = data.username ? `${data.username} (${shortKey})` : pubKeyShort(data.pubkey)
        toast(`Join request from ${displayName}`, 'info')
      }
      
      setTimeout(() => pendingJoinRequests.delete(requestKey), 5000)
      sendToPeer(peerId, {
        type: 'join_pending',
        roomCode: currentRoomCode
      })
    }
    return
  }

  if (data.type === 'join_pending') {
    isApproved = false
    const el = document.getElementById('approval-overlay')
    if (el) el.style.display = 'flex'
    addRoom(currentRoomCode, currentRoomConfig?.name || formatRoomCode(currentRoomCode), 'pending')
    toast('Waiting for room approval...', 'info')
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
        isApproved = true
        const overlay = document.getElementById('approval-overlay')
        if (overlay) overlay.style.display = 'none'
        showHome()
      }
    }, expiry + 60000)
    return
  }

  if (data.type === 'join_rejected') {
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
    isApproved = true
    const overlay = document.getElementById('approval-overlay')
    if (overlay) overlay.style.display = 'none'
    showHome()
    return
  }

  if (data.type === 'join_approved') {
    const wasAlreadyApproved = isApproved
    isApproved = true
    if (joinExpiryTimer) { clearTimeout(joinExpiryTimer); joinExpiryTimer = null }
    const el = document.getElementById('approval-overlay')
    if (el) el.style.display = 'none'
    if (!wasAlreadyApproved) toast('You\'ve been approved! Welcome to the room.', 'success')
    if (data.messages) {
      let newCount = 0
      for (const msg of data.messages) {
        if (!seenMessageIds.has(msg.id)) {
          if (await isValidIncomingMessage(msg)) {
            await saveMessage(currentRoomCode, msg)
            seenMessageIds.add(msg.id)
            newCount++
          }
        }
      }
      if (newCount > 0) await refreshMessageList()
    }
    if (data.config) {
      // Merge incoming config with existing, preferring existing non-empty values
      const existingConfig = currentRoomConfig || await loadConfig(currentRoomCode) || getDefaultConfig()
      const mergedConfig = { ...getDefaultConfig() }
      // First apply existing config
      for (const [key, value] of Object.entries(existingConfig)) {
        if (value !== undefined && value !== null) {
          mergedConfig[key] = value
        }
      }
      // Then apply incoming config (but don't overwrite non-empty existing values with empty)
      for (const [key, value] of Object.entries(data.config)) {
        if (value !== undefined && value !== null) {
          if (value === '' && mergedConfig[key] !== '' && mergedConfig[key] !== undefined) {
            continue // Keep existing non-empty value
          }
          mergedConfig[key] = value
        }
      }
      currentRoomConfig = mergedConfig
      await updateConfig(currentRoomCode, mergedConfig)
      const roomName = currentRoomConfig.name || formatRoomCode(currentRoomCode)
      renderRoomHeader({ code: currentRoomCode, name: roomName })
      addRoom(currentRoomCode, roomName, 'active')
      syncRoomNameToRoomList(currentRoomCode, roomName)
      refreshRoomStatus()
      // Update room list if on home screen
      const homeView = document.getElementById('home-view')
      if (homeView && homeView.style.display !== 'none') {
        const identity = getIdentity()
        renderHome(identity, getRooms())
      }
    } else {
      addRoom(currentRoomCode, currentRoomConfig?.name || formatRoomCode(currentRoomCode), 'active')
      refreshRoomStatus()
    }
    if (data.rooms && Array.isArray(data.rooms)) {
      for (const room of data.rooms) {
        if (room.code && !getRooms().find(r => r.code === room.code)) {
          addRoom(room.code, room.name || formatRoomCode(room.code), 'active')
        }
      }
    }
    if (data.proposals && Array.isArray(data.proposals)) {
      for (const p of data.proposals) {
        if (!pendingProposals.find(existing => existing.id === p.id)) {
          if (await isValidProposal(p)) {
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
    return
  }

  if (!isApproved) return

  if (data.type === 'sync' && data.messages) {
    const senderPubkey = peerPubkeys.get(peerId) || data.pubkey
    if (!senderPubkey) return

    if (data.username && data.pubkey) {
      peerPubkeys.set(peerId, data.pubkey)
      knownPeers.set(data.pubkey, { pubkey: data.pubkey, username: data.username })
    }
    let newCount = 0
    for (const msg of data.messages) {
      if (!seenMessageIds.has(msg.id)) {
        if (await isValidIncomingMessage(msg)) {
          await saveMessage(currentRoomCode, msg)
          seenMessageIds.add(msg.id)
          newCount++
        }
      }
    }
    if (data.config) {
      // Config changes must come via config_update with proposal validation
      // Sync only provides messages and proposals, not config changes
    }
    if (data.rooms && Array.isArray(data.rooms)) {
      for (const room of data.rooms) {
        if (room.code && !getRooms().find(r => r.code === room.code)) {
          addRoom(room.code, room.name || formatRoomCode(room.code))
        }
      }
    }
    if (data.proposals && Array.isArray(data.proposals)) {
      for (const p of data.proposals) {
        if (!pendingProposals.find(existing => existing.id === p.id)) {
          if (await isValidProposal(p)) {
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
    if (data.author && (banList.includes(data.author) || mutedList.includes(data.author))) return
    if (!data.sig || !data.author) return
    const expectedId = await sha256(data.prev + data.author + data.ts + (data.content?.text || ''))
    if (data.id !== expectedId) return
    const msgData = JSON.stringify({ type: data.type, id: data.id, prev: data.prev, author: data.author, ts: data.ts, content: data.content })
    const valid = await verifySignature(data.author, data.sig, msgData)
    if (!valid) return
    seenMessageIds.add(data.id)
    await saveMessage(currentRoomCode, data)
    if (data.author && data.username) {
      knownPeers.set(data.author, { pubkey: data.author, username: data.username })
    }
    await refreshMessageList()
  }

  if (data.type === 'system') {
    if (seenMessageIds.has(data.id)) return
    return
  }

  if (data.type === 'proposal') {
    if (!await isValidProposal(data)) return
    if (pendingProposals.find(p => p.id === data.id)) return
    pendingProposals.push(data)
    if (currentRoomCode) await saveProposal(currentRoomCode, data)
    toast('New proposal: ' + (data.summary || 'Vote requested'), 'info')
    renderActiveProposals()
  }

  if (data.type === 'vote') {
    const proposal = pendingProposals.find(p => p.id === data.proposalId)
    if (proposal && !proposal.resolved) {
      if (!proposal.votes) proposal.votes = []
      if (!data.sig || !data.voter) return
      const voteData = JSON.stringify({ type: 'vote', proposalId: data.proposalId, approve: data.approve, voter: data.voter, ts: data.ts })
      const valid = await verifySignature(data.voter, data.sig, voteData)
      if (!valid) return

      const existingIdx = proposal.votes.findIndex(v => v.voter === data.voter)
      if (existingIdx >= 0) {
        proposal.votes[existingIdx] = data
      } else {
        proposal.votes.push(data)
        addVoteRecord(currentRoomCode, data.proposalId, data.voter)
      }
      if (currentRoomCode) await saveProposal(currentRoomCode, proposal)
      renderActiveProposals()
        const result = tallyVotes(proposal, getApprovedMemberCount())
        if (result.passed) {
          proposal.resolved = true
          await saveProposal(currentRoomCode, proposal)
          await applyProposal(proposal)
          pendingProposals = pendingProposals.filter(p => p.id !== proposal.id)
          const sysMsg = await createSystemMessage(currentRoomCode, 'proposal_passed', {
            text: `Vote passed: ${proposal.summary}`
          })
          broadcast({ ...sysMsg, roomCode: currentRoomCode })
          await refreshMessageList()
          renderActiveProposals()
        } else if (result.failed) {
          proposal.resolved = true
          await saveProposal(currentRoomCode, proposal)
          pendingProposals = pendingProposals.filter(p => p.id !== proposal.id)
          if (proposal.action === 'join' && proposal.payload?.pubkey) {
            for (const [pid, pk] of peerPubkeys) {
              if (pk === proposal.payload.pubkey) {
                sendToPeer(pid, { type: 'join_rejected', reason: 'vote_failed', roomCode: currentRoomCode })
                break
              }
            }
          }
          renderActiveProposals()
          toast('Proposal defeated: ' + proposal.summary, 'error')
        }
    }
  }

  if (data.type === 'config_update') {
    if (!data.proposal) return
    const proposal = data.proposal
    
    if (!await isValidProposal(proposal)) return
    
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
      case 'change_name':
        configChanges.name = payload.name
        break
      case 'change_threshold':
        configChanges.vote_threshold = payload.threshold
        break
      case 'toggle_encryption':
        configChanges.encrypted = payload.enable
        break
      case 'ban': {
        const banList = [...(currentRoomConfig?.ban_list || [])]
        if (!banList.includes(payload.pubkey)) banList.push(payload.pubkey)
        configChanges.ban_list = banList
        break
      }
      case 'join': {
        const allowList = [...(currentRoomConfig?.allow_list || [])]
        if (!allowList.includes(payload.pubkey)) allowList.push(payload.pubkey)
        configChanges.allow_list = allowList
        break
      }
      case 'kick': {
        const allowList = [...(currentRoomConfig?.allow_list || [])]
        configChanges.allow_list = allowList.filter(pk => pk !== payload.pubkey)
        break
      }
      case 'mute': {
        const mutedList = [...(currentRoomConfig?.muted_list || [])]
        if (!mutedList.includes(payload.pubkey)) mutedList.push(payload.pubkey)
        configChanges.muted_list = mutedList
        break
      }
      case 'unmute': {
        const mutedList = [...(currentRoomConfig?.muted_list || [])]
        configChanges.muted_list = mutedList.filter(pk => pk !== payload.pubkey)
        break
      }
      case 'delete_message': {
        const db = await import('./storage.js')
        const msgs = await db.getMessages(currentRoomCode)
        const targetMsg = msgs.find(m => m.id === payload.message_id)
        if (targetMsg) {
          const tombstone = { ...targetMsg, content: { text: '[message deleted]', event: 'deleted' }, _deleted: true }
          await db.saveMessage(currentRoomCode, tombstone)
          await refreshMessageList()
        }
        break
      }
      default:
        return
    }
    
    if (Object.keys(configChanges).length === 0 && action !== 'delete_message') return
    
    currentRoomConfig = { ...currentRoomConfig, ...configChanges }
    await updateConfig(currentRoomCode, configChanges)
    renderRoomHeader({ code: currentRoomCode, name: currentRoomConfig.name })
    syncRoomNameToRoomList(currentRoomCode, currentRoomConfig.name)
    refreshRoomStatus()
    const homeView = document.getElementById('home-view')
    if (homeView && homeView.style.display !== 'none') {
      const identity = getIdentity()
      renderHome(identity, getRooms())
    }
  }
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
          if (await isValidIncomingMessage(msg)) {
            await saveMessage(currentRoomCode, msg)
            seenMessageIds.add(msg.id)
            newCount++
          }
        }
      }
      if (newCount > 0) await refreshMessageList()
    })()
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
  if (identity && mutedList.includes(identity.pubkey)) {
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
    const proposerPubkeyShort = pubKeyShort(proposal.author)
    const summary = resolveUsernames(proposal.summary, proposal.payload)
    const identity = getIdentity()
    const myVote = (proposal.votes || []).find(v => v.voter === identity?.pubkey)

    const banBtn = proposal.action === 'join' && proposal.payload?.pubkey
      ? `<button class="btn btn-ghost btn-sm" data-ban-pubkey="${proposal.payload.pubkey}" data-ban-username="${proposal.payload.username || ''}" title="Propose ban">🚫</button>`
      : ''

    banner.innerHTML = `
      <span class="proposal-text">🗳️ ${proposerPubkeyShort} proposed: ${summary}</span>
      <span class="vote-info">${yesCount + noCount}/${totalMembers} voted · ${remaining}m left${myVote ? ` · you voted ${myVote.approve ? '👍' : '👎'}` : ''}</span>
      <div class="vote-btns">
        <button class="btn btn-ghost btn-sm${myVote?.approve ? ' active' : ''}" data-vote-yes="${proposal.id}">👍 ${yesCount}</button>
        <button class="btn btn-ghost btn-sm${myVote && !myVote.approve ? ' active' : ''}" data-vote-no="${proposal.id}">👎 ${noCount}</button>
        ${banBtn}
      </div>
    `
    container.appendChild(banner)
  }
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
    renderSidebar(getIdentity(), getRooms())
    hideOverlay()
  })

  $('#btn-copy-phrase')?.addEventListener('click', () => {
    if (pendingMnemonic) {
      navigator.clipboard.writeText(pendingMnemonic.join(' ')).then(() => toast('Copied!', 'success'))
    }
  })

  $('#btn-new-room')?.addEventListener('click', () => showModal('modal-newroom'))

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
    hideModal('modal-newroom')
    const code = generateRoomCode()
    const identity = getIdentity()
    await updateConfig(code, { name, creator: identity?.pubkey || '', allow_list: identity?.pubkey ? [identity.pubkey] : [] })
    addRoom(code, name, 'active')
    toast(`Room created! Code: ${formatRoomCode(code)}`, 'success')
    await enterRoom(code)
  })

  $('#btn-newroom-cancel')?.addEventListener('click', () => hideModal('modal-newroom'))

  $('#btn-join-room')?.addEventListener('click', () => {
    $('#input-join-code').value = ''
    $('#btn-join-confirm').disabled = true
    showModal('modal-join')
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
    hideModal('modal-join')
    await enterRoom(code)
  })

  $('#btn-join-cancel')?.addEventListener('click', () => hideModal('modal-join'))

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
          const msg = isPending 
            ? 'This will cancel your join request and remove the room. You can rejoin later.'
            : 'You will be removed from this room and will need to request to join again.'
          const ok = await confirm('Leave room?', msg)
          if (!ok) return
          if (currentRoomCode === code) {
            if (joinExpiryTimer) { clearTimeout(joinExpiryTimer); joinExpiryTimer = null }
            await leaveRoom()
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
        $('#sidebar')?.classList.remove('mobile-open')
      }
    })
  }

  $('#btn-leave-room')?.addEventListener('click', async () => {
    const code = currentRoomCode
    const ok = await confirm('Leave room?', 'You will be removed from this room and will need to request to join again.')
    if (!ok) return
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
    isApproved = true
    const overlay = document.getElementById('approval-overlay')
    if (overlay) overlay.style.display = 'none'
    showHome()
  })

  $('#room-code')?.addEventListener('click', async () => {
    if (currentRoomCode) {
      await navigator.clipboard.writeText(formatRoomCode(currentRoomCode))
      toast('Room code copied!', 'success')
    }
  })

  $('#btn-copy-code')?.addEventListener('click', async () => {
    if (currentRoomCode) {
      const url = location.origin + location.pathname + '#' + normalizeRoomCode(currentRoomCode)
      await navigator.clipboard.writeText(url)
      toast('Invite link copied!', 'success')
    }
  })

  $('#btn-members')?.addEventListener('click', () => {
    const panel = $('#members-panel')
    panel.classList.toggle('open')
    if (panel.classList.contains('open')) {
      // Show all approved members from allow_list, not just currently connected peers
      const allowList = currentRoomConfig?.allow_list || []
      const creator = currentRoomConfig?.creator
      const members = allowList.map(pubkey => ({
        pubkey,
        username: knownPeers.get(pubkey)?.username || (creator === pubkey ? 'Creator' : null)
      }))
      // Also include creator if not in allow_list
      if (creator && !allowList.includes(creator)) {
        members.unshift({ pubkey: creator, username: 'Creator' })
      }
      renderMembers(members, getIdentity())
    }
  })

  document.addEventListener('click', async (e) => {
    const author = e.target.closest('[data-pubkey]')
    if (author) {
      const pubkey = author.dataset.pubkey
      if (pubkey) {
        navigator.clipboard.writeText(pubkey).then(() => toast('Public key copied!', 'success'))
      }
      return
    }

    const delBtn = e.target.closest('[data-delete-msg]')
    if (delBtn && currentRoomCode) {
      const ok = await confirm('Propose message deletion?', 'This will create a vote for all members to decide.')
      if (ok) {
        try {
          const proposal = await createProposal(currentRoomCode, 'moderation', 'delete_message', {
            message_id: delBtn.dataset.deleteMsg,
            author: delBtn.dataset.deleteAuthor,
            username: delBtn.dataset.deleteUsername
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
    if (!currentRoomCode) return
    renderProposalFields()
    showModal('modal-proposal')
  })

  $$('#speed-toggle .btn').forEach(btn => {
    btn.addEventListener('click', () => {
      $$('#speed-toggle .btn').forEach(b => b.classList.remove('active'))
      btn.classList.add('active')
      proposalSpeed = btn.dataset.speed
    })
  })

  $('#btn-proposal-cancel')?.addEventListener('click', () => hideModal('modal-proposal'))

  $('#btn-proposal-submit')?.addEventListener('click', async () => {
    if (!currentRoomCode) return
    const activeCount = pendingProposals.filter(p => !p.resolved && p.expires > Date.now()).length
    const maxProposals = currentRoomConfig?.max_proposals || 3
    if (activeCount >= maxProposals) {
      toast(`Too many active proposals (max ${maxProposals})`, 'error')
      return
    }
    const cooldown = currentRoomConfig?.proposal_cooldown || 300000
    const lastProposal = pendingProposals
      .filter(p => p.author === getIdentity()?.pubkey)
      .sort((a, b) => b.created - a.created)[0]
    if (lastProposal && Date.now() - lastProposal.created < cooldown) {
      const remainingSec = Math.ceil((cooldown - (Date.now() - lastProposal.created)) / 1000)
      toast(`Wait ${remainingSec}s before creating another proposal`, 'error')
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
      hideModal('modal-proposal')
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
      $('#sidebar')?.classList.add('mobile-open')
    } else {
      showHome()
    }
  })
  $('#btn-back-settings')?.addEventListener('click', () => {
    showView('room')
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
    
    const nostrCheckbox = $('#toggle-nostr-override')
    const nostrStatus = $('#nostr-override-status')
    const nostrBtn = $('#btn-manage-nostr')
    
    const torrentCheckbox = $('#toggle-torrent-override')
    const torrentStatus = $('#torrent-override-status')
    const torrentBtn = $('#btn-manage-torrent')
    
    if (nostrCheckbox) nostrCheckbox.checked = nostrOverride
    if (nostrStatus) nostrStatus.textContent = nostrOverride ? 'Using custom' : 'Using defaults'
    if (nostrBtn) nostrBtn.style.display = nostrOverride ? 'inline-flex' : 'none'
    
    if (torrentCheckbox) torrentCheckbox.checked = torrentOverride
    if (torrentStatus) torrentStatus.textContent = torrentOverride ? 'Using custom' : 'Using defaults'
    if (torrentBtn) torrentBtn.style.display = torrentOverride ? 'inline-flex' : 'none'
  }
  
  function renderP2PManageList(items) {
    const list = $('#p2p-manage-list')
    if (!list) return
    if (items.length === 0) {
      list.innerHTML = '<p class="hint" style="text-align:center;padding:20px 0">No servers configured</p>'
      return
    }
    list.innerHTML = items.map((url, i) => `
      <div class="relay-item" style="margin-bottom:4px">
        <span style="font-size:.8rem">${url}</span>
        <button class="btn btn-ghost btn-sm" data-remove-p2p="${i}" style="padding:2px 8px">✕</button>
      </div>
    `).join('')
  }
  
  function openP2PModal(type) {
    p2pManageType = type
    const title = $('#p2p-manage-title')
    const input = $('#input-p2p-url')
    const csvInput = $('#input-p2p-csv')
    
    if (type === 'nostr') {
      if (title) title.textContent = 'Manage Nostr Relays'
      if (input) input.placeholder = 'wss://relay.example.com'
      renderP2PManageList(getNostrRelays())
    } else {
      if (title) title.textContent = 'Manage Torrent Trackers'
      if (input) input.placeholder = 'wss://tracker.example.com'
      renderP2PManageList(getTorrentTrackers())
    }
    
    if (input) input.value = ''
    if (csvInput) csvInput.value = ''
    showModal('modal-p2p-manage')
  }
  
  $('#toggle-nostr-override')?.addEventListener('change', (e) => {
    setNostrOverride(e.target.checked)
    renderP2PToggles()
  })
  
  $('#toggle-torrent-override')?.addEventListener('change', (e) => {
    setTorrentOverride(e.target.checked)
    renderP2PToggles()
  })
  
  $('#btn-manage-nostr')?.addEventListener('click', () => openP2PModal('nostr'))
  $('#btn-manage-torrent')?.addEventListener('click', () => openP2PModal('torrent'))
  
  $('#btn-p2p-add')?.addEventListener('click', () => {
    const input = $('#input-p2p-url')
    const url = input?.value?.trim()
    if (!url || !url.startsWith('wss://')) {
      toast('URL must start with wss://', 'error')
      return
    }
    
    const items = p2pManageType === 'nostr' ? getNostrRelays() : getTorrentTrackers()
    if (!items.includes(url)) {
      items.push(url)
      renderP2PManageList(items)
      input.value = ''
    }
  })
  
  on('[data-remove-p2p]', 'click', (e, el) => {
    const idx = parseInt(el.dataset.removeP2p)
    const items = p2pManageType === 'nostr' ? getNostrRelays() : getTorrentTrackers()
    items.splice(idx, 1)
    renderP2PManageList(items)
  })
  
  $('#btn-p2p-save')?.addEventListener('click', async () => {
    const csvInput = $('#input-p2p-csv')
    const csvText = csvInput?.value?.trim()
    
    let items = p2pManageType === 'nostr' ? getNostrRelays() : getTorrentTrackers()
    
    // Parse CSV/import if provided
    if (csvText) {
      const lines = csvText.split(/[\n,]/).map(s => s.trim()).filter(s => s.startsWith('wss://'))
      for (const url of lines) {
        if (!items.includes(url)) items.push(url)
      }
    }
    
    if (p2pManageType === 'nostr') {
      await setNostrRelays(items)
    } else {
      await setTorrentTrackers(items)
    }
    
    hideModal('modal-p2p-manage')
    toast('Saved', 'success')
  })
  
  $('#btn-p2p-cancel')?.addEventListener('click', () => hideModal('modal-p2p-manage'))
  
  function openSettings() {
    const identity = getIdentity()
    if (identity) $('#settings-username').value = identity.username
    renderRelays(getRelays(currentRoomCode || ''))
    renderSettingsRecovery([], false)
    renderP2PToggles()
    renderAccentPicker(getAccentColor())
    showView('settings')
    $('#sidebar')?.classList.remove('mobile-open')
  }
  
  $('#sidebar-user')?.addEventListener('click', openSettings)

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
  
  $('#input-accent-custom')?.addEventListener('change', (e) => {
    const color = e.target.value
    setAccentColor(color)
    applyAccentColor(color)
    renderAccentPicker(color)
  })

  $('#btn-clear-data')?.addEventListener('click', async () => {
    const ok = await confirm('Clear All Data?', 'This will permanently delete your identity and all messages. This cannot be undone.')
    if (ok) {
      await leaveRoom()
      clearAllData()
      toast('All data cleared', 'success')
      showView('welcome')
    }
  })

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
  showModal('modal-proposal')
}

function renderProposalFields() {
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
      { value: 'ban', label: 'Ban a member' },
      { value: 'join', label: 'Approve a member to join' }
    ],
    moderation: [
      { value: 'mute', label: 'Mute a member' },
      { value: 'unmute', label: 'Unmute a member' }
    ],
    governance: [
      { value: 'change_threshold', label: 'Change vote threshold' }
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

  $('#select-proposal-category')?.addEventListener('change', () => renderProposalFields())

  $('#select-proposal-action')?.addEventListener('change', () => renderPayloadFields())
  renderPayloadFields()
}

function renderPayloadFields() {
  const action = $('#select-proposal-action')?.value
  const container = $('#proposal-payload-fields')
  if (!container) return

  switch (action) {
    case 'change_name':
      container.innerHTML = '<input type="text" id="proposal-name" class="input" placeholder="New room name" maxlength="64">'
      break
    case 'kick':
    case 'ban':
    case 'join':
    case 'mute':
    case 'unmute':
      container.innerHTML = '<input type="text" id="proposal-pubkey" class="input mono" placeholder="Member public key" style="font-size:.8rem">'
      break
    case 'toggle_encryption':
      container.innerHTML = '<p class="hint">This will toggle end-to-end encryption for the room.</p>'
      break
    case 'change_threshold':
      container.innerHTML = '<input type="number" id="proposal-threshold" class="input" placeholder="0.51" min="0.01" max="1.0" step="0.01" value="0.51">'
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
    case 'ban':
    case 'join':
    case 'mute':
    case 'unmute': {
      const pubkey = $('#proposal-pubkey')?.value?.trim()
      if (!pubkey) return null
      const known = knownPeers.get(pubkey)
      return { pubkey, username: known?.username || '' }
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
    await saveProposal(currentRoomCode, proposal)
    await applyProposal(proposal)
    pendingProposals = pendingProposals.filter(p => p.id !== proposalId)
    const sysMsg = await createSystemMessage(currentRoomCode, 'proposal_passed', {
      text: `Vote passed: ${proposal.summary}`
    })
    broadcast({ ...sysMsg, roomCode: currentRoomCode })
    await refreshMessageList()
    renderActiveProposals()
    toast('Vote passed: ' + proposal.summary, 'success')
  } else if (result.failed) {
    proposal.resolved = true
    await saveProposal(currentRoomCode, proposal)
    pendingProposals = pendingProposals.filter(p => p.id !== proposalId)
    if (proposal.action === 'join' && proposal.payload?.pubkey) {
      for (const [pid, pk] of peerPubkeys) {
        if (pk === proposal.payload.pubkey) {
          sendToPeer(pid, { type: 'join_rejected', reason: 'vote_failed', roomCode: currentRoomCode })
          break
        }
      }
    }
    renderActiveProposals()
    toast('Proposal defeated: ' + proposal.summary, 'error')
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
      currentRoomConfig = await updateConfig(currentRoomCode, { vote_threshold: payload.threshold })
      toast(`Vote threshold changed to ${(payload.threshold * 100).toFixed(0)}%`, 'success')
      break
    case 'toggle_encryption':
      currentRoomConfig = await updateConfig(currentRoomCode, { encrypted: payload.enable })
      refreshRoomStatus()
      break
    case 'ban':
      const banList = currentRoomConfig.ban_list || []
      if (!banList.includes(payload.pubkey)) banList.push(payload.pubkey)
      currentRoomConfig = await updateConfig(currentRoomCode, { ban_list: banList })
      break
    case 'join': {
      const allowList = currentRoomConfig.allow_list || []
      if (!allowList.includes(payload.pubkey)) {
        allowList.push(payload.pubkey)
        currentRoomConfig = await updateConfig(currentRoomCode, { allow_list: allowList })
        for (const [pid, pk] of peerPubkeys) {
          if (pk === payload.pubkey) {
            await admitPeer(pid, payload.pubkey, payload.username || pubKeyShort(payload.pubkey))
            break
          }
        }
      }
      break
    }
    case 'kick': {
      const kickPeerId = [...peerPubkeys.entries()].find(([_, pk]) => pk === payload.pubkey)?.[0]
      if (kickPeerId) {
        knownPeers.delete(payload.pubkey)
        peerPubkeys.delete(kickPeerId)
        const allowList = currentRoomConfig.allow_list || []
        const updated = allowList.filter(pk => pk !== payload.pubkey)
        currentRoomConfig = await updateConfig(currentRoomCode, { allow_list: updated })
      }
      break
    }
    case 'mute': {
      const mutedList = currentRoomConfig.muted_list || []
      if (!mutedList.includes(payload.pubkey)) {
        mutedList.push(payload.pubkey)
        currentRoomConfig = await updateConfig(currentRoomCode, { muted_list: mutedList })
      }
      break
    }
    case 'unmute': {
      const mutedList = currentRoomConfig.muted_list || []
      const updated = mutedList.filter(pk => pk !== payload.pubkey)
      currentRoomConfig = await updateConfig(currentRoomCode, { muted_list: updated })
      break
    }
    case 'delete_message': {
      const db = await import('./storage.js')
      const msgs = await db.getMessages(currentRoomCode)
      const targetMsg = msgs.find(m => m.id === payload.message_id)
      if (targetMsg) {
        const tombstone = { ...targetMsg, content: { text: '[message deleted]', event: 'deleted' }, _deleted: true }
        await db.saveMessage(currentRoomCode, tombstone)
        await refreshMessageList()
      }
      break
    }
  }
  broadcast({
    type: 'config_update',
    roomCode: currentRoomCode,
    proposal
  })
  refreshRoomStatus()
}

boot().catch(e => {
  console.error('fChat boot failed:', e)
  document.body.innerHTML = '<div style="padding:2rem;color:#f85149">fChat failed to start. Check console for details.</div>'
})
