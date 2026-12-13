// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 plainskill
const encoder = new TextEncoder()
const decoder = new TextDecoder()

function base64urlEncode(buf) {
  const bytes = new Uint8Array(buf)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64urlDecode(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/')
  const pad = s.length % 4 ? '='.repeat(4 - s.length % 4) : ''
  const binary = atob(s + pad)
  const buf = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) buf[i] = binary.charCodeAt(i)
  return buf
}

const P = BigInt('0xFFFFFFFF00000001000000000000000000000000FFFFFFFFFFFFFFFFFFFFFFFF')
const A = P - 3n
const N = BigInt('0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551')
const B = BigInt('0x5AC635D8AA3A93E7B3EBBD55769886BC651D06B0CC53B0F63BCE3C3E27D2604B')
const GX = BigInt('0x6B17D1F2E12C4247F8BCE6E563A440F277037D812DEB33A0F4A13945D898C296')
const GY = BigInt('0x4FE342E2FE1A7F9B8EE7EB4A7C0F9E162BCE33576B315ECECBB6406837BF51F5')

function mod(a, m = P) { return ((a % m) + m) % m }

function modInv(a, m) {
  a = mod(a, m)
  if (a === 0n) throw new Error('modInv: zero has no inverse')
  let b = m, x0 = 0n, x1 = 1n
  while (a > 0n) {
    const q = b / a
    ;[b, a] = [a, b - q * a]
    ;[x0, x1] = [x1, x0 - q * x1]
  }
  return mod(x0, m)
}

function pointAdd(px, py, qx, qy) {
  if (px === 0n && py === 0n) return [qx, qy]
  if (qx === 0n && qy === 0n) return [px, py]
  if (px === qx) {
    if (mod(py + qy) === 0n) return [0n, 0n]
    if (py === qy) return pointDouble(px, py)
  }
  const lam = mod((py - qy) * modInv(px - qx, P))
  const rx = mod(lam * lam - px - qx)
  const ry = mod(lam * (px - rx) - py)
  return [rx, ry]
}

function pointDouble(px, py) {
  if (px === 0n && py === 0n) return [0n, 0n]
  const lam = mod((3n * px * px + A) * modInv(2n * py, P))
  const rx = mod(lam * lam - 2n * px)
  const ry = mod(lam * (px - rx) - py)
  return [rx, ry]
}

function scalarMult(d, px, py) {
  let rx = 0n, ry = 0n
  while (d > 0n) {
    if (d & 1n) [rx, ry] = pointAdd(rx, ry, px, py)
    ;[px, py] = pointDouble(px, py)
    d >>= 1n
  }
  return [rx, ry]
}

function bigIntTo32Bytes(n) {
  const hex = mod(n).toString(16).padStart(64, '0')
  const buf = new Uint8Array(32)
  for (let i = 0; i < 32; i++) buf[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return buf
}

function bytesToBigInt(buf) {
  return BigInt('0x' + Array.from(buf).map(b => b.toString(16).padStart(2, '0')).join(''))
}

export async function generateKeyPair() {
  return crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']
  )
}

export async function importFromMnemonic(mnemonic) {
  const { mnemonicToSeed } = await import('./bip39.js')
  const seed = await mnemonicToSeed(mnemonic)
  const keyMaterial = await crypto.subtle.importKey(
    'raw', seed, { name: 'PBKDF2' }, false, ['deriveBits']
  )
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: encoder.encode('fchat-identity'), iterations: 1000000, hash: 'SHA-256' },
    keyMaterial, 256
  )
  const dBytes = new Uint8Array(bits)
  let d = bytesToBigInt(dBytes)
  d = d % N
  if (d === 0n) d = 1n
  const dBuf = bigIntTo32Bytes(d)
  const [qx, qy] = scalarMult(d, GX, GY)

  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    d: base64urlEncode(dBuf),
    x: base64urlEncode(bigIntTo32Bytes(qx)),
    y: base64urlEncode(bigIntTo32Bytes(qy))
  }

  const privateKey = await crypto.subtle.importKey(
    'jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']
  )
  const publicKey = await crypto.subtle.importKey(
    'jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true },
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']
  )
  return { privateKey, publicKey }
}

export async function importFromJWK(jwk) {
  const clean = { kty: jwk.kty, crv: jwk.crv || 'P-256', d: jwk.d, ext: true }
  if (jwk.x) clean.x = jwk.x
  if (jwk.y) clean.y = jwk.y
  if (!clean.x || !clean.y) throw new Error('JWK private key missing x/y coordinates')
  const algo = { name: 'ECDSA', namedCurve: clean.crv }
  const privateKey = await crypto.subtle.importKey('jwk', clean, algo, true, ['sign'])
  const publicKey = await crypto.subtle.importKey(
    'jwk', { kty: 'EC', crv: clean.crv, x: clean.x, y: clean.y, ext: true },
    algo, true, ['verify']
  )
  return { privateKey, publicKey }
}

