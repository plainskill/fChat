import { $, $$, on, normalizeRoomCode, formatRoomCode, generateRoomCode, roomCodeToTopic, debounce, pubKeyShort } from './utils.js'
import { showView, showModal, hideModal, toast, renderRecoveryPhrase, renderImportGrid, getImportWords, renderHome, renderRoomHeader, renderRoomStatus, renderMessages, renderMembers, renderRelays, renderSettingsRecovery, autoResizeTextarea, setTheme, confirm, initConfirmHandler } from './ui.js'
import { createIdentity, restoreIdentity, loadIdentity, getIdentity, updateUsername, getRooms, addRoom, removeRoom, updateRoomLastSeen, getRelays, setRelays, clearAllData } from './identity.js'
import { validateMnemonic, wordsFromInput } from './bip39.js'
import { joinRoom, leaveRoom, broadcast, getPeerCount, sendToPeer, sendToRelay, requestRelaySync, connectRelay } from './network.js'
import { createChatMessage, createSystemMessage, loadMessages, loadConfig, updateConfig, getDefaultConfig } from './room.js'
import { createProposal, tallyVotes } from './voting.js'
import { saveMessage, saveMessages } from './storage.js'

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

  const identity = await loadIdentity()
  if (identity) {
    showHome()
  } else {
    showView('welcome')
  }

  wireEvents()
  initMarkdown()
}

function showHome() {
  const identity = getIdentity()
  if (!identity) return
  const rooms = getRooms()
  renderHome(identity, rooms)
  showView('home')
}

