import { $, $$, on, formatTime, pubKeyShort, formatRoomCode, formatUserDisplay } from './utils.js'

const views = ['welcome', 'recovery', 'import', 'home', 'room', 'settings']

const AVATAR_COLORS = [
  '#7c3aed','#db2777','#ea580c','#ca8a04','#16a34a',
  '#0891b2','#2563eb','#9333ea','#e11d48','#059669',
  '#d97706','#4f46e5'
]

function avatarColor(str) {
  let hash = 0
  for (let i = 0; i < str.length; i++) hash = str.charCodeAt(i) + ((hash << 5) - hash)
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length]
}

function avatarInitial(name) {
  return (name || '?')[0].toUpperCase()
}

function avatarHTML(pubkey, name, size = 32) {
  const color = avatarColor(pubkey)
  const initial = avatarInitial(name)
  const cls = size <= 28 ? 'member-avatar' : size <= 36 ? 'user-avatar' : size <= 40 ? 'room-avatar' : 'msg-avatar'
  return `<div class="${cls}" style="background:${color};width:${size}px;height:${size}px;font-size:${Math.round(size * .4)}px">${initial}</div>`
}

export { avatarColor, avatarHTML }

export function showView(name) {
  for (const v of views) {
    const el = $(`#view-${v}`)
    if (el) el.classList.toggle('active', v === name)
  }
  window.scrollTo(0, 0)
}

export function showModal(id) {
  const el = $(`#${id}`)
  if (el) el.classList.add('active')
}

export function hideModal(id) {
  const el = $(`#${id}`)
  if (el) el.classList.remove('active')
}

export function toast(message, type = 'info', duration = 4000) {
  const container = $('#toasts')
  const el = document.createElement('div')
  el.className = `toast${type !== 'info' ? ' toast-' + type : ''}`
  const icon = type === 'success' ? '✓' : type === 'error' ? '✕' : 'ℹ'
  el.innerHTML = `<span class="toast-icon">${icon}</span><span>${message}</span>`
  container.appendChild(el)
  setTimeout(() => {
    el.style.animation = 'toast-out .25s ease forwards'
    setTimeout(() => el.remove(), 250)
  }, duration)
}

export function renderRecoveryPhrase(words) {
  const grid = $('#recovery-words')
  grid.innerHTML = ''
  words.forEach((word, i) => {
    const div = document.createElement('div')
    div.className = 'recovery-word'
    div.innerHTML = `<span class="num">${i + 1}</span> ${word}`
    grid.appendChild(div)
  })
}

export function renderImportGrid() {
  const grid = $('#import-words')
  grid.innerHTML = ''
  for (let i = 0; i < 12; i++) {
    const input = document.createElement('input')
    input.type = 'text'
    input.className = 'import-word-input'
    input.placeholder = (i + 1).toString()
    input.autocomplete = 'off'
    input.dataset.index = i
    input.addEventListener('keydown', (e) => {
      if (e.key === ' ' || e.key === 'Tab' || e.key === 'Enter') {
        e.preventDefault()
        const inputs = $$('.import-word-input')
        if (i < 11 && inputs[i + 1]) inputs[i + 1].focus()
      }
      if (e.key === 'Backspace' && !e.target.value && i > 0) {
        e.preventDefault()
        const inputs = $$('.import-word-input')
        if (inputs[i - 1]) inputs[i - 1].focus()
      }
    })
    input.addEventListener('paste', (e) => {
      e.preventDefault()
      const text = (e.clipboardData || window.clipboardData).getData('text')
      const words = text.trim().split(/\s+/).filter(w => w.length > 0)
      const inputs = $$('.import-word-input')
      words.forEach((w, j) => {
        if (i + j < 12 && inputs[i + j]) {
          inputs[i + j].value = w.toLowerCase()
          inputs[i + j].dispatchEvent(new Event('input'))
        }
      })
      const nextIdx = Math.min(i + words.length, 11)
      if (inputs[nextIdx]) inputs[nextIdx].focus()
    })
    grid.appendChild(input)
  }
}

export function getImportWords() {
  return $$('.import-word-input')
    .map(el => el.value.trim().toLowerCase())
    .filter(w => w.length > 0)
}

