import { describe, it, before, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import 'fake-indexeddb'
import { webcrypto } from 'node:crypto'

if (!globalThis.crypto?.subtle) globalThis.crypto = webcrypto

import { sha256, normalizeRoomCode, formatRoomCode, pubKeyShort, generateRoomCode } from '../src/utils.js'
import { tallyVotes } from '../src/voting.js'

async function deleteFChatDatabases() {
  const dbs = await globalThis.indexedDB.databases?.() || []
  for (const db of dbs) {
    if (db.name?.startsWith('fchat_')) {
      await new Promise(resolve => {
        const req = globalThis.indexedDB.deleteDatabase(db.name)
        req.onsuccess = req.onerror = () => resolve()
      })
    }
  }
}

describe('utils - sha256', () => {
  it('produces consistent hex output', async () => {
    const hash = await sha256('hello')
    assert.equal(hash, '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
  })

  it('produces different hashes for different inputs', async () => {
    const h1 = await sha256('a')
    const h2 = await sha256('b')
    assert.notEqual(h1, h2)
  })

  it('accepts Uint8Array input', async () => {
    const data = new TextEncoder().encode('hello')
    const hash = await sha256(data)
    assert.equal(hash, '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
  })
})

describe('utils - room code', () => {
  it('normalizes room codes', () => {
    assert.equal(normalizeRoomCode('abc-def-ghi'), 'ABCDEFGHI')
    assert.equal(normalizeRoomCode('  aBc123  '), 'ABC123')
  })

  it('truncates to 10 chars', () => {
    assert.equal(normalizeRoomCode('ABCDEFGHIJKLMNOP'), 'ABCDEFGHIJ')
  })

  it('formats room codes with dashes', () => {
    assert.equal(formatRoomCode('ABCDEFGH'), 'ABCD-EFGH')
    assert.equal(formatRoomCode('ABCDEFGHIJ'), 'ABCD-EFGH-IJ')
    assert.equal(formatRoomCode('ABCD'), 'ABCD')
  })
})

describe('utils - pubKeyShort', () => {
  it('formats pubkey for display', () => {
    assert.equal(pubKeyShort('0x1234567890abcdef1234567890abcdef'), '@1234…cdef')
  })

  it('returns short strings as-is', () => {
    assert.equal(pubKeyShort('short'), 'short')
    assert.equal(pubKeyShort(''), '')
    assert.equal(pubKeyShort(null), '')
  })
})

describe('utils - generateRoomCode', () => {
  it('generates a 10-char alphanumeric code', () => {
    const code = generateRoomCode()
    assert.equal(code.length, 10)
    assert.ok(/^[A-Z0-9]+$/.test(code))
  })

  it('generates unique codes', () => {
    const codes = new Set(Array.from({ length: 20 }, () => generateRoomCode()))
    assert.ok(codes.size > 1)
  })
})

describe('voting - tallyVotes', () => {
  it('returns quorum when not enough votes', () => {
    const proposal = { votes: [{ approve: true, voter: 'a' }], threshold: 0.51 }
    const result = tallyVotes(proposal, 5)
    assert.equal(result.passed, false)
    assert.equal(result.failed, false)
    assert.equal(result.reason, 'quorum')
    assert.equal(result.yesVotes, 1)
    assert.equal(result.totalVotes, 1)
  })

  it('passes when threshold met', () => {
    const proposal = {
      votes: [
        { approve: true, voter: 'a' },
        { approve: true, voter: 'b' },
        { approve: true, voter: 'c' }
      ],
      threshold: 0.51
    }
    const result = tallyVotes(proposal, 4)
    assert.equal(result.passed, true)
    assert.equal(result.yesVotes, 3)
  })

  it('fails when not enough yes votes', () => {
    const proposal = {
      votes: [
        { approve: true, voter: 'a' },
        { approve: false, voter: 'b' },
        { approve: false, voter: 'c' }
      ],
      threshold: 0.51
    }
    const result = tallyVotes(proposal, 4)
    assert.equal(result.passed, false)
    assert.equal(result.yesVotes, 1)
    assert.equal(result.noVotes, 2)
  })

  it('returns defeated when max possible yes cannot reach threshold', () => {
    const proposal = {
      votes: [
        { approve: false, voter: 'a' },
        { approve: false, voter: 'b' }
      ],
      threshold: 0.51
    }
    const result = tallyVotes(proposal, 3)
    assert.equal(result.failed, true)
    assert.equal(result.reason, 'defeated')
  })

  it('quorum is 2 for rooms with >1 member', () => {
    const proposal = { votes: [{ approve: true, voter: 'a' }], threshold: 0.51 }
    const result = tallyVotes(proposal, 10)
    assert.equal(result.reason, 'quorum')
  })

  it('single member room passes with 1 yes vote', () => {
    const proposal = { votes: [{ approve: true, voter: 'a' }], threshold: 0.51 }
    const result = tallyVotes(proposal, 1)
    assert.equal(result.passed, true)
  })

  it('respects custom threshold', () => {
    const proposal = {
      votes: [
        { approve: true, voter: 'a' },
        { approve: true, voter: 'b' },
        { approve: false, voter: 'c' },
        { approve: false, voter: 'd' }
      ],
      threshold: 0.75
    }
    const result = tallyVotes(proposal, 5)
    assert.equal(result.passed, false)
    assert.equal(result.threshold, 0.75)
  })
})
