export function normalizeRoomCode(raw) {
  return raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase().substring(0, 10)
}

export function formatRoomCode(code) {
  const c = normalizeRoomCode(code)
  if (c.length <= 4) return c
  if (c.length <= 8) return c.slice(0, 4) + '-' + c.slice(4)
  return c.slice(0, 4) + '-' + c.slice(4, 8) + '-' + c.slice(8)
}

export function pubKeyShort(pubkey) {
  if (!pubkey || pubkey.length < 12) return pubkey || ''
  return '@' + pubkey.slice(2, 6) + '…' + pubkey.slice(-4)
}

export function formatUserDisplay(pubkey, username, options = {}) {
  if (!pubkey) return ''
  const shortKey = pubkey.slice(2, 6)
  const display = username ? `${username} (${shortKey})` : pubKeyShort(pubkey)
  const cssClass = options.cssClass || 'user-display'
  const title = options.title !== false ? 'Click to copy public key' : ''
  return `<span class="${cssClass}" data-pubkey="${pubkey}"${title ? ` title="${title}"` : ''}>${escapeHtml(display)}</span>`
}

export async function sha256(data) {
  const buf = typeof data === 'string' ? new TextEncoder().encode(data) : data
  const hash = await crypto.subtle.digest('SHA-256', buf)
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('')
}

export async function roomCodeToTopic(code) {
  return (await sha256('fchat:room:' + normalizeRoomCode(code))).substring(0, 32)
}

export function debounce(fn, ms) {
  let t
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms) }
}

export function formatTime(ts) {
  const d = new Date(ts)
  const now = new Date()
  const isToday = d.toDateString() === now.toDateString()
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  if (isToday) return time
  const yesterday = new Date(now); yesterday.setDate(yesterday.getDate() - 1)
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday ' + time
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + time
}

export function formatDate(ts) {
  return new Date(ts).toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' })
}

export function timeAgo(ts) {
  const s = Math.floor((Date.now() - ts) / 1000)
  if (s < 60) return 'just now'
  const m = Math.floor(s / 60)
  if (m < 60) return m + 'm ago'
  const h = Math.floor(m / 60)
  if (h < 24) return h + 'h ago'
  const d = Math.floor(h / 24)
  return d + 'd ago'
}

export function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let code = ''
  const arr = new Uint8Array(10)
  crypto.getRandomValues(arr)
  for (let i = 0; i < 10; i++) code += chars[arr[i] % chars.length]
  return code
}

export function secureRandomBytes(n) {
  const buf = new Uint8Array(n)
  crypto.getRandomValues(buf)
  return buf
}

export function escapeHtml(s) {
  const d = document.createElement('div')
  d.textContent = s
  return d.innerHTML
}

export function $(sel, el) { return (el || document).querySelector(sel) }
export function $$(sel, el) { return [...(el || document).querySelectorAll(sel)] }

export function on(sel, event, handler, el) {
  ;(el || document).addEventListener(event, (e) => {
    const target = e.target.closest(sel)
    if (target) handler(e, target)
  })
}