export function renderHome(identity, rooms) {
  const avatarEl = $('#home-avatar') || document.querySelector('.home-header .user-avatar')
  if (avatarEl) {
    avatarEl.style.background = avatarColor(identity.pubkey)
    avatarEl.textContent = avatarInitial(identity.username)
  }
  $('#home-username').textContent = identity.username
  $('#home-pubkey').textContent = pubKeyShort(identity.pubkey)
  const list = $('#room-list-items')
  if (rooms.length === 0) {
    list.innerHTML = '<div class="room-list-empty"><div class="empty-icon">🏠</div>No rooms yet. Create or join one to get started.</div>'
    return
  }
  list.innerHTML = rooms.map(r => {
    const name = r.name || formatRoomCode(r.code)
    const isPending = r.status === 'pending'
    return `<div class="room-card${isPending ? ' room-pending' : ''}" data-room-code="${r.code}">
      ${avatarHTML(r.code, name, 40)}
      <div class="room-card-info">
        <div class="room-card-name">${name}${isPending ? ' <span class="pending-badge">Pending</span>' : ''}</div>
        <div class="room-card-meta">
          <span class="online-dot off"></span>
          ${isPending ? 'Awaiting approval' : (r.lastSeen ? new Date(r.lastSeen).toLocaleDateString() : 'New')}
        </div>
      </div>
      <button class="room-leave-btn" data-leave-room="${r.code}" aria-label="Leave room">✕</button>
    </div>`
  }).join('')
}

export function renderRoomHeader(room) {
  $('#room-name').textContent = room.name || formatRoomCode(room.code)
  $('#room-code').textContent = formatRoomCode(room.code)
}

export function renderRoomStatus(status) {
  const el = $('#room-status')
  const parts = []
  if (status.memberCount !== undefined) parts.push(`<span class="status-item">${status.memberCount} member${status.memberCount !== 1 ? 's' : ''}</span>`)
  if (status.voteThreshold !== undefined) parts.push(`<span class="status-item">🗳 ${Math.round(status.voteThreshold * 100)}% threshold</span>`)
  parts.push(`<span class="status-item"><span class="lock-icon">${status.encrypted ? '🔒' : '🔓'}</span> E2EE${status.encrypted ? '' : ' off'}</span>`)
  if (status.relayConnected) parts.push(`<span class="status-item"><span class="relay-icon">⚡</span> relay</span>`)
  el.innerHTML = parts.join('')
}

export function renderMessages(messages, identity) {
  const area = $('#message-area')
  const empty = $('#room-empty')
  if (empty) empty.style.display = messages.length > 0 ? 'none' : ''

  const fragment = document.createDocumentFragment()
  let lastDate = ''
  let lastAuthor = ''
  let lastTs = 0
  let currentGroup = null

  for (const msg of messages) {
    const date = new Date(msg.ts).toDateString()
    if (date !== lastDate) {
      const divider = document.createElement('div')
      divider.className = 'date-divider'
      divider.textContent = date === new Date().toDateString() ? 'Today' : new Date(msg.ts).toLocaleDateString([], { month: 'long', day: 'numeric' })
      fragment.appendChild(divider)
      lastDate = date
      lastAuthor = ''
      currentGroup = null
    }

    if (msg.type === 'system') {
      const div = document.createElement('div')
      div.className = 'msg-system'
      div.textContent = msg.content?.event || msg.content?.text || ''
      fragment.appendChild(div)
      lastAuthor = ''
      currentGroup = null
      continue
    }

    if (msg.type === 'chat') {
      const isSelf = msg.author === identity?.pubkey
      const username = isSelf ? identity.username : (msg.username || null)
      const authorDisplay = formatUserDisplay(msg.author, username)
      const gap = msg.ts - lastTs > 300000 || msg.author !== lastAuthor

      if (gap) {
        currentGroup = document.createElement('div')
        currentGroup.className = 'msg-group'

        const header = document.createElement('div')
        header.className = 'msg-group-header'
        header.innerHTML = `
          ${avatarHTML(msg.author, username || pubKeyShort(msg.author), 32)}
          <div class="msg-group-meta">
            <span class="msg-author" style="color:${avatarColor(msg.author)}">${authorDisplay}</span>
            <span class="msg-time-inline">${formatTime(msg.ts)}</span>
          </div>
        `
        currentGroup.appendChild(header)
        fragment.appendChild(currentGroup)
      }

      const div = document.createElement('div')
      div.className = 'message'
      div.dataset.id = msg.id

      const text = document.createElement('div')
      text.className = 'msg-text'
      if (msg._html) {
        text.innerHTML = msg._html
      } else {
        text.textContent = msg.content?.text || ''
      }
      div.appendChild(text)

      const delBtn = document.createElement('button')
      delBtn.className = 'msg-delete-btn'
      delBtn.dataset.deleteMsg = msg.id
      delBtn.dataset.deleteAuthor = msg.author
      delBtn.dataset.deleteUsername = username
      delBtn.title = 'Propose deletion'
      delBtn.textContent = '🗑'
      div.appendChild(delBtn)

      if (currentGroup) currentGroup.appendChild(div)
      else fragment.appendChild(div)

      lastAuthor = msg.author
      lastTs = msg.ts
    }
  }

  while (area.childNodes.length > 1) area.removeChild(area.lastChild)
  area.appendChild(fragment)
  area.scrollTop = area.scrollHeight
}

