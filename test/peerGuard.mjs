import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'

if (!globalThis.crypto?.subtle) globalThis.crypto = webcrypto

import {
  solvePow, checkPow,
  POW_BITS,
  checkPeerEventRate, checkChatRateLimit, checkProposalCooldown,
  checkVoteRateLimit, validateTimestamp,
  cleanupPeer, reset
} from '../src/peerGuard.js'

// Use a low bit count for solve tests to keep them fast (~16 hashes average).
const FAST_BITS = 4

describe('pow - solvePow', () => {
  it('solves proof-of-work and returns a nonce', async () => {
    const result = await solvePow('test-input', FAST_BITS)
    assert.ok(typeof result.nonce === 'number')
    assert.ok(result.nonce >= 0)
  })

  it('nonce is accepted by checkPow', async () => {
    const { nonce } = await solvePow('hello', FAST_BITS)
    const valid = await checkPow('hello', nonce, FAST_BITS)
    assert.equal(valid, true)
  })

  it('solutions verify against their own inputs', async () => {
    const a = await solvePow('input-a', FAST_BITS)
    const b = await solvePow('input-b', FAST_BITS)
    assert.equal(await checkPow('input-a', a.nonce, FAST_BITS), true)
    assert.equal(await checkPow('input-b', b.nonce, FAST_BITS), true)
    // Solving is deterministic: first valid nonce wins, twice.
    const again = await solvePow('input-a', FAST_BITS)
    assert.equal(again.nonce, a.nonce)
  })
})

describe('pow - checkPow', () => {
  it('rejects wrong nonce', async () => {
    // Solve for one input, then verify with the wrong input
    const { nonce } = await solvePow('correct-input', FAST_BITS)
    const valid = await checkPow('wrong-input', nonce, FAST_BITS)
    assert.equal(valid, false)
  })

  it('rejects bad nonce value', async () => {
    const valid = await checkPow('anything', -1, FAST_BITS)
    assert.equal(valid, false)
  })

  it('rejects a nonce that does not meet the target', async () => {
    // Deterministically find a failing nonce instead of assuming 0 fails
    // (at 4 bits any fixed guess has a ~1/16 chance of passing).
    let bad = -1
    for (let n = 0; n < 64; n++) {
      if (!(await checkPow('anything', n, FAST_BITS))) { bad = n; break }
    }
    assert.notEqual(bad, -1)
    assert.equal(await checkPow('anything', bad, FAST_BITS), false)
  })

  it('verifies at real POW_BITS with a solved nonce', async () => {
    const { nonce } = await solvePow('real-bits-test', POW_BITS)
    const valid = await checkPow('real-bits-test', nonce, POW_BITS)
    assert.equal(valid, true)
  })
})

describe('pow - edge cases', () => {
  it('handles empty string input', async () => {
    const { nonce } = await solvePow('', FAST_BITS)
    const valid = await checkPow('', nonce, FAST_BITS)
    assert.equal(valid, true)
  })

  it('handles special characters in input', async () => {
    const { nonce } = await solvePow('hello\nworld🔥/test?foo=bar&baz=1', FAST_BITS)
    const valid = await checkPow('hello\nworld🔥/test?foo=bar&baz=1', nonce, FAST_BITS)
    assert.equal(valid, true)
  })

  it('solves with no bits argument (uses default POW_BITS)', async () => {
    // With POW_BITS=16 this will take a moment but should complete
    const result = await solvePow('default-bits')
    assert.ok(typeof result.nonce === 'number')
    const valid = await checkPow('default-bits', result.nonce)
    assert.equal(valid, true)
  })
})

describe('rate limiting - checkPeerEventRate', () => {
  beforeEach(() => reset())

  it('allows events under the limit', () => {
    for (let i = 0; i < 30; i++) {
      assert.equal(checkPeerEventRate('peer-a'), true)
    }
  })

  it('rejects events over the limit', () => {
    for (let i = 0; i < 30; i++) {
      checkPeerEventRate('peer-b')
    }
    assert.equal(checkPeerEventRate('peer-b'), false)
  })

  it('tracks peers independently', () => {
    for (let i = 0; i < 30; i++) {
      checkPeerEventRate('busy-peer')
    }
    assert.equal(checkPeerEventRate('idle-peer'), true)
  })

  it('allows relay peer unconditionally', () => {
    assert.equal(checkPeerEventRate('relay'), true)
    assert.equal(checkPeerEventRate('relay'), true)
  })
})

describe('rate limiting - checkChatRateLimit', () => {
  beforeEach(() => reset())

  it('respects custom config limits', () => {
    const config = { message_rate_limit: { count: 3, window_ms: 60000 } }
    assert.equal(checkChatRateLimit('pubkey-a', config), true)
    assert.equal(checkChatRateLimit('pubkey-a', config), true)
    assert.equal(checkChatRateLimit('pubkey-a', config), true)
    assert.equal(checkChatRateLimit('pubkey-a', config), false)
  })

  it('uses default config when none provided', () => {
    // Default limit is 10 per 10s (peerGuard.js fallback): the 11th is denied.
    for (let i = 0; i < 10; i++) assert.equal(checkChatRateLimit('pubkey-b'), true)
    assert.equal(checkChatRateLimit('pubkey-b'), false)
  })

  it('tracks different pubkeys independently', () => {
    const config = { message_rate_limit: { count: 2, window_ms: 60000 } }
    assert.equal(checkChatRateLimit('pubkey-c', config), true)
    assert.equal(checkChatRateLimit('pubkey-d', config), true)
    assert.equal(checkChatRateLimit('pubkey-c', config), true)
    assert.equal(checkChatRateLimit('pubkey-d', config), true)
    assert.equal(checkChatRateLimit('pubkey-c', config), false)
    assert.equal(checkChatRateLimit('pubkey-d', config), false)
  })
})

