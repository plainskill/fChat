import { $, $$, on, formatTime, pubKeyShort, formatRoomCode, escapeHtml } from './utils.js'

const AVATAR_COLORS = [
  '#9d8ec7','#7a9ec7','#7ab8c7','#c77a8a','#c7a667','#8fb87a',
  '#c78aaa','#7ab8a8','#8a8ec7','#c77a7a','#7ab88a','#c79060'
]

const ANIM_EXIT = 200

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
  return `<div class="${cls}" style="background:linear-gradient(135deg,${color},color-mix(in srgb,${color} 80%,var(--text)));width:${size}px;height:${size}px;font-size:${Math.round(size * .42)}px">${initial}</div>`
}

export { avatarColor, avatarHTML }

export function showView(name) {
  const current = $('.content-view.active')
  const next = $(`#view-${name}`)
  if (current && current !== next) {
    current.classList.add('leaving')
    setTimeout(() => {
      current.classList.remove('active', 'leaving')
      if (next) { next.classList.add('active'); next.style.animation = 'none'; next.offsetHeight; next.style.animation = '' }
    }, 150)
  } else if (next) {
    next.classList.add('active')
  }
}

export function showOverlay(name) {
  const current = $('.overlay-view.active')
  const next = name ? $(`#overlay-${name}`) : null
  if (current) {
    current.classList.add('leaving')
    setTimeout(() => {
      current.classList.remove('active', 'leaving')
      if (next) { next.classList.add('active', 'entering'); setTimeout(() => next.classList.remove('entering'), 400) }
    }, ANIM_EXIT)
  } else if (next) {
    next.classList.add('active', 'entering')
    setTimeout(() => next.classList.remove('entering'), 400)
  }
}

export function hideOverlay() {
  const current = $('.overlay-view.active')
  if (current) {
    current.classList.add('leaving')
    setTimeout(() => current.classList.remove('active', 'leaving'), ANIM_EXIT)
  }
}

export function showModal(id) {
  const overlay = $(`#modal-${id}`)
  if (!overlay) return
  overlay.classList.remove('leaving')
  overlay.classList.add('active')
  const firstFocusable = overlay.querySelector('input,select,textarea,button:not([disabled])')
  if (firstFocusable) setTimeout(() => firstFocusable.focus(), 50)
  trapFocus(overlay)
}

export function hideModal(id) {
  const overlay = $(`#modal-${id}`)
  if (!overlay) return
  overlay.classList.add('leaving')
  releaseFocusTrap()
  setTimeout(() => {
    overlay.classList.remove('active', 'leaving')
  }, ANIM_EXIT)
}

let activeTrap = null

function trapFocus(container) {
  releaseFocusTrap()
  const handler = (e) => {
    if (e.key === 'Tab') {
      const focusable = container.querySelectorAll('input,select,textarea,button:not([disabled]),[tabindex]:not([tabindex="-1"])')
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (e.shiftKey) {
        if (document.activeElement === first) { e.preventDefault(); last.focus() }
      } else {
        if (document.activeElement === last) { e.preventDefault(); first.focus() }
      }
    }
  }
  container.addEventListener('keydown', handler)
  activeTrap = { container, handler }
}

function releaseFocusTrap() {
  if (activeTrap) {
    activeTrap.container.removeEventListener('keydown', activeTrap.handler)
    activeTrap = null
  }
}

function initGlobalModalHandlers() {
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const activeModal = $('.modal-overlay.active')
      if (activeModal) hideModal(activeModal.id.replace('modal-', ''))
    }
  })

  document.addEventListener('click', (e) => {
    if (e.target.classList.contains('modal-overlay') && e.target.classList.contains('active')) {
      hideModal(e.target.id.replace('modal-', ''))
    }
  })

  document.addEventListener('mousedown', (e) => {
    const btn = e.target.closest('.btn')
    if (btn) {
      const rect = btn.getBoundingClientRect()
      btn.style.setProperty('--ripple-x', ((e.clientX - rect.left) / rect.width * 100) + '%')
      btn.style.setProperty('--ripple-y', ((e.clientY - rect.top) / rect.height * 100) + '%')
    }
  })

  const backdrop = $('#sidebar-backdrop')
  if (backdrop) {
    backdrop.addEventListener('click', () => {
      closeMobileSidebar()
    })
  }
}

export function toast(message, type = 'info', duration = 4000) {
  const container = $('#toasts')
  const el = document.createElement('div')
  el.className = `toast${type !== 'info' ? ' toast-' + type : ''}`
  const icon = type === 'success' ? '\u2713' : type === 'error' ? '\u2715' : '\u2139'
  el.innerHTML = `<span class="toast-icon">${icon}</span><span>${escapeHtml(message)}</span>`
  el.addEventListener('click', () => {
    el.classList.toggle('toast-expanded')
  })
  container.appendChild(el)
  setTimeout(() => {
    if (!el.classList.contains('toast-expanded')) {
      el.classList.add('leaving')
      setTimeout(() => el.remove(), 250)
    }
  }, duration)
}

