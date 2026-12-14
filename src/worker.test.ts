// Runs src/worker.ts's exported status payload: what the status bar shows without the panel open.
import { assert, test } from 'orca/testing'
import { emptySlices } from './protocol'
import type { Account, Snapshot } from './protocol'
import { statusPayload } from './worker'

const now = Date.now()

function account(id: string, label: string, used: number, active = false): Account {
  return {
    provider: 'codex',
    id,
    email: `${id}@example.com`,
    label,
    runtime: 'host',
    active,
    usage: {
      status: 'ok',
      plan: 'plus',
      allowed: true,
      limitReached: false,
      credits: null,
      fetchedAt: now,
      primary: { usedPercent: used, windowSeconds: 18_000, resetAt: now + 600_000, resetsInSeconds: 600 },
      secondary: { usedPercent: 40, windowSeconds: 604_800, resetAt: now + 86_400_000, resetsInSeconds: 86_400 }
    },
    tokens: null
  }
}

function snapshot(accounts: Account[]): Snapshot {
  return { at: now, refreshSeconds: 5, accounts, tokens: null, slices: emptySlices(), maxed: 0 }
}

test('names every account in the tooltip, not only the active one', () => {
  const status = statusPayload(
    snapshot([account('one', 'One', 30, true), account('two', 'Two', 80), account('three', 'Three', 5)])
  )
  const lines = status.tooltip.split('\n')
  assert.equal(lines.length, 3)
  assert.ok(lines[0].startsWith('● One'))
  assert.ok(lines[1].startsWith('   Two'))
  assert.ok(lines[2].includes('Three: 5h 5%'))
})

test('offers the emptiest alternative once the active account is nearly spent', () => {
  const status = statusPayload(snapshot([account('one', 'One', 95, true), account('two', 'Two', 20)]))
  assert.equal(status.tone, 'danger')
  assert.equal(status.text, '95% · alt 20%')
})

test('stays quiet about alternatives while the active account has room', () => {
  const status = statusPayload(snapshot([account('one', 'One', 40, true), account('two', 'Two', 20)]))
  assert.equal(status.text, '40% One')
})

test('says so when no managed account is active', () => {
  const status = statusPayload(snapshot([]))
  assert.equal(status.text, 'No account')
  assert.equal(status.tone, 'neutral')
})

test('names an account whose sessions are counted under another one', () => {
  const shared = { ...account('shared', 'Shared', 30), tokens: { total: 0, sessions: 0 }, shared: true }
  const status = statusPayload({
    at: now,
    refreshSeconds: 5,
    accounts: [account('owner', 'Owner', 10, true), shared],
    tokens: { total: 5_000, sessions: 1 },
    slices: emptySlices(),
    maxed: 0
  })
  assert.ok(status.tooltip.includes('Shared'))
})
