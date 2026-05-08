import { $, $$, on, formatTime, pubKeyShort, formatRoomCode, escapeHtml } from './utils.js'

const AVATAR_COLORS = [
  '#8b5cf6','#3b82f6','#06b6d4','#f43f5e','#f59e0b','#84cc16',
  '#ec4899','#14b8a6','#6366f1','#ef4444','#22c55e','#f97316'
]

function avatarColor(str) {
  let hash = 0
  for (let i = 0; i < str.length; i++) hash = str.charCodeAt(i) + ((hash << 5) - hash)
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length]
}

function avatarInitial(name) {
  return (name || '?')[0].toUpperCase()
}

function avatarHTML(pubkey, name, size = 28) {
  const color = avatarColor(pubkey)
  const initial = avatarInitial(name)
  const cls = size <= 24 ? 'msg-avatar' : size <= 28 ? 'sidebar-user-avatar' : 'sidebar-room-avatar'
  return `<div class="${cls}" style="background:${color};width:${size}px;height:${size}px;font-size:${Math.round(size * .42)}px">${initial}</div>`
}

export { avatarColor, avatarHTML }

export function showView(name) {
  $('.content-view.active')?.classList.remove('active')
  $(`#view-${name}`)?.classList.add('active')
}

export function showOverlay(name) {
  $('.overlay-view.active')?.classList.remove('active')
  $(`#overlay-${name}`)?.classList.add('active')
}

export function hideOverlay() {
  $('.overlay-view.active')?.classList.remove('active')
}

export function showModal(id) {
  $(`#modal-${id}`)?.classList.add('active')
}

export function hideModal(id) {
  $(`#modal-${id}`)?.classList.remove('active')
}