export function renderRecoveryPhrase(words) {
  const grid = $('#recovery-words')
  grid.innerHTML = ''
  words.forEach((word, i) => {
    const div = document.createElement('div')
    div.className = 'recovery-word'
    div.style.setProperty('--i', i)
    div.innerHTML = `<span class="num">${i + 1}</span> ${escapeHtml(word)}`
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
    input.setAttribute('aria-label', `Recovery word ${i + 1}`)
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
    avatar.style.background = `linear-gradient(135deg,${avatarColor(identity.pubkey)},color-mix(in srgb,${avatarColor(identity.pubkey)} 80%,var(--text)))`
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
  
  list.innerHTML = sorted.map((r, i) => {
    const name = r.name || formatRoomCode(r.code)
    const isPending = r.status === 'pending'
    return `<div class="sidebar-room stagger${isPending ? ' pending' : ''}" data-room-code="${r.code}" role="listitem" style="--i:${i}">
      ${avatarHTML(r.code, name, 28)}
      <div class="sidebar-room-info">
        <div class="sidebar-room-name">${escapeHtml(name)}${isPending ? ' <span class="pending-dot"></span>' : ''}</div>
        <div class="sidebar-room-meta">${isPending ? 'Pending approval' : (r.lastSeen ? new Date(r.lastSeen).toLocaleDateString() : 'New')}</div>
      </div>
      <button class="sidebar-room-leave" data-leave-room="${r.code}" aria-label="Leave room">\u2715</button>
    </div>`
  }).join('')
}

export function renderRoomHeader(room) {
  const name = room.name || formatRoomCode(room.code)
  const el = $('#room-name')
  if (el && el.textContent !== name) {
    el.style.animation = 'none'; el.offsetHeight; el.style.animation = ''
    el.textContent = name
  }
  $('#room-code').textContent = formatRoomCode(room.code)
}

export function renderRoomStatus(status) {
  const el = $('#room-status')
  const parts = []
  if (status.memberCount !== undefined) parts.push(`<span class="status-item status-item-link" id="status-member-count" style="text-decoration:underline;cursor:pointer">${status.memberCount} member${status.memberCount !== 1 ? 's' : ''}</span>`)
  if (status.voteThreshold !== undefined) parts.push(`<span class="status-item">\uD83D\uDDF3 ${Math.round(status.voteThreshold * 100)}%</span>`)
  parts.push(`<span class="status-item"><span class="lock-icon">${status.encrypted ? '\uD83D\uDD12' : '\uD83D\uDD13'}</span> E2EE${status.encrypted ? '' : ' off'}</span>`)
  if (status.relayConnected) parts.push(`<span class="status-item">\u26A1 relay</span>`)
  if (status.configVerified === true) parts.push(`<span class="status-item" style="color:var(--success)">\u2713 config verified</span>`)
  else if (status.configVerified === false && status.memberCount > 1) parts.push(`<span class="status-item" style="color:var(--warning)">\u26A0 config unverified</span>`)
  const prev = el.innerHTML
  el.innerHTML = parts.join('')
  if (prev !== el.innerHTML) {
    el.querySelectorAll('.status-item').forEach(item => item.classList.add('flash'))
  }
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

  // Build set of already-rendered message IDs
  const renderedIds = new Set()
  const renderedState = new Map()
  area.querySelectorAll('.message, .msg-system, .msg-deleted').forEach(el => {
    if (el.dataset.id) {
      renderedIds.add(el.dataset.id)
      renderedState.set(el.dataset.id, el.classList.contains('msg-deleted'))
    }
  })

  const fragment = document.createDocumentFragment()
  let lastDate = ''
  let lastAuthor = ''
  let lastTs = 0
  let currentGroup = null
  let newMessageCount = 0
  let forceGroupHeader = false

  for (const msg of messages) {
    if (renderedIds.has(msg.id)) {
      const wasDeleted = renderedState.get(msg.id)
      if (msg._deleted && !wasDeleted) {
        const existingEl = area.querySelector(`[data-id="${msg.id}"]`)
        if (existingEl) {
          const div = document.createElement('div')
          div.className = 'msg-deleted'
          div.dataset.id = msg.id
          div.textContent = msg.content?.text || '[deleted]'
          existingEl.replaceWith(div)
        }
      }
      lastDate = new Date(msg.ts).toDateString()
      if (msg.type === 'chat') {
        lastAuthor = msg.author
        lastTs = msg.ts
        forceGroupHeader = true
      } else if (msg.type === 'system' || msg._deleted) {
        lastAuthor = ''
        currentGroup = null
        forceGroupHeader = false
      }
      continue
    }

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
      div.dataset.id = msg.id
      div.textContent = msg.content?.text || msg.content?.event || ''
      fragment.appendChild(div)
      lastAuthor = ''
      currentGroup = null
      continue
    }

    if (msg._deleted) {
      const div = document.createElement('div')
      div.className = 'msg-deleted'
      div.dataset.id = msg.id
      div.textContent = msg.content?.text || '[deleted]'
      fragment.appendChild(div)
      lastAuthor = ''
      currentGroup = null
      continue
    }

    if (msg.type === 'chat') {
      newMessageCount++
      const isSelf = msg.author === identity?.pubkey
      const username = isSelf ? identity.username : (msg.username || null)
      const shortKey = msg.author.slice(2, 6)
      const authorName = username ? `${username} (@${shortKey})` : `@${shortKey}\u2026`
      const gap = msg.ts - lastTs > 300000 || msg.author !== lastAuthor || forceGroupHeader
      forceGroupHeader = false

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
      delBtn.setAttribute('aria-label', 'Propose message deletion')
      delBtn.textContent = '\uD83D\uDDD1'
      div.appendChild(delBtn)

      if (currentGroup) currentGroup.appendChild(div)
      else fragment.appendChild(div)

      lastAuthor = msg.author
      lastTs = msg.ts
    }
  }

  if (fragment.childNodes.length > 0) {
    const wasAtBottom = area.scrollTop >= area.scrollHeight - area.clientHeight - 50
    area.appendChild(fragment)
    if (wasAtBottom || newMessageCount <= 2) {
      requestAnimationFrame(() => { area.scrollTop = area.scrollHeight })
    }
  }
}

export function renderMembers(members, identity, status = {}) {
  const mutedList = status.mutedList || []
  const proposalBanList = status.proposalBanList || []
  const list = $('#members-list')
  list.innerHTML = members.map((m, i) => {
    const isSelf = m.pubkey === identity?.pubkey
    const username = isSelf ? identity.username : (m.username || null)
    const shortKey = m.pubkey.slice(2, 6)
    const displayName = username ? `${username} (@${shortKey})` : `@${shortKey}\u2026`
    const isMuted = mutedList.includes(m.pubkey)
    const isProposalBanned = proposalBanList.some(b => b.pubkey === m.pubkey)
    const badges = []
    if (isMuted) badges.push('<span class="member-badge badge-muted">muted</span>')
    if (isProposalBanned) badges.push('<span class="member-badge badge-propban">no proposals</span>')
    return `<div class="member-item" data-pubkey="${m.pubkey}" style="cursor:pointer;--i:${i}" tabindex="0" role="button" aria-label="Copy public key for ${escapeHtml(displayName)}">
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
    return `<div class="relay-item" style="--i:${i}">
      <div>
        <span>${escapeHtml(url)}</span>
        ${key ? '<span class="relay-key-badge">key</span>' : ''}
      </div>
      <button class="btn btn-ghost btn-sm" data-remove-relay="${i}" aria-label="Remove relay">\u2715</button>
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
    setTimeout(() => { if (!el.classList.contains('visible')) el.textContent = '' }, 350)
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
    { name: 'Lavender', color: '#9d8ec7' },
    { name: 'Steel', color: '#7a9ec7' },
    { name: 'Slate', color: '#7ab8c7' },
    { name: 'Rose', color: '#c77a8a' },
    { name: 'Bronze', color: '#c7a667' },
    { name: 'Sage', color: '#8fb87a' }
  ]
  
  const isCustom = !presets.some(p => p.color === currentAccent)
  container.innerHTML = presets.map(p => `
    <div class="accent-swatch${p.color === currentAccent ? ' active' : ''}" 
         data-accent="${p.color}" 
         style="background:linear-gradient(135deg,${p.color},color-mix(in srgb,${p.color} 80%,var(--text)))" 
         title="${p.name}" 
         role="button" 
         tabindex="0" 
         aria-label="Accent color: ${p.name}"></div>
  `).join('') + `
    <div class="accent-custom${isCustom ? ' active' : ''}" title="Custom color">
      <input type="color" id="input-accent-custom" value="${currentAccent}" aria-label="Custom accent color">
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
  root.style.setProperty('--accent-subtle', `rgba(${r},${g},${b},.1)`)
}

export function dismissBootLoader() {
  const loader = $('#boot-loader')
  if (loader) {
    loader.classList.add('fade-out')
    setTimeout(() => loader.remove(), 500)
  }
}

export function openMobileSidebar() {
  const sidebar = $('#sidebar')
  const backdrop = $('#sidebar-backdrop')
  if (sidebar) {
    sidebar.classList.remove('mobile-closing')
    sidebar.classList.add('mobile-open')
  }
  if (backdrop) {
    backdrop.classList.remove('leaving')
    backdrop.classList.add('active')
  }
}

export function closeMobileSidebar() {
  const sidebar = $('#sidebar')
  const backdrop = $('#sidebar-backdrop')
  if (sidebar) {
    sidebar.classList.add('mobile-closing')
    setTimeout(() => {
      sidebar.classList.remove('mobile-open', 'mobile-closing')
    }, 250)
  }
  if (backdrop) {
    backdrop.classList.add('leaving')
    setTimeout(() => {
      backdrop.classList.remove('active', 'leaving')
    }, 200)
  }
}

initGlobalModalHandlers()
