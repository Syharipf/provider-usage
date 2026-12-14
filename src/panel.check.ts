// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh
// host. The accounts and history below are dummies covering every harness the panel knows, so a
// check shows a mixed machine instead of one provider's rows.
import { defineCheck } from 'orca/testing'
import type { Account, Bucket, Day, RangeKey, Slice, Snapshot, Usage, UsageWindow } from './protocol'

const now = Date.now()
const DAY_MS = 86_400_000
/** A week's weights, summing to 7 so the bars still total the weekly figure. */
const WEEKDAY = [0.55, 0.95, 1.1, 1.0, 1.15, 1.05, 1.2]

function ok(plan: string, primary: number, secondary: number, options: { spent?: boolean; credits?: boolean } = {}): Usage {
  const window = (usedPercent: number, windowSeconds: number, resetsInSeconds: number): UsageWindow => ({
    usedPercent,
    windowSeconds,
    resetAt: now + resetsInSeconds * 1000,
    resetsInSeconds
  })
  return {
    status: 'ok',
    plan,
    allowed: !options.spent,
    limitReached: options.spent === true,
    credits: options.credits ? { hasCredits: true, unlimited: false, balance: '12.40' } : null,
    fetchedAt: now,
    primary: window(primary, 18_000, 2 * 3_600 + 41 * 60),
    secondary: window(secondary, 604_800, 3 * 86_400 + 5 * 3_600)
  }
}

function unsupported(provider: string): Usage {
  return { status: 'unsupported', error: `no rate-limit endpoint for ${provider}`, fetchedAt: now }
}

/** One harness's share of the dummy history: a week's tokens, and what they were spent on. */
type Stream = {
  provider: string
  weekly: number
  perSession: number
  models: [string, number][]
  projects: [string, number][]
}

const STREAMS: Stream[] = [
  {
    provider: 'codex',
    weekly: 620_000_000,
    perSession: 14_000_000,
    models: [
      ['gpt-5.2-codex', 0.62],
      ['gpt-5.1-codex', 0.24],
      ['gpt-5-codex-mini', 0.14]
    ],
    projects: [
      ['provider-usage', 0.38],
      ['orca', 0.27],
      ['free-talk', 0.2],
      ['scratchpad', 0.15]
    ]
  },
  {
    provider: 'claude',
    weekly: 210_000_000,
    perSession: 3_500_000,
    models: [
      ['opus-4.5', 0.55],
      ['sonnet-4.5', 0.45],
    ],
    projects: [
      ['orca', 0.5],
      ['provider-usage', 0.3],
      ['design-system', 0.2]
    ]
  },
  {
    provider: 'opencode',
    weekly: 48_000_000,
    perSession: 900_000,
    models: [
      ['opencode/gpt-5.2', 0.55],
      ['opencode/kimi-k2', 0.45]
    ],
    projects: [
      ['provider-usage', 0.6],
      ['scripts', 0.4]
    ]
  }
]