export function renderVoteBanner(proposal, votes, totalMembers, onVote) {
  const el = document.createElement('div')
  el.className = 'vote-banner'
  el.dataset.proposalId = proposal.id

  const yesCount = votes.filter(v => v.approve).length
  const noCount = votes.filter(v => !v.approve).length
  const totalVotes = yesCount + noCount
  const remaining = Math.max(0, Math.round((proposal.expires - Date.now()) / 60000))

  el.innerHTML = `
    <span class="proposal-text">🗳️ ${proposal.username || pubKeyShort(proposal.author)} proposed: ${proposal.summary}</span>
    <span class="vote-info">${totalVotes}/${totalMembers} voted · ${remaining}m left</span>
    <div class="vote-btns">
      <button class="btn btn-ghost btn-sm" data-vote="yes">👍 ${yesCount}</button>
      <button class="btn btn-ghost btn-sm" data-vote="no">👎 ${noCount}</button>
    </div>
  `

  el.querySelector('[data-vote="yes"]').addEventListener('click', () => onVote(proposal.id, true))
  el.querySelector('[data-vote="no"]').addEventListener('click', () => onVote(proposal.id, false))

  return el
}

export function renderMembers(members, identity) {
  const list = $('#members-list')
  list.innerHTML = members.map(m => {
    const isSelf = m.pubkey === identity?.pubkey
    const username = isSelf ? identity.username : (m.username || null)
    const display = formatUserDisplay(m.pubkey, username)
    return `<div class="member-item" data-pubkey="${m.pubkey}" style="cursor:pointer">
      ${avatarHTML(m.pubkey, username || pubKeyShort(m.pubkey), 28)}
      <div class="member-info">
        ${display}${isSelf ? ' <span class="member-you">(you)</span>' : ''}
      </div>
    </div>`
  }).join('')
}

export function renderRelays(relays) {
  const list = $('#relay-list')
  list.innerHTML = relays.map((url, i) => {
    const key = getRelayUsageKey(url)
    return `<div class="relay-item">
      <div>
        <span>${url}</span>
        ${key ? '<span class="relay-key-badge">key</span>' : ''}
      </div>
      <button class="btn btn-ghost btn-sm" data-remove-relay="${i}">✕</button>
    </div>`
  }).join('')
}

function getRelayUsageKey(url) {
  try {
    const all = JSON.parse(localStorage.getItem('fchat_relay_usage_keys') || '{}')
    return all[url] || ''
  } catch { return '' }
}

export function renderSettingsRecovery(words, visible) {
  const el = $('#settings-recovery-words')
  if (visible) {
    el.textContent = words.join('  ')
    el.classList.add('visible')
  } else {
    el.classList.remove('visible')
    el.textContent = ''
  }
}

export function autoResizeTextarea(el) {
  el.style.height = 'auto'
  el.style.height = Math.min(el.scrollHeight, 160) + 'px'
}

let _confirmCb = null

export function confirm(title, message) {
  return new Promise(resolve => {
    _confirmCb = resolve
    $('#confirm-title').textContent = title
    $('#confirm-message').textContent = message
    showModal('modal-confirm')
  })
}

export function initConfirmHandler() {
  $('#btn-confirm-ok').addEventListener('click', () => {
    hideModal('modal-confirm')
    if (_confirmCb) { _confirmCb(true); _confirmCb = null }
  })
  $('#btn-confirm-cancel').addEventListener('click', () => {
    hideModal('modal-confirm')
    if (_confirmCb) { _confirmCb(false); _confirmCb = null }
  })
}

export function setTheme(theme) {
  if (theme === 'system') {
    document.documentElement.removeAttribute('data-theme')
    const dark = matchMedia('(prefers-color-scheme: dark)').matches
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  } else {
    document.documentElement.dataset.theme = theme
  }
  localStorage.setItem('fchat_theme', theme)
  $$('.theme-toggle .btn').forEach(b => b.classList.toggle('active', b.id === `btn-theme-${theme}`))
}