export function toast(message, type = 'info', duration = 4000) {
  const container = $('#toasts')
  const el = document.createElement('div')
  el.className = `toast${type !== 'info' ? ' toast-' + type : ''}`
  const icon = type === 'success' ? '✓' : type === 'error' ? '✕' : 'ℹ'
  el.innerHTML = `<span class="toast-icon">${icon}</span><span>${message}</span>`
  el.addEventListener('click', () => {
    el.classList.toggle('toast-expanded')
  })
  container.appendChild(el)
  setTimeout(() => {
    if (!el.classList.contains('toast-expanded')) {
      el.style.animation = 'toast-out .2s ease forwards'
      setTimeout(() => el.remove(), 200)
    }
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

export function renderSidebar(identity, rooms) {
  const avatar = $('#sidebar-avatar')
  if (avatar) {
    avatar.style.background = avatarColor(identity.pubkey)
    avatar.textContent = avatarInitial(identity.username)
  }
  $('#sidebar-username').textContent = identity.username
  $('#sidebar-pubkey').textContent = pubKeyShort(identity.pubkey)
  
  const list = $('#room-list-items')
  if (rooms.length === 0) {
    list.innerHTML = '<div style="padding:20px 12px;color:var(--text-muted);font-size:.8rem;text-align:center">No rooms yet</div>'
    return
  }
  
  const sorted = [...rooms].sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0))
  
  list.innerHTML = sorted.map(r => {
    const name = r.name || formatRoomCode(r.code)
    const isPending = r.status === 'pending'
    return `<div class="sidebar-room${isPending ? ' pending' : ''}" data-room-code="${r.code}">
      ${avatarHTML(r.code, name, 28)}
      <div class="sidebar-room-info">
        <div class="sidebar-room-name">${name}${isPending ? ' <span class="pending-dot"></span>' : ''}</div>
        <div class="sidebar-room-meta">${isPending ? 'Pending approval' : (r.lastSeen ? new Date(r.lastSeen).toLocaleDateString() : 'New')}</div>
      </div>
      <button class="sidebar-room-leave" data-leave-room="${r.code}" aria-label="Leave room">✕</button>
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
  if (status.memberCount !== undefined) parts.push(`<span class="status-item status-item-link" id="status-member-count" style="text-decoration:underline;cursor:pointer">${status.memberCount} member${status.memberCount !== 1 ? 's' : ''}</span>`)
  if (status.voteThreshold !== undefined) parts.push(`<span class="status-item">🗳 ${Math.round(status.voteThreshold * 100)}%</span>`)
  parts.push(`<span class="status-item"><span class="lock-icon">${status.encrypted ? '🔒' : '🔓'}</span> E2EE${status.encrypted ? '' : ' off'}</span>`)
  if (status.relayConnected) parts.push(`<span class="status-item">⚡ relay</span>`)
  if (status.configVerified === true) parts.push(`<span class="status-item" style="color:var(--success)">✓ config verified</span>`)
  else if (status.configVerified === false && status.memberCount > 1) parts.push(`<span class="status-item" style="color:var(--warning)">⚠ config unverified</span>`)
  el.innerHTML = parts.join('')
}

export function initRoomStatusClickHandlers() {
  document.addEventListener('click', (e) => {
    if (e.target.closest('#status-member-count')) {
      const btn = document.querySelector('#btn-members')
      if (btn) btn.click()
    }
  })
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
      divider.textContent = date === new Date().toDateString() ? 'Today' : new Date(msg.ts).toLocaleDateString([], { month: 'short', day: 'numeric' })
      fragment.appendChild(divider)
      lastDate = date
      lastAuthor = ''
      currentGroup = null
    }

    if (msg.type === 'system') {
      const div = document.createElement('div')
      div.className = 'msg-system'
      div.innerHTML = msg.content?.text || msg.content?.event || ''
      fragment.appendChild(div)
      lastAuthor = ''
      currentGroup = null
      continue
    }

    if (msg.type === 'chat') {
      const isSelf = msg.author === identity?.pubkey
      const username = isSelf ? identity.username : (msg.username || null)
      const shortKey = msg.author.slice(2, 6)
      const authorName = username ? `${username} (@${shortKey})` : `@${shortKey}…`
      const gap = msg.ts - lastTs > 300000 || msg.author !== lastAuthor

      if (gap) {
        currentGroup = document.createElement('div')
        currentGroup.className = 'msg-group'

        const header = document.createElement('div')
        header.className = 'msg-group-header'
        header.innerHTML = `
          ${avatarHTML(msg.author, username || pubKeyShort(msg.author), 24)}
          <div class="msg-group-meta">
            <span class="msg-author" style="color:${avatarColor(msg.author)}">${escapeHtml(authorName)}</span>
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

export function renderMembers(members, identity, status = {}) {
  const mutedList = status.mutedList || []
  const proposalBanList = status.proposalBanList || []
  const list = $('#members-list')
  list.innerHTML = members.map(m => {
    const isSelf = m.pubkey === identity?.pubkey
    const username = isSelf ? identity.username : (m.username || null)
    const shortKey = m.pubkey.slice(2, 6)
    const displayName = username ? `${username} (@${shortKey})` : `@${shortKey}…`
    const isMuted = mutedList.includes(m.pubkey)
    const isProposalBanned = proposalBanList.some(b => b.pubkey === m.pubkey)
    const badges = []
    if (isMuted) badges.push('<span class="member-badge badge-muted">muted</span>')
    if (isProposalBanned) badges.push('<span class="member-badge badge-propban">no proposals</span>')
    return `<div class="member-item" data-pubkey="${m.pubkey}" style="cursor:pointer">
      ${avatarHTML(m.pubkey, username || pubKeyShort(m.pubkey), 24)}
      <div class="member-info">
        ${escapeHtml(displayName)}${isSelf ? ' <span class="member-you">(you)</span>' : ''}${badges.length ? ' ' + badges.join(' ') : ''}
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
    showModal('confirm')
  })
}

export function initConfirmHandler() {
  $('#btn-confirm-ok').addEventListener('click', () => {
    hideModal('confirm')
    if (_confirmCb) { _confirmCb(true); _confirmCb = null }
  })
  $('#btn-confirm-cancel').addEventListener('click', () => {
    hideModal('confirm')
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
  $$('#btn-theme-dark, #btn-theme-light, #btn-theme-system').forEach(b => {
    b.classList.toggle('active', b.id === `btn-theme-${theme}`)
  })
}

export function renderAccentPicker(currentAccent) {
  const container = $('#accent-picker')
  if (!container) return
  
  const presets = [
    { name: 'Violet', color: '#8b5cf6' },
    { name: 'Blue', color: '#3b82f6' },
    { name: 'Cyan', color: '#06b6d4' },
    { name: 'Rose', color: '#f43f5e' },
    { name: 'Amber', color: '#f59e0b' },
    { name: 'Lime', color: '#84cc16' }
  ]
  
  container.innerHTML = presets.map(p => `
    <div class="accent-swatch${p.color === currentAccent ? ' active' : ''}" 
         data-accent="${p.color}" 
         style="background:${p.color}" 
         title="${p.name}"></div>
  `).join('') + `
    <div class="accent-custom" title="Custom color">
      <input type="color" id="input-accent-custom" value="${currentAccent}">
      <div class="accent-custom-preview" style="background:${currentAccent}"></div>
    </div>
  `
  
  const preview = container.querySelector('.accent-custom-preview')
  const customInput = $('#input-accent-custom')
  if (customInput && preview) {
    customInput.addEventListener('input', (e) => {
      preview.style.background = e.target.value
    })
  }
}

export function applyAccentColor(color) {
  const root = document.documentElement
  root.style.setProperty('--accent', color)
  
  const r = parseInt(color.slice(1, 3), 16)
  const g = parseInt(color.slice(3, 5), 16)
  const b = parseInt(color.slice(5, 7), 16)
  
  const hover = `#${Math.max(0, r - 16).toString(16).padStart(2, '0')}${Math.max(0, g - 16).toString(16).padStart(2, '0')}${Math.max(0, b - 16).toString(16).padStart(2, '0')}`
  root.style.setProperty('--accent-hover', hover)
  root.style.setProperty('--accent-subtle', `rgba(${r},${g},${b},.08)`)
}
