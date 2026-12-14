// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh
// host. Seed the worker's answer so check shows more than the first state.
import { defineCheck } from 'orca/testing'
import { emptySlices } from './protocol'
import type { Account, Snapshot, Usage } from './protocol'

const now = Date.now()

function ok(plan: string, primary: number, secondary: number, spent = false): Extract<Usage, { status: 'ok' }> {
  return {
    status: 'ok',
    plan,
    allowed: !spent,
    limitReached: spent,
    credits: null,
    fetchedAt: now,
    primary: { usedPercent: primary, windowSeconds: 18_000, resetAt: now + 3_600_000, resetsInSeconds: 3600 },
    secondary: { usedPercent: secondary, windowSeconds: 604_800, resetAt: now + 86_400_000, resetsInSeconds: 86_400 }
  }
}

const accounts: Account[] = [
  {
    provider: 'codex',
    id: 'active-account',
    email: 'active@example.com',
    label: 'Personal (Plus)',
    runtime: 'host',
    active: true,
    usage: ok('plus', 100, 47, true),
    tokens: { total: 373_089_324, sessions: 15 }
  },
  {
    provider: 'codex',
    id: 'other-account',
    email: 'other@example.com',
    label: 'Personal (Go)',
    runtime: 'host',
    active: false,
    usage: ok('go', 12, 71),
    tokens: { total: 827_479_592, sessions: 51 }
  },
  {
    provider: 'claude',
    id: 'claude-account',
    email: 'work@example.com',
    label: 'Team',
    runtime: 'host',
    active: false,
    usage: { status: 'expired', error: 'login token expired; run Codex once', fetchedAt: now },
    tokens: null
  }
]

const snapshot: Snapshot = {
  at: now,
  refreshSeconds: 5,
  accounts,
  tokens: { total: 1_500_548_273, sessions: 108 },
  slices: emptySlices(),
  maxed: 1
}

export default defineCheck({
  empty: {},
  // The accounts view: the tab it opens on, so a check covers the rows and the switch buttons.
  accountsTab: { storage: { 'panel-view': 'accounts' }, requests: { 'accounts.read': (): Snapshot => snapshot } },
  accounts: { requests: { 'accounts.read': (): Snapshot => snapshot } },
  longRange: { storage: { 'panel-range': '90d' }, requests: { 'accounts.read': (): Snapshot => snapshot } },
  healthy: {
    requests: {
      'accounts.read': (): Snapshot => ({
        ...snapshot,
        accounts: accounts.map((account) => ({
          ...account,
          active: account.id === 'other-account',
          usage: account.provider === 'claude' ? account.usage : ok('go', 12, 71)
        })),
        slices: emptySlices(),
        maxed: 0
      })
    }
  },
  failed: {
    requests: {
      'accounts.read': (): Snapshot => ({
        at: now,
        refreshSeconds: 5,
        accounts: [],
        tokens: null,
        slices: emptySlices(),
        maxed: 0,
        error: 'Orca settings not found under /home/you/.config/orca'
      })
    }
  }
})
