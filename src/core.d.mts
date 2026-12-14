// Types for src/core.mjs, which the worker and the tests import as written.
import type { Account, Usage } from './protocol'

export const USAGE_URL: string
export const SCHEMA: number

type Env = Record<string, string | undefined>
export function orcaConfigDir(env?: Env, home?: string): string
export function profileDbPath(configDir: string): string
export function readSettings(configDir: string): Promise<Record<string, unknown> | null>
export function accountsFromSettings(settings: Record<string, unknown> | null): {
  accounts: {
    provider: string
    id: string
    email: string
    label: string
    home: string
    runtime: string
    local?: true
  }[]
  active: Record<string, string | null>
}
export type ThreadRow = {
  id: string
  tokens: number
  at: number
  model: string | null
  project: string | null
}
/** One provider's own store: Codex SQLite, Claude transcripts, or OpenCode's database. */
export function readThreads(provider: string, home: string): Promise<ThreadRow[]>
export function hasReader(provider: string): boolean
/** Providers with usage on this machine but no account Orca manages, with their rows already read. */
export function localSources(managed: { provider: string }[]): Promise<
  { account: { provider: string; id: string; email: string; label: string; home: string; runtime: string; local: true }; rows: ThreadRow[] }[]
>
export function readAuth(home: string): Promise<{ token: string; accountId: string | null } | null>
export function jwtExpiry(token: string): number | null
export function parseUsage(body: unknown): Extract<Usage, { status: 'ok' }>
export function fetchUsage(
  auth: { token: string; accountId: string | null } | null,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number }
): Promise<Usage>
export function cliCandidates(env?: Env, home?: string): string[]
export function resolveCli(env?: Env, home?: string): string
export function selectAccount(options: {
  provider: string
  accountId: string
  cli?: string
  timeoutMs?: number
}): Promise<{ ok: boolean; error?: string }>
