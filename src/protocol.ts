// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export {}

export type UsageWindow = {
  usedPercent: number
  windowSeconds: number
  resetAt: number | null
  resetsInSeconds: number | null
}

export type Usage =
  | {
      status: 'ok'
      plan: string | null
      allowed: boolean
      limitReached: boolean
      primary: UsageWindow | null
      secondary: UsageWindow | null
      credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null
      fetchedAt: number
    }
  | { status: 'auth' | 'expired' | 'rate_limited' | 'error' | 'unsupported'; error: string; fetchedAt: number }

/**
 * Tokens the account's own threads spent, and how many threads that covers. There is no honest
 * per-window split: a thread's row carries one running total and one timestamp, so a long session
 * would pour its whole history into whichever window it last touched.
 */
export type Tokens = {
  total: number
  sessions: number
}

/** One thing the tokens were spent on: a model, a project, or a harness. */
export type Bucket = {
  key: string
  tokens: number
  sessions: number
}

/** Tokens a calendar day holds, in the machine's own time zone. `day` is `YYYY-MM-DD`. */
export type Day = {
  day: string
  tokens: number
  sessions: number
}

/** A slice of the history the panel can switch between without asking the worker again. */
export type Slice = {
  tokens: number
  sessions: number
  /** Ascending, the last 90 days, zero-filled so a chart has no gaps. */
  days: Day[]
  /** Largest first, at most `TOP` entries. */
  models: Bucket[]
  projects: Bucket[]
  providers: Bucket[]
}

export type RangeKey = '7d' | '30d' | '90d' | 'all'

export type Account = {
  /** Whatever Orca reports: `codex`, `claude`, `opencode`, `devin`, or one this panel does not know. */
  provider: string
  id: string
  email: string
  label: string
  runtime: string
  active: boolean
  /** True for a provider that signs in through its own CLI, so there is no Orca account to switch. */
  local?: boolean
  usage: Usage | null
  tokens: Tokens | null
  /**
   * True when some of this account's threads were already counted under another account that holds
   * the same thread (a home copied from another), so its figure is the part nobody else reported.
   */
  shared?: boolean
}

export type Snapshot = {
  at: number
  accounts: Account[]
  refreshSeconds: number
  /** All time, counting a thread that two managed homes share once. */
  tokens: Tokens | null
  slices: Record<RangeKey, Slice>
  /** Accounts whose window is spent, so a switch is the only way to keep working. */
  maxed: number
  error?: string
}

/** The same empty shape for every range, so the panel draws before the first reading lands. */
export function emptySlices(): Record<RangeKey, Slice> {
  const empty: Slice = { tokens: 0, sessions: 0, days: [], models: [], projects: [], providers: [] }
  return { '7d': empty, '30d': empty, '90d': empty, all: empty }
}

declare module 'orca' {
  interface PluginRequests {
    /** Every managed account with its cached usage; `force` fetches now. */
    'accounts.read': { input: { force?: boolean } | undefined; output: Snapshot }
    /** Makes `accountId` the account new agent launches use. */
    'accounts.select': { input: { provider: string; accountId: string }; output: { ok: boolean; error?: string } }
  }
  interface PluginPanelEvents {
    /** Posted after each poll: usage, active account or countdown changed. */
    'accounts.state': Snapshot
  }
}