describe('rate limiting - checkProposalCooldown', () => {
  beforeEach(() => reset())

  it('allows proposals when cooldown is zero', () => {
    const config = { proposal_cooldown: 0 }
    assert.equal(checkProposalCooldown('pubkey-e', config), true)
    assert.equal(checkProposalCooldown('pubkey-e', config), true)
  })

  it('blocks proposals within cooldown period', () => {
    const config = { proposal_cooldown: 5000 }
    assert.equal(checkProposalCooldown('pubkey-f', config), true)
    assert.equal(checkProposalCooldown('pubkey-f', config), false)
  })

  it('allows after cooldown expires', async () => {
    const config = { proposal_cooldown: 10 }
    assert.equal(checkProposalCooldown('pubkey-g', config), true)
    assert.equal(checkProposalCooldown('pubkey-g', config), false)
    await new Promise(r => setTimeout(r, 20))
    assert.equal(checkProposalCooldown('pubkey-g', config), true)
  })

  it('allows different pubkeys independently', () => {
    const config = { proposal_cooldown: 5000 }
    assert.equal(checkProposalCooldown('pubkey-h', config), true)
    assert.equal(checkProposalCooldown('pubkey-i', config), true)
    assert.equal(checkProposalCooldown('pubkey-j', config), true)
  })
})

describe('rate limiting - checkVoteRateLimit', () => {
  beforeEach(() => reset())

  it('allows votes under the limit', () => {
    for (let i = 0; i < 15; i++) {
      assert.equal(checkVoteRateLimit('voter-a'), true)
    }
  })

  it('rejects votes over the limit', () => {
    for (let i = 0; i < 15; i++) {
      checkVoteRateLimit('voter-b')
    }
    assert.equal(checkVoteRateLimit('voter-b'), false)
  })

  it('tracks voters independently', () => {
    for (let i = 0; i < 15; i++) {
      checkVoteRateLimit('voter-c')
    }
    assert.equal(checkVoteRateLimit('voter-d'), true)
  })
})

describe('validateTimestamp', () => {
  it('accepts current timestamp', () => {
    assert.equal(validateTimestamp(Date.now()), true)
  })

  it('accepts recent timestamp within tolerance', () => {
    assert.equal(validateTimestamp(Date.now() - 60000), true)
    assert.equal(validateTimestamp(Date.now() + 60000), true)
  })

  it('rejects old timestamps', () => {
    assert.equal(validateTimestamp(Date.now() - 300000), false)
  })

  it('rejects future timestamps beyond tolerance', () => {
    assert.equal(validateTimestamp(Date.now() + 300000), false)
  })

  it('rejects non-number values', () => {
    assert.equal(validateTimestamp(null), false)
    assert.equal(validateTimestamp(undefined), false)
    assert.equal(validateTimestamp('string'), false)
    assert.equal(validateTimestamp({}), false)
    assert.equal(validateTimestamp(NaN), false)
  })
})

describe('cleanupPeer', () => {
  beforeEach(() => reset())

  it('cleans up peer without pubkey', () => {
    checkPeerEventRate('peer-z')
    assert.doesNotThrow(() => cleanupPeer('peer-z'))
  })

  it('cleans up peer with pubkey', () => {
    checkPeerEventRate('peer-y')
    const config = { message_rate_limit: { count: 1, window_ms: 60000 } }
    assert.equal(checkChatRateLimit('pubkey-z', config), true)
    assert.equal(checkChatRateLimit('pubkey-z', config), false) // at limit
    assert.equal(checkProposalCooldown('pubkey-z', { proposal_cooldown: 5000 }), true)
    assert.equal(checkProposalCooldown('pubkey-z', { proposal_cooldown: 5000 }), false)
    cleanupPeer('peer-y', 'pubkey-z')
    // Behavioral: both limits are forgotten after cleanup.
    assert.equal(checkChatRateLimit('pubkey-z', config), true)
    assert.equal(checkProposalCooldown('pubkey-z', { proposal_cooldown: 5000 }), true)
  })

  it('handles non-existent peer gracefully', () => {
    assert.doesNotThrow(() => cleanupPeer('nonexistent'))
    assert.doesNotThrow(() => cleanupPeer('nonexistent', 'nopubkey'))
  })
})

describe('reset', () => {
  it('clears all state', () => {
    checkPeerEventRate('some-peer')
    const config = { message_rate_limit: { count: 2, window_ms: 60000 } }
    checkChatRateLimit('pk', config)
    checkVoteRateLimit('voter')
    reset()
    // After reset, limits should be fresh
    assert.equal(checkPeerEventRate('some-peer'), true)
    assert.equal(checkChatRateLimit('pk', { message_rate_limit: { count: 2, window_ms: 60000 } }), true)
    assert.equal(checkVoteRateLimit('voter'), true)
  })
})
