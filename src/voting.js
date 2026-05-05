import { sha256 } from './utils.js'
import { getIdentity } from './identity.js'
import { saveProposal, getActiveProposals, getConfig } from './storage.js'

export async function createProposal(roomCode, category, action, payload, speed = 'standard') {
  const identity = getIdentity()
  if (!identity) throw new Error('No identity')

  const config = await getConfig(roomCode) || {}
  const expiry = speed === 'quick'
    ? (config.quick_expiry_ms || 3600000)
    : (config.standard_expiry_ms || 86400000)

  const id = await sha256('proposal' + identity.pubkey + Date.now() + action)
  const proposal = {
    id,
    type: 'proposal',
    author: identity.pubkey,
    username: identity.username,
    category,
    action,
    payload,
    speed,
    threshold: config.vote_threshold || 0.51,
    expires: Date.now() + expiry,
    created: Date.now(),
    votes: [],
    resolved: false,
    summary: formatProposalSummary(category, action, payload)
  }

  await saveProposal(roomCode, proposal)
  return proposal
}

export function tallyVotes(proposal, memberCount) {
  if (memberCount <= 0) memberCount = 1
  const votes = proposal.votes || []
  const yesVotes = votes.filter(v => v.approve).length
  const totalVotes = votes.length
  const quorum = memberCount <= 1 ? 1 : Math.max(2, Math.ceil(memberCount * 0.25))
  const threshold = proposal.threshold || 0.51

  if (totalVotes < quorum) return { passed: false, reason: 'quorum', yesVotes, noVotes: totalVotes - yesVotes, totalVotes, memberCount }

  return {
    passed: yesVotes / memberCount >= threshold,
    yesVotes,
    noVotes: totalVotes - yesVotes,
    totalVotes,
    memberCount,
    threshold
  }
}

function formatProposalSummary(category, action, payload) {
  switch (action) {
    case 'change_name': return `Change room name to "${payload.name || '?'}"`
    case 'kick': return `Kick ${payload.username || payload.pubkey?.slice(0, 8) + '…' || 'member'}`
    case 'ban': return `Ban ${payload.username || payload.pubkey?.slice(0, 8) + '…' || 'member'}`
    case 'mute': return `Mute ${payload.username || payload.pubkey?.slice(0, 8) + '…' || 'member'}`
    case 'toggle_encryption': return `${payload.enable ? 'Enable' : 'Disable'} E2EE`
    case 'go_private': return 'Make room invite-only'
    case 'go_public': return 'Make room publicly joinable'
    case 'delete_message': return 'Delete a message'
    case 'change_threshold': return `Change vote threshold to ${payload.threshold}`
    default: return `${category}: ${action}`
  }
}

export { getActiveProposals }
