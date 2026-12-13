import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import './helpers.mjs'
import { generateMnemonic, validateMnemonic, getWordlist, wordsFromInput } from '../src/bip39.js'
import {
  generateKeyPair, exportKeyJWK, getPubKeyHex, sign, verify,
  signatureToBase64, signatureToDerBase64, importFromMnemonic,
} from '../src/crypto.js'
import { escapeAttr, isValidPubkeyHex } from '../src/utils.js'
import { tallyVotes } from '../src/voting.js'

const N = BigInt('0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551')

function b64urlDecode(s) {
  const b = s.replace(/-/g, '+').replace(/_/g, '/')
  return new Uint8Array(Buffer.from(b, 'base64'))
}

describe('bip39', () => {
  it('wordlist has 2048 words', () => {
    assert.equal(getWordlist().length, 2048)
  })

  it('accepts the canonical zero-entropy test vector', async () => {
    const words = [...Array(11).fill('abandon'), 'about']
    assert.equal(await validateMnemonic(words), true)
  })

  it('generated mnemonics validate and are 12 words', async () => {
    for (let i = 0; i < 3; i++) {
      const words = await generateMnemonic()
      assert.equal(words.length, 12)
      assert.equal(await validateMnemonic(words), true)
    }
  })

  it('rejects tampered mnemonics', async () => {
    const words = [...Array(11).fill('abandon'), 'about']
    // Find a single-word substitution that breaks the checksum (144 of 144
    // candidates failing is expected ~255/256 of the time per candidate;
    // loop makes this deterministic).
    let rejected = false
    for (const cand of getWordlist().slice(0, 64)) {
      if (cand === words[0]) continue
      if (!(await validateMnemonic([cand, ...words.slice(1)]))) { rejected = true; break }
    }
    assert.equal(rejected, true)
    assert.equal(await validateMnemonic(words.slice(0, 11)), false)
    assert.equal(await validateMnemonic([...words.slice(0, 11), 'notaword']), false)
    assert.equal(await validateMnemonic('abandon about'), false)
  })

  it('wordsFromInput normalizes separators and case', () => {
    assert.deepEqual(wordsFromInput('Abandon,  ABILITY\nable'), ['abandon', 'ability', 'able'])
    assert.deepEqual(wordsFromInput(''), [])
  })
})

describe('crypto sign/verify', () => {
  it('round-trips signatures and rejects tampering', async () => {
    const kp = await generateKeyPair()
    const sig = await sign(kp.privateKey, 'hello room')
    assert.equal(sig.length, 64) // P1363 r||s
    assert.equal(await verify(kp.publicKey, sig, 'hello room'), true)
    assert.equal(await verify(kp.publicKey, signatureToBase64(sig), 'hello room'), true)
    assert.equal(await verify(kp.publicKey, sig, 'hello room!'), false)
    const other = await generateKeyPair()
    assert.equal(await verify(other.publicKey, sig, 'hello room'), false)
  })

  it('DER conversion is well-formed, low-S, and verifies', async () => {
    const kp = await generateKeyPair()
    const raw = await sign(kp.privateKey, 'fchat-relay-auth-v1\nnonce-123')
    const derB64 = signatureToDerBase64(signatureToBase64(raw))
    const der = b64urlDecode(derB64)
    assert.equal(der[0], 0x30)
    assert.equal(der[1], der.length - 2)
    assert.equal(der[2], 0x02)
    const rLen = der[3]
    const sOff = 4 + rLen
    assert.equal(der[sOff], 0x02)
    const sLen = der[sOff + 1]
    assert.equal(sOff + 2 + sLen, der.length)
    // Parse back to raw P1363 and verify with WebCrypto.
    const to32 = (bytes) => {
      const out = new Uint8Array(32)
      const b = bytes[0] === 0 ? bytes.slice(1) : bytes
      out.set(b, 32 - b.length)
      return out
    }
    const sBytes = der.slice(sOff + 2)
    const sBig = BigInt('0x' + [...to32(sBytes)].map(b => b.toString(16).padStart(2, '0')).join(''))
    assert.ok(sBig <= N / 2n, 's must be in the low half (Go relay rejects high-S)')
    const rawBack = new Uint8Array([...to32(der.slice(4, 4 + rLen)), ...to32(sBytes)])
    assert.equal(await verify(kp.publicKey, rawBack, 'fchat-relay-auth-v1\nnonce-123'), true)
  })

  it('mnemonic import is deterministic', async () => {
    const mnemonic = [...Array(11).fill('abandon'), 'about']
    const a = await importFromMnemonic(mnemonic)
    const b = await importFromMnemonic(mnemonic)
    const pubA = getPubKeyHex(await exportKeyJWK(a.publicKey))
    const pubB = getPubKeyHex(await exportKeyJWK(b.publicKey))
    assert.equal(pubA, pubB)
    assert.match(pubA, /^[0-9a-f]{128}$/)
    const sig = await sign(a.privateKey, 'deterministic')
    assert.equal(await verify(b.publicKey, signatureToBase64(sig), 'deterministic'), true)
  })
})

describe('utils hardening helpers', () => {
  it('escapeAttr escapes quotes and angle brackets', () => {
    assert.equal(escapeAttr('a"b\'c<d>&'), 'a&quot;b&#39;c&lt;d&gt;&amp;')
    assert.equal(escapeAttr(null), '')
    assert.equal(escapeAttr(undefined), '')
  })

  it('isValidPubkeyHex accepts only 128-char hex', () => {
    assert.equal(isValidPubkeyHex('a'.repeat(128)), true)
    assert.equal(isValidPubkeyHex('A'.repeat(128)), true)
    assert.equal(isValidPubkeyHex('a'.repeat(127)), false)
    assert.equal(isValidPubkeyHex('g'.repeat(128)), false)
    assert.equal(isValidPubkeyHex('"><script>'), false)
    assert.equal(isValidPubkeyHex(null), false)
  })
})

describe('voting - duplicate votes count once', () => {
  it('tallyVotes dedupes by voter', () => {
    const vote = { voter: 'alice', approve: true, ts: 1 }
    const proposal = { votes: [vote, vote, vote], threshold: 0.5 }
    const r = tallyVotes(proposal, 3)
    assert.equal(r.yesVotes, 1)
    assert.equal(r.totalVotes, 1)
    assert.equal(r.passed, false) // quorum/threshold not met by one voter
  })

  it('latest vote wins when a voter changes their vote', () => {
    const proposal = {
      votes: [
        { voter: 'alice', approve: true, ts: 1 },
        { voter: 'bob', approve: true, ts: 1 },
        { voter: 'alice', approve: false, ts: 2 },
      ],
      threshold: 0.5,
    }
    const r = tallyVotes(proposal, 2)
    assert.equal(r.yesVotes, 1)
    assert.equal(r.noVotes, 1)
    assert.equal(r.totalVotes, 2)
  })
})