export async function exportKeyJWK(key) {
  return crypto.subtle.exportKey('jwk', key)
}

export function getPubKeyHex(jwk) {
  const x = base64urlDecode(jwk.x)
  const y = base64urlDecode(jwk.y)
  return [...x, ...y].reduce((s, b) => s + b.toString(16).padStart(2, '0'), '')
}

export async function sign(privateKey, data) {
  const buf = typeof data === 'string' ? encoder.encode(data) : data
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, privateKey, buf
  )
  return new Uint8Array(sig)
}

export async function verify(publicKey, signature, data) {
  const buf = typeof data === 'string' ? encoder.encode(data) : data
  const sig = typeof signature === 'string' ? base64urlDecode(signature) : signature
  try {
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' }, publicKey, sig, buf
    )
  } catch (e) {
    console.warn('Signature verification error:', e)
    return false
  }
}

export function signatureToBase64(sig) {
  return base64urlEncode(sig)
}

function bigintToMinimalBytes(v) {
  if (v === 0n) return new Uint8Array([0])
  let hex = v.toString(16)
  if (hex.length % 2) hex = '0' + hex
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes[0] & 0x80 ? new Uint8Array([0, ...bytes]) : bytes
}

// rawToDer converts a WebCrypto P1363 signature (raw r||s, 64 bytes) to DER
// SEQUENCE form with low-S normalization, as the Go relay requires.
export function rawToDer(sigBytes) {
  if (sigBytes.length !== 64) throw new Error('P1363 signature must be 64 bytes')
  let r = BigInt('0x' + [...sigBytes.slice(0, 32)].map(b => b.toString(16).padStart(2, '0')).join(''))
  let s = BigInt('0x' + [...sigBytes.slice(32)].map(b => b.toString(16).padStart(2, '0')).join(''))
  if (s > N / 2n) s = N - s
  const rb = bigintToMinimalBytes(r)
  const sb = bigintToMinimalBytes(s)
  const body = new Uint8Array(2 + rb.length + 2 + sb.length)
  body[0] = 0x02; body[1] = rb.length; body.set(rb, 2)
  body[2 + rb.length] = 0x02; body[3 + rb.length] = sb.length; body.set(sb, 4 + rb.length)
  return new Uint8Array([0x30, body.length, ...body])
}

// signatureToDerBase64 converts a base64url raw signature to base64url DER
// (low-S). Used for relay authentication, whose verifier is the Go server.
export function signatureToDerBase64(sigB64) {
  return base64urlEncode(rawToDer(base64urlDecode(sigB64)))
}

export async function encryptAES(key, plaintext) {
  const iv = new Uint8Array(12)
  crypto.getRandomValues(iv)
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, key, encoder.encode(plaintext)
  )
  return { ct: new Uint8Array(ct), iv }
}

export async function decryptAES(key, ct, iv) {
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv }, key, ct
  )
  return decoder.decode(pt)
}

export async function importAESKey(rawKey) {
  return crypto.subtle.importKey('raw', rawKey, 'AES-GCM', true, ['encrypt', 'decrypt'])
}

export async function generateAESKey() {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
}

export function importPublicJWKFromHex(hex) {
  if (hex.length !== 128) throw new Error('Invalid pubkey hex length')
  const x = base64urlEncode(hexToBytes(hex.slice(0, 64)))
  const y = base64urlEncode(hexToBytes(hex.slice(64, 128)))
  return crypto.subtle.importKey(
    'jwk', { kty: 'EC', crv: 'P-256', x, y, ext: true },
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']
  )
}

function hexToBytes(hex) {
  if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2 !== 0) throw new Error('Invalid hex string')
  const buf = new Uint8Array(hex.length / 2)
  for (let i = 0; i < hex.length; i += 2) buf[i / 2] = parseInt(hex.slice(i, i + 2), 16)
  return buf
}

// --- Utility: base64 <-> Uint8Array ---

export function uint8ToBase64(u8) {
  let binary = ''
  for (let i = 0; i < u8.length; i++) binary += String.fromCharCode(u8[i])
  return btoa(binary)
}

export function base64ToUint8(b64) {
  const binary = atob(b64)
  const u8 = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) u8[i] = binary.charCodeAt(i)
  return u8
}

// --- PBKDF2-based AES key derivation for storage encryption ---

export async function deriveKeyFromPassword(password, salt, iterations = 600000) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw', encoder.encode(password), { name: 'PBKDF2' }, false, ['deriveKey']
  )
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

export async function deriveStorageKeyFromMnemonic(mnemonic) {
  const { mnemonicToSeed } = await import('./bip39.js')
  const seed = await mnemonicToSeed(mnemonic)
  return deriveStorageKeyFromSeed(seed)
}

export async function deriveStorageKeyFromSeed(seed) {
  return deriveKeyFromPassword(
    Array.from(seed).map(b => b.toString(16).padStart(2, '0')).join(''),
    encoder.encode('fchat-storage-v2'),
    100000
  )
}