function startOfDay(at: number): number {
  const date = new Date(at)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

function dayKey(at: number): string {
  const date = new Date(at)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/** Largest first, capped the way the worker caps a ranking. */
function ranked(counts: Map<string, Bucket>): Bucket[] {
  return [...counts.values()].sort((a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key)).slice(0, 6)
}

function add(counts: Map<string, Bucket>, key: string, tokens: number, sessions: number): void {
  const entry = counts.get(key) ?? { key, tokens: 0, sessions: 0 }
  entry.tokens += tokens
  entry.sessions += sessions
  counts.set(key, entry)
}

/** A zero-filled, oldest-first history: the same shape the worker slices out of real rows. */
function history(days: number): { slice: Slice; providers: Map<string, Bucket> } {
  const daily: Day[] = []
  const providers = new Map<string, Bucket>()
  const models = new Map<string, Bucket>()
  const projects = new Map<string, Bucket>()
  let tokens = 0
  let sessions = 0
  const start = startOfDay(now - (days - 1) * DAY_MS)
  for (let index = 0; index < days; index += 1) {
    const date = new Date(start)
    date.setDate(date.getDate() + index)
    const at = date.getTime()
    const weekday = date.getDay()
    // A little drift over the range, so 90d does not look like one week repeated.
    const drift = 1 + (index / days) * 0.15
    let dayTokens = 0
    let daySessions = 0
    for (const stream of STREAMS) {
      const amount = Math.round((stream.weekly / 7) * WEEKDAY[weekday] * drift)
      const count = Math.max(1, Math.round(amount / stream.perSession))
      dayTokens += amount
      daySessions += count
      add(providers, stream.provider, amount, count)
      for (const [model, share] of stream.models) add(models, model, Math.round(amount * share), Math.max(1, Math.round(count * share)))
      for (const [project, share] of stream.projects) add(projects, project, Math.round(amount * share), Math.max(1, Math.round(count * share)))
    }
    tokens += dayTokens
    sessions += daySessions
    daily.push({ day: dayKey(at), tokens: dayTokens, sessions: daySessions })
  }
  return {
    slice: { tokens, sessions, days: daily, models: ranked(models), projects: ranked(projects), providers: ranked(providers) },
    providers
  }
}

const week = history(7)
const month = history(30)
const quarter = history(90)
const slices: Record<RangeKey, Slice> = { '7d': week.slice, '30d': month.slice, '90d': quarter.slice, all: quarter.slice }

/** The part of a provider's history one dummy account holds. */
function part(provider: string, share: number): { total: number; sessions: number } {
  const total = quarter.providers.get(provider) ?? { key: provider, tokens: 0, sessions: 0 }
  return { total: Math.round(total.tokens * share), sessions: Math.round(total.sessions * share) }
}

const accounts: Account[] = [
  {
    provider: 'codex',
    id: 'codex-maya',
    email: 'maya@example.com',
    label: 'Maya (Plus)',
    runtime: 'host',
    active: true,
    usage: ok('plus', 41, 63, { credits: true }),
    tokens: part('codex', 0.55)
  },
  {
    provider: 'codex',
    id: 'codex-studio',
    email: 'studio@example.com',
    label: 'Studio (Team)',
    runtime: 'host',
    active: false,
    shared: true,
    usage: ok('team', 92, 48),
    tokens: part('codex', 0.3)
  },
  {
    provider: 'codex',
    id: 'codex-backup',
    email: 'backup@example.com',
    label: 'Backup (Go)',
    runtime: 'host',
    active: false,
    usage: ok('go', 100, 88, { spent: true }),
    tokens: part('codex', 0.15)
  },
  {
    provider: 'codex',
    id: 'codex-sandbox',
    email: 'sandbox@example.com',
    label: 'Sandbox (Free)',
    runtime: 'host',
    active: false,
    usage: { status: 'expired', error: 'login token expired; run Codex once', fetchedAt: now },
    tokens: null
  },
  {
    provider: 'claude',
    id: 'local-claude',
    email: '',
    label: 'This machine',
    runtime: 'system',
    active: false,
    local: true,
    usage: unsupported('claude'),
    tokens: part('claude', 1)
  },
  {
    provider: 'opencode',
    id: 'local-opencode',
    email: '',
    label: 'This machine',
    runtime: 'system',
    active: false,
    local: true,
    usage: unsupported('opencode'),
    tokens: part('opencode', 1)
  },
  {
    provider: 'devin',
    id: 'devin-agency',
    email: 'ops@example.com',
    label: 'Agency',
    runtime: 'host',
    active: false,
    usage: unsupported('devin'),
    tokens: null
  },
  {
    provider: 'antigravity',
    id: 'agy-beta',
    email: 'beta@example.com',
    label: 'Beta',
    runtime: 'host',
    active: false,
    usage: unsupported('antigravity'),
    tokens: null
  }
]

const maxed = accounts.filter(
  (account) => account.usage?.status === 'ok' && (account.usage.limitReached || (account.usage.primary?.usedPercent ?? 0) >= 100)
).length

const snapshot: Snapshot = {
  at: now,
  refreshSeconds: 5,
  accounts,
  tokens: { total: Math.round(quarter.slice.tokens * 1.4), sessions: Math.round(quarter.slice.sessions * 1.4) },
  slices,
  maxed
}

/** Every codex account with room to spare, so the spent callout and the danger borders stay away. */
function healthy(account: Account, index: number): Account {
  if (account.provider !== 'codex') return account
  const plan = account.usage?.status === 'ok' ? account.usage.plan : 'plus'
  return {
    ...account,
    active: account.id === 'codex-studio',
    shared: false,
    usage: ok(plan ?? 'plus', 24 + index * 9, 18 + index * 6)
  }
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
        accounts: accounts.map(healthy),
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
        slices,
        maxed: 0,
        error: 'Orca settings not found under /home/you/.config/orca'
      })
    }
  }
})
