// Polls Orca's managed accounts and each Codex account's own rate-limit usage, then keeps every
// open panel and the status bar in step. One loop, one cached fetch per account.
import type { OrcaWorkerApi } from 'orca/worker'
import type { Account, Bucket, Day, RangeKey, Slice, Snapshot, Usage, UsageWindow } from './protocol'
import { emptySlices } from './protocol'
import {
  accountsFromSettings,
  fetchUsage,
  localSources,
  orcaConfigDir,
  readAuth,
  readSettings,
  readThreads,
  selectAccount
} from './core.mjs'

const TICK_MS = 1000
const DEFAULT_REFRESH_SECONDS = 5
const MAX_REFRESH_SECONDS = 300
const RATE_LIMIT_BACKOFF_MS = 30_000
const ERROR_BACKOFF_MS = 10_000
const STATUS_ID = 'active-usage'

type CachedUsage = { usage: Usage; at: number }
/** A thread as the account's own database holds it. `at` is when it last ran. */
type ThreadRow = {
  id: string
  tokens: number
  at: number
  model: string | null
  project: string | null
  provider: string
}
type CachedThreads = { rows: ThreadRow[]; at: number }

const cache = new Map<string, CachedUsage>()
/** An account's threads, re-read on the same cadence as its usage. */
const threads = new Map<string, CachedThreads>()
/** One line a minute in `orca plugin logs`: proof the poll is alive, without a log per tick. */
const HEARTBEAT_MS = 60_000
let lastHeartbeat = 0
/**
 * When each account may be asked again after a refusal. Per account, so one expired login or one
 * 429 never stalls the readings of every other account.
 */
const retryAt = new Map<string, number>()
let timer: ReturnType<typeof setInterval> | null = null
let inflight: Promise<Snapshot | null> | null = null
let latest: Snapshot | null = null
let lastPosted = ''
let lastStatus = ''

function clampSeconds(value: unknown): number {
  const number = Number(value)
  if (!Number.isFinite(number)) return DEFAULT_REFRESH_SECONDS
  return Math.max(1, Math.min(MAX_REFRESH_SECONDS, Math.round(number)))
}

async function refreshSecondsOf(orca: OrcaWorkerApi): Promise<number> {
  try {
    return clampSeconds((await orca.settings.get())?.refreshSeconds)
  } catch {
    return DEFAULT_REFRESH_SECONDS
  }
}

function unsupported(provider: string): Usage {
  return { status: 'unsupported', error: `no rate-limit endpoint for ${provider}`, fetchedAt: Date.now() }
}

async function usageFor(provider: string, home: string, id: string): Promise<Usage> {
  if (provider !== 'codex') return cache.get(id)?.usage ?? unsupported(provider)
  return fetchUsage(await readAuth(home))
}

function tokenTotals(rows: ThreadRow[]) {
  return { total: rows.reduce((sum, row) => sum + row.tokens, 0), sessions: rows.length }
}

/** What the panel draws before the first reading lands: real shapes, no invented numbers. */
function emptySnapshot(refreshSeconds: number): Snapshot {
  return { at: Date.now(), accounts: [], refreshSeconds, tokens: null, slices: emptySlices(), maxed: 0 }
}

const DAY_MS = 86_400_000
/** Days a chart can show, so the payload stays bounded whatever the history is. */
const HISTORY_DAYS = 90
/** Entries kept per ranking; the rest is summarised, not listed. */
const TOP = 6
const RANGE_DAYS: Record<RangeKey, number> = { '7d': 7, '30d': 30, '90d': 90, all: HISTORY_DAYS }

