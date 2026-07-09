import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { formatProposalSummary } from '../src/voting.js'
import { getConfigMergeWhitelist, getDefaultConfig } from '../src/room.js'

describe('formatProposalSummary - toggle_join_requests', () => {
  it('formats enable action', () => {
    const summary = formatProposalSummary('governance', 'toggle_join_requests', { enabled: true })
    assert.equal(summary, 'Enable join requests')
  })

  it('formats disable action', () => {
    const summary = formatProposalSummary('governance', 'toggle_join_requests', { enabled: false })
    assert.equal(summary, 'Disable join requests')
  })
})

describe('formatProposalSummary - other proposal types', () => {
  it('formats change_name', () => {
    const summary = formatProposalSummary('governance', 'change_name', { name: 'Test Room' })
    assert.equal(summary, 'Change room name to "Test Room"')
  })

  it('formats join proposal', () => {
    const summary = formatProposalSummary('membership', 'join', { pubkey: '0x1234567890abcdef', username: 'alice' })
    assert.equal(summary, 'Allow alice (@1234…cdef) to join the room')
  })

  it('formats join proposal without username', () => {
    const summary = formatProposalSummary('membership', 'join', { pubkey: '0x1234567890abcdef' })
    assert.equal(summary, 'Allow @1234…cdef to join the room')
  })

  it('formats permanent kick', () => {
    const summary = formatProposalSummary('membership', 'kick', { pubkey: '0xabc', duration_minutes: 0 })
    assert.equal(summary, 'Kick 0xabc permanently')
  })

  it('formats timed kick', () => {
    const summary = formatProposalSummary('membership', 'kick', { pubkey: '0xabc', duration_minutes: 30 })
    assert.equal(summary, 'Kick 0xabc for 30m')
  })

  it('formats permanent mute', () => {
    const summary = formatProposalSummary('membership', 'mute', { pubkey: '0xabc', duration_minutes: 0 })
    assert.equal(summary, 'Mute 0xabc indefinitely')
  })

  it('formats unmute', () => {
    const summary = formatProposalSummary('membership', 'unmute', { pubkey: '0xabc' })
    assert.equal(summary, 'Unmute 0xabc')
  })

  it('formats ban_proposals permanent', () => {
    const summary = formatProposalSummary('governance', 'ban_proposals', { pubkey: '0xabc', duration_minutes: 0 })
    assert.equal(summary, 'Revoke proposal rights from 0xabc indefinitely')
  })

  it('formats unban_proposals', () => {
    const summary = formatProposalSummary('governance', 'unban_proposals', { pubkey: '0xabc' })
    assert.equal(summary, 'Restore proposal rights to 0xabc')
  })

  it('formats change_threshold', () => {
    const summary = formatProposalSummary('governance', 'change_threshold', { threshold: 0.75 })
    assert.equal(summary, 'Change vote threshold to 0.75')
  })

  it('formats delete_message', () => {
    const summary = formatProposalSummary('moderation', 'delete_message', { author: '0xdef', username: 'bob' })
    assert.equal(summary, "Delete bob's message")
  })

  it('formats delete_message without username', () => {
    const summary = formatProposalSummary('moderation', 'delete_message', { author: '0xdef' })
    assert.equal(summary, "Delete 0xdef's message")
  })

  it('falls back for unknown actions', () => {
    const summary = formatProposalSummary('custom', 'unknown_action', { foo: 'bar' })
    assert.equal(summary, 'custom: unknown_action')
  })
})

describe('room config - join_requestable whitelist', () => {
  it('is included in merge whitelist', () => {
    const whitelist = getConfigMergeWhitelist()
    assert.ok(whitelist.has('join_requestable'), 'join_requestable should be in CONFIG_MERGE_WHITELIST')
  })

  it('defaults to true', () => {
    const defaults = getDefaultConfig()
    assert.equal(defaults.join_requestable, true)
  })
})
