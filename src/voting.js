import { sha256, pubKeyShort, escapeHtml } from './utils.js'
import { getIdentity, sign as identitySign } from './identity.js'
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

  const sig = await identitySign(JSON.stringify({ id, author: identity.pubkey, action, category, payload, threshold: proposal.threshold, expires: proposal.expires, speed, created: proposal.created }))
  proposal.sig = sig

  await saveProposal(roomCode, proposal)
  return proposal
}

export function tallyVotes(proposal, memberCount) {
  if (memberCount <= 0) memberCount = 1
  const votes = proposal.votes || []
  const yesVotes = votes.filter(v => v.approve).length
  const noVotes = votes.length - yesVotes
  const totalVotes = votes.length
  const quorum = memberCount <= 1 ? 1 : Math.max(2, Math.ceil(memberCount * 0.25))
  const threshold = Math.max(0.5, proposal.threshold || 0.51)

  if (totalVotes < quorum) return { passed: false, failed: false, reason: 'quorum', yesVotes, noVotes, totalVotes, memberCount }

  const maxPossibleYes = yesVotes + (memberCount - totalVotes)
  if (maxPossibleYes / memberCount < threshold) {
    return { passed: false, failed: true, reason: 'defeated', yesVotes, noVotes, totalVotes, memberCount, threshold }
  }

  return {
    passed: yesVotes / memberCount >= threshold,
    failed: false,
    yesVotes,
    noVotes,
    totalVotes,
    memberCount,
    threshold
  }
}

function formatProposalSummary(category, action, payload) {
  const shortKey = payload.pubkey ? payload.pubkey.slice(2, 6) : ''
  const memberName = payload.pubkey
    ? (payload.username ? `${payload.username} (@${shortKey})` : `@${shortKey}…`)
    : 'member'
  switch (action) {
    case 'change_name': return `Change room name to "${payload.name || '?'}"`
    case 'join': return `Allow ${memberName} to join the room`
    case 'kick': return payload.duration_minutes === 0
      ? `Kick ${memberName} permanently`
      : `Kick ${memberName} for ${payload.duration_minutes}m`
    case 'mute': return payload.duration_minutes === 0
      ? `Mute ${memberName} indefinitely`
      : `Mute ${memberName} for ${payload.duration_minutes}m`
    case 'unmute': return `Unmute ${memberName}`
    case 'ban_proposals': return payload.duration_minutes === 0
      ? `Revoke proposal rights from ${memberName} indefinitely`
      : `Revoke proposal rights from ${memberName} for ${payload.duration_minutes}m`
    case 'unban_proposals': return `Restore proposal rights to ${memberName}`
    case 'toggle_encryption': return `${payload.enable ? 'Enable' : 'Disable'} E2EE`
    case 'delete_message': {
      const delName = payload.username || `@${(payload.author||'').slice(2,6)}…`
      const preview = payload.preview && payload.preview !== '[redacted]' ? `: "${payload.preview}"` : ''
      return `Delete ${delName}'s message${preview}`
    }
    case 'change_threshold': return `Change vote threshold to ${payload.threshold}`
    default: return `${category}: ${action}`
  }
}

export { getActiveProposals, formatProposalSummary }