function refreshRoomStatus() {
  if (!currentRoomCode) return
  const activeCount = 1 + getPeerCount()
  renderRoomStatus({
    memberCount: activeCount,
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
  const config = await loadConfig(currentRoomCode)
  currentRoomConfig = config || getDefaultConfig()

  const roomData = getRooms().find(r => r.code === currentRoomCode)
  const roomName = currentRoomConfig.name || roomData?.name || formatRoomCode(currentRoomCode)

  renderRoomHeader({ code: currentRoomCode, name: roomName })
  renderRoomStatus({
    memberCount: 1 + getPeerCount(),
    encrypted: currentRoomConfig.encrypted,
    relayConnected: false
  })

  const identity = getIdentity()
  renderMessages(msgs.map(m => ({
    ...m,
    _html: m.type === 'chat' ? renderMarkdown(m.content?.text || '') : undefined
  })), identity)

  addRoom(currentRoomCode, roomName)
  updateRoomLastSeen(currentRoomCode)
  knownPeers.clear()
  knownPeers.set(identity.pubkey, { pubkey: identity.pubkey, username: identity.username })

  try {
    await joinRoom(currentRoomCode, topic, handlePeerMessage, handlePeerJoin, handlePeerLeave)
    toast('Connected to room', 'success')
  } catch (e) {
    toast('P2P connecting — peers will appear when they join', 'info')
  }

  const relays = getRelays(currentRoomCode)
  for (const url of relays) {
    try {
      await connectRelay(url, currentRoomCode, handleRelayMessage)
      toast('Relay connected')
      renderRoomStatus({ memberCount: 1 + getPeerCount(), encrypted: currentRoomConfig.encrypted, relayConnected: true })
      requestRelaySync(currentRoomCode, 0)
    } catch {}
  }

  showView('room')
  $('#input-message')?.focus()
}

async function handlePeerJoin(peerId) {
  const identity = getIdentity()
  knownPeers.set(peerId, { pubkey: peerId, username: pubKeyShort(peerId) })

  const sysMsg = await createSystemMessage(currentRoomCode, 'peer_join', {
    text: `A peer joined the room`,
    peerId
  })
  broadcast({ ...sysMsg, roomCode: currentRoomCode })
  refreshRoomStatus()
  refreshMessageList()

  const msgs = await loadMessages(currentRoomCode)
  const rooms = getRooms().map(r => ({ code: r.code, name: r.name }))
  const activeProposals = pendingProposals.filter(p => !p.resolved && p.expires > Date.now())
  sendToPeer(peerId, {
    type: 'sync',
    roomCode: currentRoomCode,
    messages: msgs.slice(-100),
    config: currentRoomConfig,
    username: identity.username,
    pubkey: identity.pubkey,
    rooms,
    proposals: activeProposals
  })
}

async function handlePeerLeave(peerId) {
  knownPeers.delete(peerId)
  const sysMsg = await createSystemMessage(currentRoomCode, 'peer_leave', {
    text: `A peer left the room`,
    peerId
  })
  broadcast({ ...sysMsg, roomCode: currentRoomCode })
  refreshRoomStatus()
  refreshMessageList()
}

const seenMessageIds = new Set()

async function handlePeerMessage(data, peerId) {
  if (!data || !data.type) return
  if (data.roomCode && data.roomCode !== currentRoomCode) return

  if (data.type === 'sync' && data.messages) {
    if (data.username && data.pubkey) {
      knownPeers.set(data.pubkey, { pubkey: data.pubkey, username: data.username })
    }
    let newCount = 0
    for (const msg of data.messages) {
      if (!seenMessageIds.has(msg.id)) {
        await saveMessage(currentRoomCode, msg)
        seenMessageIds.add(msg.id)
        newCount++
      }
    }
    if (data.config) {
      currentRoomConfig = { ...getDefaultConfig(), ...data.config }
      await updateConfig(currentRoomCode, currentRoomConfig)
      renderRoomHeader({ code: currentRoomCode, name: currentRoomConfig.name })
      refreshRoomStatus()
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
          pendingProposals.push(p)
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
    seenMessageIds.add(data.id)
    await saveMessage(currentRoomCode, data)
    if (data.author && data.username) {
      knownPeers.set(data.author, { pubkey: data.author, username: data.username })
    }
    await refreshMessageList()
  }

  if (data.type === 'system') {
    if (seenMessageIds.has(data.id)) return
    seenMessageIds.add(data.id)
    await saveMessage(currentRoomCode, data)
    await refreshMessageList()
  }

  if (data.type === 'proposal') {
    pendingProposals.push(data)
    toast('New proposal: ' + (data.summary || 'Vote requested'), 'info')
    renderActiveProposals()
  }

  if (data.type === 'vote') {
    const proposal = pendingProposals.find(p => p.id === data.proposalId)
    if (proposal && !proposal.resolved) {
      if (!proposal.votes) proposal.votes = []
      const alreadyVoted = proposal.votes.some(v => v.voter === data.voter)
      if (!alreadyVoted) {
        proposal.votes.push(data)
        renderActiveProposals()
        const result = tallyVotes(proposal, 1 + getPeerCount())
        if (result.passed) {
          proposal.resolved = true
          await applyProposal(proposal)
          pendingProposals = pendingProposals.filter(p => p.id !== proposal.id)
          const sysMsg = await createSystemMessage(currentRoomCode, 'proposal_passed', {
            text: `Vote passed: ${proposal.summary}`
          })
          broadcast({ ...sysMsg, roomCode: currentRoomCode })
          await refreshMessageList()
          renderActiveProposals()
        }
      }
    }
  }

  if (data.type === 'config_update') {
    currentRoomConfig = { ...currentRoomConfig, ...data.config }
    await updateConfig(currentRoomCode, data.config)
    renderRoomHeader({ code: currentRoomCode, name: currentRoomConfig.name })
    refreshRoomStatus()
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
      for (const msg of data.messages) {
        if (!seenMessageIds.has(msg.id)) {
          await saveMessage(currentRoomCode, msg)
          seenMessageIds.add(msg.id)
        }
      }
      await refreshMessageList()
    })()
  }
}

async function sendMessage() {
  const input = $('#input-message')
  if (!input || !input.value.trim()) return
  if (!currentRoomCode) return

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
    const totalMembers = 1 + getPeerCount()
    const remaining = Math.max(0, Math.round((proposal.expires - Date.now()) / 60000))

    banner.innerHTML = `
      <span class="proposal-text">🗳️ ${proposal.username || pubKeyShort(proposal.author)} proposed: ${proposal.summary}</span>
      <span class="vote-info">${yesCount + noCount}/${totalMembers} voted · ${remaining}m left</span>
      <div class="vote-btns">
        <button class="btn btn-ghost btn-sm" data-vote-yes="${proposal.id}">👍 ${yesCount}</button>
        <button class="btn btn-ghost btn-sm" data-vote-no="${proposal.id}">👎 ${noCount}</button>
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
      showView('recovery')
    } catch (e) {
      toast('Failed to create identity: ' + e.message, 'error')
    }
  })

  $('#btn-show-import')?.addEventListener('click', () => {
    renderImportGrid()
    showView('import')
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

  $('#btn-back-welcome')?.addEventListener('click', () => showView('welcome'))

  $('#btn-saved-phrase')?.addEventListener('click', () => {
    pendingMnemonic = null
    showHome()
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

  $('#btn-newroom-confirm')?.addEventListener('click', async () => {
    const name = $('#input-room-name').value.trim()
    if (!name) return
    hideModal('modal-newroom')
    const code = generateRoomCode()
    await updateConfig(code, { name })
    addRoom(code, name)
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
    roomList.addEventListener('click', (e) => {
      const leaveBtn = e.target.closest('.room-leave-btn')
      if (leaveBtn) {
        const code = leaveBtn.dataset.leaveRoom
        if (code) {
          removeRoom(code)
          const identity = getIdentity()
          if (identity) renderHome(identity, getRooms())
        }
        return
      }
      const card = e.target.closest('.room-card')
      if (card && card.dataset.roomCode) enterRoom(card.dataset.roomCode)
    })
  }

  $('#btn-leave-room')?.addEventListener('click', async () => {
    const code = currentRoomCode
    await leaveRoom()
    if (code) removeRoom(code)
    currentRoomCode = null
    currentRoomConfig = null
    knownPeers.clear()
    pendingProposals = []
    seenMessageIds.clear()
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
      renderMembers([...knownPeers.values()], getIdentity())
    }
  })

  document.addEventListener('click', (e) => {
    const author = e.target.closest('[data-pubkey]')
    if (author) {
      const pubkey = author.dataset.pubkey
      if (pubkey) {
        navigator.clipboard.writeText(pubkey).then(() => toast('Public key copied!', 'success'))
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
    if (yesBtn) handleVote(yesBtn.dataset.voteYes, true)
    if (noBtn) handleVote(noBtn.dataset.voteNo, false)
  })

  $('#btn-settings')?.addEventListener('click', () => {
    const identity = getIdentity()
    if (identity) $('#settings-username').value = identity.username
    renderRelays(getRelays(currentRoomCode || ''))
    renderSettingsRecovery([], false)
    showView('settings')
  })

  $('#btn-back-home')?.addEventListener('click', () => showHome())

  $('#btn-update-username')?.addEventListener('click', () => {
    const name = $('#settings-username').value.trim()
    if (name) {
      updateUsername(name)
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

  $('#btn-add-relay')?.addEventListener('click', () => {
    const url = $('#input-relay-url').value.trim()
    if (!url || !url.startsWith('ws')) { toast('Invalid relay URL', 'error'); return }
    const rc = currentRoomCode || 'global'
    const relays = getRelays(rc)
    if (!relays.includes(url)) {
      relays.push(url)
      setRelays(rc, relays)
      renderRelays(relays)
      $('#input-relay-url').value = ''
      toast('Relay added', 'success')
    }
  })

  on('[data-remove-relay]', 'click', (e, el) => {
    const idx = parseInt(el.dataset.removeRelay)
    const rc = currentRoomCode || 'global'
    const relays = getRelays(rc)
    relays.splice(idx, 1)
    setRelays(rc, relays)
    renderRelays(relays)
  })

  $('#btn-theme-dark')?.addEventListener('click', () => setTheme('dark'))
  $('#btn-theme-light')?.addEventListener('click', () => setTheme('light'))
  $('#btn-theme-system')?.addEventListener('click', () => setTheme('system'))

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
}

function renderProposalFields() {
  const category = $('#select-proposal-category').value
  const container = $('#proposal-form-fields')
  if (!container) return

  const actionOptions = {
    settings: [
      { value: 'change_name', label: 'Change room name' },
      { value: 'toggle_encryption', label: 'Toggle E2EE' },
      { value: 'go_private', label: 'Make invite-only' },
      { value: 'go_public', label: 'Make publicly joinable' }
    ],
    membership: [
      { value: 'kick', label: 'Kick a member' },
      { value: 'ban', label: 'Ban a member' }
    ],
    moderation: [
      { value: 'mute', label: 'Mute a member' },
      { value: 'delete_message', label: 'Delete a message' }
    ],
    meta: [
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
    case 'mute':
      container.innerHTML = '<input type="text" id="proposal-pubkey" class="input mono" placeholder="Member public key" style="font-size:.8rem">'
      break
    case 'toggle_encryption':
      container.innerHTML = '<p class="hint">This will toggle end-to-end encryption for the room.</p>'
      break
    case 'go_private':
    case 'go_public':
      container.innerHTML = '<p class="hint">This will change the room join policy.</p>'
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
    case 'mute': {
      const pubkey = $('#proposal-pubkey')?.value?.trim()
      if (!pubkey) return null
      return { pubkey }
    }
    case 'toggle_encryption':
      return { enable: true }
    case 'go_private':
      return { invite_only: true }
    case 'go_public':
      return { invite_only: false }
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
  const alreadyVoted = proposal.votes.some(v => v.voter === identity.pubkey)
  if (alreadyVoted) {
    toast('You already voted on this proposal', 'info')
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
  broadcast({ ...vote, roomCode: currentRoomCode })
  sendToRelay({ ...vote, roomCode: currentRoomCode })

  proposal.votes.push(vote)
  renderActiveProposals()

  const result = tallyVotes(proposal, 1 + getPeerCount())
  if (result.passed) {
    proposal.resolved = true
    await applyProposal(proposal)
    pendingProposals = pendingProposals.filter(p => p.id !== proposalId)
    const sysMsg = await createSystemMessage(currentRoomCode, 'proposal_passed', {
      text: `Vote passed: ${proposal.summary}`
    })
    broadcast({ ...sysMsg, roomCode: currentRoomCode })
    await refreshMessageList()
    renderActiveProposals()
    toast('Vote passed: ' + proposal.summary, 'success')
  }
}

async function applyProposal(proposal) {
  if (!currentRoomCode) return
  const { action, payload } = proposal
  switch (action) {
    case 'change_name':
      currentRoomConfig = await updateConfig(currentRoomCode, { name: payload.name })
      renderRoomHeader({ code: currentRoomCode, name: currentRoomConfig.name })
      break
    case 'go_private':
      currentRoomConfig = await updateConfig(currentRoomCode, { invite_only: true })
      break
    case 'go_public':
      currentRoomConfig = await updateConfig(currentRoomCode, { invite_only: false })
      break
    case 'change_threshold':
      currentRoomConfig = await updateConfig(currentRoomCode, { vote_threshold: payload.threshold })
      break
    case 'toggle_encryption':
      currentRoomConfig = await updateConfig(currentRoomCode, { encrypted: payload.enable })
      refreshRoomStatus()
      break
    case 'ban':
      const banList = currentRoomConfig.ban_list || []
      banList.push(payload.pubkey)
      currentRoomConfig = await updateConfig(currentRoomCode, { ban_list: banList })
      break
  }
  broadcast({ type: 'config_update', roomCode: currentRoomCode, config: currentRoomConfig })
  refreshRoomStatus()
}

boot().catch(e => {
  console.error('fChat boot failed:', e)
  document.body.innerHTML = '<div style="padding:2rem;color:#f85149">fChat failed to start. Check console for details.</div>'
})