function dayKey(at: number): string {
  const date = new Date(at)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function rank(counts: Map<string, Bucket>): Bucket[] {
  return [...counts.values()].sort((a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key)).slice(0, TOP)
}

function add(counts: Map<string, Bucket>, key: string, row: ThreadRow): void {
  const entry = counts.get(key) ?? { key, tokens: 0, sessions: 0 }
  entry.tokens += row.tokens
  entry.sessions += 1
  counts.set(key, entry)
}

/**
 * One slice of the history. A thread's tokens sit on the day it last ran: the row carries a single
 * running total, so spreading them across its days would be a guess.
 */
function sliceOf(rows: ThreadRow[], now: number, days: number): Slice {
  const since = now - days * DAY_MS
  const inRange = rows.filter((row) => row.at >= since)
  const buckets = new Map<string, Day>()
  for (const row of inRange) {
    const key = dayKey(row.at)
    const entry = buckets.get(key) ?? { day: key, tokens: 0, sessions: 0 }
    entry.tokens += row.tokens
    entry.sessions += 1
    buckets.set(key, entry)
  }
  // Zero-filled, oldest first, so a chart shows quiet days instead of hiding them.
  const daily: Day[] = []
  const first = new Date(now - (days - 1) * DAY_MS)
  for (let index = 0; index < days; index += 1) {
    const at = new Date(first.getFullYear(), first.getMonth(), first.getDate() + index).getTime()
    const key = dayKey(at)
    daily.push(buckets.get(key) ?? { day: key, tokens: 0, sessions: 0 })
  }
  const models = new Map<string, Bucket>()
  const projects = new Map<string, Bucket>()
  const providers = new Map<string, Bucket>()
  for (const row of inRange) {
    add(models, row.model ?? 'unknown model', row)
    add(projects, row.project ?? 'no project', row)
    add(providers, row.provider, row)
  }
  return {
    tokens: inRange.reduce((sum, row) => sum + row.tokens, 0),
    sessions: inRange.length,
    days: daily,
    models: rank(models),
    projects: rank(projects),
    providers: rank(providers)
  }
}

/** Reads accounts and refreshes only the accounts whose cached usage is old enough. */
async function collect(orca: OrcaWorkerApi, force: boolean): Promise<Snapshot | null> {
  const configDir = orcaConfigDir()
  const settings = await readSettings(configDir)
  if (!settings) {
    latest = {
      ...emptySnapshot(await refreshSecondsOf(orca)),
      error: `Orca settings not found under ${configDir}`
    }
    return latest
  }
  const { accounts: managed, active } = accountsFromSettings(settings)
  // Providers that sign in through their own CLI keep usage on this machine without an Orca account.
  const locals = await localSources(managed)
  const accounts = [...managed, ...locals.map((entry) => entry.account)]
  const preloaded = new Map(locals.map((entry) => [entry.account.id, entry.rows]))
  const refreshSeconds = await refreshSecondsOf(orca)
  const now = Date.now()

  await Promise.all(
    accounts.map(async (account) => {
      const cached = cache.get(account.id)
      const held = retryAt.get(account.id) ?? 0
      const stale = !cached || now - cached.at >= refreshSeconds * 1000
      if (force || (stale && now >= held)) {
        const usage = await usageFor(account.provider, account.home, account.id)
        cache.set(account.id, { usage, at: usage.fetchedAt })
        if (usage.status === 'rate_limited') retryAt.set(account.id, usage.fetchedAt + RATE_LIMIT_BACKOFF_MS)
        else if (usage.status === 'error' || usage.status === 'expired')
          retryAt.set(account.id, usage.fetchedAt + ERROR_BACKOFF_MS)
        else retryAt.delete(account.id)
      }
      const rows = threads.get(account.id)
      if (force || !rows || now - rows.at >= refreshSeconds * 1000) {
        const loaded = (preloaded.get(account.id) ??
          (await readThreads(account.provider, account.home))) as Omit<ThreadRow, 'provider'>[]
        threads.set(account.id, {
          rows: loaded.map((row) => ({ ...row, provider: account.provider })),
          at: now
        })
      }
    })
  )

  if (now - lastHeartbeat >= HEARTBEAT_MS) {
    lastHeartbeat = now
    orca.log(`provider-usage: ${accounts.length} account(s) read, every ${refreshSeconds}s`)
  }

  // Two managed homes can hold the same thread (an account added by copying another), so a thread
  // counts once: for the grand total, and for the first account that holds it. Every figure in the
  // panel therefore adds up — no account and no provider reports a thread twice.
  const seen = new Set<string>()
  /** The row behind each counted id, so the history can be sliced without re-reading a database. */
  const byId = new Map<string, ThreadRow>()
  let maxed = 0
  const rows = accounts.map((account) => {
    const own = threads.get(account.id)?.rows ?? []
    const counted = own.filter((row) => {
      if (seen.has(row.id)) return false
      seen.add(row.id)
      byId.set(row.id, row)
      return true
    })
    const usage = cache.get(account.id)?.usage ?? null
    if (usage?.status === 'ok' && (usage.limitReached || (usage.primary?.usedPercent ?? 0) >= 100)) maxed += 1
    return {
      provider: account.provider,
      id: account.id,
      email: account.email,
      label: account.label,
      runtime: account.runtime,
      active: active[account.provider] === account.id,
      local: account.local === true,
      usage,
      tokens: counted.length ? tokenTotals(counted) : null,
      shared: counted.length < own.length
    }
  })

  const counted = [...seen]
  const deduped = counted
    .map((id) => byId.get(id))
    .filter((row): row is ThreadRow => Boolean(row))

  latest = {
    at: Date.now(),
    refreshSeconds,
    accounts: rows,
    tokens: seen.size
      ? {
          total: rows.reduce((sum, row) => sum + (row.tokens?.total ?? 0), 0),
          sessions: seen.size
        }
      : null,
    slices: {
      '7d': sliceOf(deduped, now, RANGE_DAYS['7d']),
      '30d': sliceOf(deduped, now, RANGE_DAYS['30d']),
      '90d': sliceOf(deduped, now, RANGE_DAYS['90d']),
      all: sliceOf(deduped, now, RANGE_DAYS.all)
    },
    maxed
  }
  return latest
}

function read(orca: OrcaWorkerApi, force: boolean): Promise<Snapshot | null> {
  inflight ??= collect(orca, force).finally(() => {
    inflight = null
  })
  return inflight
}

function shortLabel(account: Account): string {
  return account.label || account.email || account.id.slice(0, 8)
}

/** The window's own length, so a 30-day plan is not mislabelled "5h". */
function windowLabel(window: UsageWindow): string {
  const seconds = window.windowSeconds
  if (!seconds) return 'usage'
  if (seconds % 86_400 === 0) return `${seconds / 86_400}d`
  if (seconds % 3_600 === 0) return `${seconds / 3_600}h`
  return `${Math.round(seconds / 60)}m`
}

function usedPercent(window: UsageWindow | null): number | null {
  return window ? Math.round(window.usedPercent) : null
}

function statusLine(account: Account): string {
  const mark = account.active ? '● ' : '   '
  const usage = account.usage
  if (!usage) return `${mark}${shortLabel(account)}: waiting`
  if (usage.status !== 'ok') return `${mark}${shortLabel(account)}: ${usage.error}`
  const parts = [usage.primary, usage.secondary]
    .filter((window): window is UsageWindow => Boolean(window))
    .map((window) => `${windowLabel(window)} ${usedPercent(window)}%`)
  return `${mark}${shortLabel(account)}: ${parts.length ? parts.join(' · ') : 'no window'}`
}

/** The status bar is the only surface visible without the panel open, so it carries every account. */
export function statusPayload(snapshot: Snapshot) {
  const active = snapshot.accounts.find((account) => account.active)
  if (!active) {
    return { text: 'No account', tone: 'neutral' as const, tooltip: 'Provider Usage: no managed account is active' }
  }
  const usage = active.usage?.status === 'ok' ? active.usage : null
  const percent = usedPercent(usage?.primary ?? null)

  // The point of watching: another account may still have quota when the active one is spent.
  const best = snapshot.accounts
    .filter((account) => !account.active && account.usage?.status === 'ok')
    .map((account) => ({ account, percent: usedPercent((account.usage as { primary: UsageWindow | null }).primary) }))
    .filter((row): row is { account: Account; percent: number } => row.percent !== null)
    .sort((a, b) => a.percent - b.percent)[0]

  // An alternative is only worth naming when the account in use is nearly out; below that the
  // extra number is noise in a status bar.
  const text =
    percent === null
      ? shortLabel(active)
      : best && percent >= 70 && best.percent + 10 < percent
        ? `${percent}% · alt ${best.percent}%`
        : `${percent}% ${shortLabel(active)}`

  const tone = percent === null ? ('neutral' as const) : percent >= 90 ? ('danger' as const) : percent >= 70 ? ('warning' as const) : ('neutral' as const)
  const footer = [
    snapshot.tokens ? `${Math.round(snapshot.tokens.total / 1e6)}M tokens` : '',
    snapshot.maxed ? `${snapshot.maxed} spent` : ''
  ].filter(Boolean)
  return {
    text: text.slice(0, 64),
    tone,
    tooltip: [...snapshot.accounts.map(statusLine), ...footer].join('\n').slice(0, 256)
  }
}

async function publish(orca: OrcaWorkerApi, snapshot: Snapshot | null): Promise<void> {
  if (!snapshot) return
  const body = JSON.stringify({
    at: snapshot.at,
    accounts: snapshot.accounts,
    refreshSeconds: snapshot.refreshSeconds,
    tokens: snapshot.tokens,
    slices: snapshot.slices,
    maxed: snapshot.maxed,
    error: snapshot.error
  })
  if (body !== lastPosted) {
    lastPosted = body
    orca.panels.post('accounts.state', snapshot)
  }
  const status = statusPayload(snapshot)
  const key = JSON.stringify(status)
  if (key !== lastStatus) {
    lastStatus = key
    await orca.host
      .call('statusBar.update', { id: STATUS_ID, icon: 'gauge', visible: true, ...status } as never)
      .catch(() => {})
  }
}

function start(orca: OrcaWorkerApi): void {
  if (timer) return
  // Poll from activation, not from the first panel request: monitoring must not need the panel open,
  // and no refresh press is ever needed because this timer never stops while the plugin is enabled.
  timer = setInterval(() => {
    void (async () => {
      try {
        await publish(orca, await read(orca, false))
      } catch (error) {
        orca.log(`provider-usage poll failed: ${String((error as Error)?.message ?? error)}`)
      }
    })()
  }, TICK_MS)
  ;(timer as unknown as { unref?: () => void }).unref?.()
}

/** The providers `orca account select --agent` accepts. */
const SELECTABLE: Record<string, true> = {
  codex: true,
  claude: true,
  opencode: true,
  devin: true,
  antigravity: true
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('accounts.read', async (input) => {
    const snapshot = await read(orca, Boolean(input?.force))
    return snapshot ?? emptySnapshot(DEFAULT_REFRESH_SECONDS)
  })

  orca.panels.handle('accounts.select', async ({ provider, accountId }) => {
    if (!SELECTABLE[provider]) return { ok: false, error: `${provider} has no account switcher` }
    if (!/^[A-Za-z0-9-]{8,}$/.test(accountId)) return { ok: false, error: 'invalid account id' }
    const result = await selectAccount({ provider, accountId })
    if (result.ok) await read(orca, true)
    return result
  })

  start(orca)
}

export function deactivate(): void {
  if (timer) clearInterval(timer)
  timer = null
}
