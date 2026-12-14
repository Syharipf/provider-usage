// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, mockHost, mount, test } from 'orca/testing'
import { emptySlices } from './protocol'
import type { Account, Snapshot, Usage } from './protocol'
import * as panel from './panel'
import { chartDays } from './panel'

const now = Date.now()

function ok(plan: string, primary: number, secondary: number): Extract<Usage, { status: 'ok' }> {
  return {
    status: 'ok',
    plan,
    allowed: true,
    limitReached: false,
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
    usage: ok('plus', 45, 26),
    tokens: { total: 2_400_000, sessions: 4 }
  },
  {
    provider: 'codex',
    id: 'other-account',
    email: 'other@example.com',
    label: 'Personal (Go)',
    runtime: 'host',
    active: false,
    usage: { status: 'expired', error: 'login token expired; run Codex once', fetchedAt: now },
    tokens: null
  },
  {
    provider: 'opencode',
    id: 'third-account',
    email: 'third@example.com',
    label: 'Work',
    runtime: 'host',
    active: false,
    usage: { status: 'unsupported', error: 'usage is not exposed for opencode', fetchedAt: now },
    tokens: null
  }
]

const state: Snapshot = {
  at: now,
  refreshSeconds: 5,
  accounts,
  tokens: { total: 2_400_000, sessions: 4 },
  slices: emptySlices(),
  maxed: 0
}

const agentsList = (running: number) => ({
  agents: Array.from({ length: running }, (_, index) => ({
    terminalId: `t${index}`,
    title: null,
    agent: 'codex',
    state: 'working' as const,
    stateStartedAt: now
  }))
})

test('lists every provider with its usage and switches the inactive one', async () => {
  const selected: string[] = []
  const notified: unknown[] = []
  const host = mockHost({
    requests: {
      'accounts.read': (): Snapshot => state,
      'accounts.select': ({ accountId }: { accountId: string }) => {
        selected.push(accountId)
        return { ok: true }
      }
    },
    results: {
      'agents.list': agentsList(2),
      'notifications.show': (params: unknown) => {
        notified.push(params)
        return { delivered: true }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.select({ label: 'Which view' }, 'accounts')
  assert.ok(view.find({ text: 'Personal (Plus)' }))
  assert.ok(view.find({ text: '45 %' }))
  assert.ok(view.find({ text: 'Personal (Go)' }))
  assert.ok(view.find({ text: 'Work' }))
  assert.ok(view.find({ text: 'login token expired; run Codex once' }))
  assert.ok(view.find({ text: '2.4M tokens · 4 sessions' }))
  assert.ok(view.find({ text: 'In use' }))

  // Sessions are running, so the switch asks first, the way Orca's own switcher does.
  await view.press({ text: 'Switch' })
  assert.deepEqual(selected, [])
  assert.ok(view.find({ text: /2 sessions are still on the current account/ }))
  await view.press({ text: 'Switch to Personal (Go)' })
  assert.deepEqual(selected, ['other-account'])
  // The one thing Orca does not say: the two sessions already running stay on the old account.
  assert.ok(view.find({ text: /Switched to Personal \(Go\)/ }))
  assert.ok(view.find({ text: /2 sessions are still on the old account/ }))
  assert.ok(view.find({ text: /Restart 2 Sessions/ }))
  assert.equal(notified.length, 1)
  await view.press({ text: 'Got it' })
  assert.ok(!view.find({ text: /Switched to Personal \(Go\)/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('offers the account with the most room when the one in use is spent', async () => {
  const spent: Snapshot = {
    ...state,
    maxed: 1,
    accounts: [
      { ...accounts[0], usage: ok('plus', 100, 47) },
      { ...accounts[1], usage: ok('go', 12, 20) }
    ]
  }
  const selected: string[] = []
  const host = mockHost({
    requests: {
      'accounts.read': (): Snapshot => spent,
      'accounts.select': ({ accountId }: { accountId: string }) => {
        selected.push(accountId)
        return { ok: true }
      }
    },
    results: { 'agents.list': agentsList(0), 'notifications.show': { delivered: true } }
  })
  const view = await mount(panel, { host })
  await view.select({ label: 'Which view' }, 'accounts')
  // A callout is one element: its title and body are read as a single text.
  assert.ok(view.find({ text: /Personal \(Plus\) is spent/ }))
  assert.ok(view.find({ text: /Personal \(Go\) has the most room left: 80% of its window free\./ }))
  await view.press({ text: 'Switch to it' })
  assert.deepEqual(selected, ['other-account'])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('sums days into bars a narrow panel can draw, without losing a token', () => {
  const days = Array.from({ length: 90 }, (_, index) => ({
    day: `2026-01-${String((index % 28) + 1).padStart(2, '0')}`,
    tokens: index + 1,
    sessions: 1
  }))
  const bars = chartDays(days, 14)
  assert.ok(bars.length <= 14)
  assert.equal(
    bars.reduce((sum, bar) => sum + bar.tokens, 0),
    days.reduce((sum, day) => sum + day.tokens, 0)
  )
  // A range that already fits is left alone, so a 7-day chart keeps one bar per day.
  assert.equal(chartDays(days.slice(0, 7), 14).length, 7)
})

test('a running session stops the switch until the person confirms, and Cancel changes nothing', async () => {
  const selected: string[] = []
  const host = mockHost({
    requests: {
      'accounts.read': (): Snapshot => state,
      'accounts.select': ({ accountId }: { accountId: string }) => {
        selected.push(accountId)
        return { ok: true }
      }
    },
    results: { 'agents.list': agentsList(1), 'notifications.show': { delivered: true } }
  })
  const view = await mount(panel, { host })
  await view.select({ label: 'Which view' }, 'accounts')
  await view.press({ text: 'Switch' })
  assert.ok(view.find({ text: /1 session is still on the current account/ }))
  await view.press({ text: 'Keep the current one' })
  assert.deepEqual(selected, [])
  assert.ok(!view.find({ text: /still on the current account/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
