import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import './helpers.mjs'

import {
  saveMessage, saveMessages, getMessages, getMessageCount, pruneMessages,
  saveConfig, getConfig,
  saveProposal, getActiveProposals,
  addVoteRecord, hasVoted, getVoteRecords,
  saveReadReceipt, getReadReceipts, getOwnReadReceipt,
  saveResolvedProposalId, getResolvedProposalIds
} from '../src/storage.js'

import { LocalStorageMock } from './helpers.mjs'

let roomCounter = 0
function uniqRoom(prefix) { return `${prefix}_${++roomCounter}_${Date.now()}` }

describe('storage - messages', () => {
  beforeEach(() => {
    globalThis.localStorage = new LocalStorageMock()
  })

  it('saves and retrieves a message', async () => {
    const room = uniqRoom('MSG')
    const msg = { id: 'msg1', type: 'chat', author: 'alice', ts: Date.now(), content: { text: 'hi', encrypted: false } }
    await saveMessage(room, msg)
    const msgs = await getMessages(room)
    assert.equal(msgs.length, 1)
    assert.equal(msgs[0].id, 'msg1')
  })

  it('saves and retrieves multiple messages', async () => {
    const room = uniqRoom('MSGS')
    const msgs = [
      { id: 'm1', type: 'chat', author: 'a', ts: 100, content: { text: '1', encrypted: false } },
      { id: 'm2', type: 'chat', author: 'b', ts: 200, content: { text: '2', encrypted: false } }
    ]
    await saveMessages(room, msgs)
    const result = await getMessages(room)
    assert.equal(result.length, 2)
  })

  it('counts messages', async () => {
    const room = uniqRoom('CNT')
    await saveMessage(room, { id: 'c1', type: 'chat', author: 'a', ts: 1, content: {} })
    await saveMessage(room, { id: 'c2', type: 'chat', author: 'a', ts: 2, content: {} })
    const count = await getMessageCount(room)
    assert.equal(count, 2)
  })

  it('prunes messages keeping N newest', async () => {
    const room = uniqRoom('PRN')
    for (let i = 0; i < 10; i++) {
      await saveMessage(room, { id: `p${i}`, type: 'chat', author: 'a', ts: i * 100, content: {} })
    }
    await pruneMessages(room, 5)
    const remaining = await getMessages(room)
    assert.equal(remaining.length, 5)
    assert.equal(remaining[0].id, 'p5')
  })

  it('filters messages by since timestamp', async () => {
    const room = uniqRoom('SIN')
    for (let i = 0; i < 5; i++) {
      await saveMessage(room, { id: `f${i}`, type: 'chat', author: 'a', ts: i * 1000, content: {} })
    }
    const recent = await getMessages(room, 2000)
    assert.ok(recent.every(m => m.ts >= 2000))
  })
})

describe('storage - config', () => {
  it('saves and retrieves config', async () => {
    const room = uniqRoom('CFG')
    const config = { name: 'Test Room', encrypted: true, config_version: 1, creator: 'alice' }
    await saveConfig(room, config)
    const retrieved = await getConfig(room)
    assert.equal(retrieved.name, 'Test Room')
    assert.equal(retrieved.encrypted, true)
    assert.equal(retrieved.config_version, 1)
  })

  it('returns null for unknown room', async () => {
    const result = await getConfig('NOSUCH_' + Date.now())
    assert.equal(result, null)
  })
})

describe('storage - proposals', () => {
  it('saves and retrieves active proposals', async () => {
    const room = uniqRoom('PRP')
    const proposal = {
      id: 'prop1',
      type: 'proposal',
      author: 'alice',
      category: 'membership',
      action: 'join',
      payload: { pubkey: '0xabc' },
      speed: 'standard',
      threshold: 0.51,
      expires: Date.now() + 86400000,
      created: Date.now(),
      votes: [],
      resolved: false,
      sig: ''
    }
    await saveProposal(room, proposal)
    const active = await getActiveProposals(room)
    assert.equal(active.length, 1)
    assert.equal(active[0].id, 'prop1')
  })

  it('excludes expired proposals from active', async () => {
    const room = uniqRoom('EXP')
    const proposal = {
      id: 'prop2',
      type: 'proposal',
      author: 'alice',
      category: 'membership',
      action: 'join',
      payload: {},
      speed: 'standard',
      threshold: 0.51,
      expires: Date.now() - 1000,
      created: Date.now() - 10000,
      votes: [],
      resolved: false,
      sig: ''
    }
    await saveProposal(room, proposal)
    const active = await getActiveProposals(room)
    assert.equal(active.length, 0)
  })
})

describe('storage - vote records', () => {
  beforeEach(() => {
    globalThis.localStorage = new LocalStorageMock()
  })

  it('records and checks votes', async () => {
    const room = uniqRoom('VOT')
    await addVoteRecord(room, 'prop1', 'alice')
    assert.equal(hasVoted(room, 'prop1', 'alice'), true)
    assert.equal(hasVoted(room, 'prop1', 'bob'), false)
  })

  it('deduplicates vote records', async () => {
    const room = uniqRoom('VDUP')
    await addVoteRecord(room, 'prop2', 'alice')
    await addVoteRecord(room, 'prop2', 'alice')
    const records = getVoteRecords(room)
    const count = records.filter(r => r === 'prop2:alice').length
    assert.equal(count, 1)
  })
})

describe('storage - read receipts', () => {
  it('saves and retrieves read receipts', async () => {
    const room = uniqRoom('RR')
    const receipt = { reader: 'alice', lastReadId: 'msg5', ts: Date.now(), type: 'read_receipt' }
    await saveReadReceipt(room, receipt)
    const receipts = await getReadReceipts(room)
    assert.equal(receipts.length, 1)
    assert.equal(receipts[0].reader, 'alice')
    assert.equal(receipts[0].lastReadId, 'msg5')
  })

  it('gets own read receipt', async () => {
    const room = uniqRoom('RRO')
    const receipt = { reader: 'bob', lastReadId: 'msg3', ts: Date.now(), type: 'read_receipt' }
    await saveReadReceipt(room, receipt)
    const own = await getOwnReadReceipt(room, 'bob')
    assert.equal(own.lastReadId, 'msg3')
    const notFound = await getOwnReadReceipt(room, 'carol')
    assert.equal(notFound, null)
  })
})

describe('storage - resolved proposals', () => {
  it('saves and retrieves resolved proposal IDs', async () => {
    const room = uniqRoom('RES')
    await saveResolvedProposalId(room, 'resolved1')
    await saveResolvedProposalId(room, 'resolved2')
    const ids = await getResolvedProposalIds(room)
    assert.ok(ids.has('resolved1'))
    assert.ok(ids.has('resolved2'))
    assert.ok(!ids.has('resolved3'))
  })
})
