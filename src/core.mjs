// Reads Orca's managed provider accounts and each Codex account's rate-limit usage.
// Dependency-free so the worker and the tests run the same code.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

export const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
export const SCHEMA = 1

export function orcaConfigDir(env = process.env, home = homedir()) {
  const xdg = env.XDG_CONFIG_HOME
  return join(xdg && xdg.trim() ? xdg : join(home, '.config'), 'orca')
}

/** Orca keeps the account list and the active selection in the local profile database. */
export function profileDbPath(configDir) {
  return join(configDir, 'profiles', 'local-default', 'profile-state.db')
}

export async function readSettings(configDir) {
  const path = profileDbPath(configDir)
  if (!existsSync(path)) return null
  try {
    // Dynamic on purpose: `node:sqlite` is missing before Node 22.5, and that must read as "no
    // settings", not as a worker that fails to load.
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const row = db
        .prepare("select payload from profile_state_documents where domain = 'settings'")
        .get()
      return row ? JSON.parse(row.payload) : null
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

/**
 * The account's own thread rows: id, tokens spent and when it last ran. Codex keeps one database
 * per managed home, so this is the only per-account token record there is; the rate-limit endpoint
 * reports percentages, never counts.
 */
/**
 * Every thread one Codex home holds: its own `state_5.sqlite`. One row per thread, with the tokens
 * the thread spent and the model and folder it used.
 */
export async function readCodexThreads(home) {
  if (!home) return []
  const path = join(home, 'state_5.sqlite')
  if (!existsSync(path)) return []
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      return db
        .prepare(
          `select id, coalesce(tokens_used, 0) as tokens, coalesce(updated_at_ms, updated_at * 1000) as at,
                  model, cwd
             from threads`
        )
        .all()
        .map((row) => ({
          id: String(row.id),
          tokens: Number(row.tokens) || 0,
          at: Number(row.at) || 0,
          model: row.model ? String(row.model) : null,
          // The thread's own directory is what a person calls the project.
          project: row.cwd ? basename(String(row.cwd)) : null
        }))
    } finally {
      db.close()
    }
  } catch {
    return []
  }
}

/** Every `.jsonl` transcript under a folder, at any depth. */
async function transcriptFiles(dir, out = [], depth = 0) {
  if (depth > 4) return out
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) await transcriptFiles(path, out, depth + 1)
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(path)
  }
  return out
}

/**
 * Claude writes one JSONL transcript per session, one line per content block. Only assistant lines
 * carry `message.usage`, and one message is written once per block, so a message is counted once by
 * its own id. Its tokens are the whole context the model was billed for: fresh input, cache written,
 * cache read and output.
 */
export async function readClaudeThreads(home) {
  const roots = [join(home || homedir(), 'projects'), join(home || homedir(), '.claude', 'projects')]
  const seenMessages = new Set()
  const threads = new Map()
  for (const root of roots) {
    if (!existsSync(root)) continue
    for (const file of await transcriptFiles(root)) {
      let text
      try {
        text = await readFile(file, 'utf8')
      } catch {
        continue
      }
      for (const line of text.split('\n')) {
        if (!line.includes('"usage"')) continue
        let entry
        try {
          entry = JSON.parse(line)
        } catch {
          continue
        }
        const usage = entry?.message?.usage
        if (entry?.type !== 'assistant' || !usage || entry.message.model === '<synthetic>') continue
        const messageId = entry.message?.id ?? entry.uuid ?? null
        if (messageId) {
          if (seenMessages.has(messageId)) continue
          seenMessages.add(messageId)
        }
        const at = Date.parse(entry.timestamp ?? '')
        if (!Number.isFinite(at)) continue
        const tokens =
          count(usage.input_tokens) +
          count(usage.output_tokens) +
          count(usage.cache_creation_input_tokens) +
          count(usage.cache_read_input_tokens)
        const id = entry.sessionId ?? basename(file, '.jsonl')
        const thread = threads.get(id) ?? {
          id,
          tokens: 0,
          at: 0,
          model: null,
          project: entry.cwd ? basename(entry.cwd) : null
        }
        thread.tokens += tokens
        if (at > thread.at) {
          thread.at = at
          thread.model = entry.message.model ?? thread.model
          thread.project = entry.cwd ? basename(entry.cwd) : thread.project
        }
        threads.set(id, thread)
      }
    }
  }
  return [...threads.values()]
}

/**
 * OpenCode keeps its sessions in one SQLite database rather than transcripts, and already stores the
 * token columns per session, so a session row is a thread.
 */
export async function readOpencodeThreads(home) {
  const dataRoot = process.env.XDG_DATA_HOME || join(home || homedir(), '.local', 'share')
  const dir = join(dataRoot, 'opencode')
  const override = process.env.OPENCODE_DB
  const candidates = override
    ? [override.startsWith('/') ? override : join(dir, override)]
    : [join(dir, 'opencode.db')]
  for (const path of candidates) {
    if (!existsSync(path)) continue
    try {
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return db
          .prepare(
            `select id, directory, model, coalesce(time_updated, 0) as at,
                    coalesce(tokens_input, 0) as input, coalesce(tokens_output, 0) as output,
                    coalesce(tokens_reasoning, 0) as reasoning, coalesce(tokens_cache_read, 0) as cache_read,
                    coalesce(tokens_cache_write, 0) as cache_write
               from session`
          )
          .all()
          .map((row) => ({
            id: String(row.id),
            tokens:
              count(row.input) + count(row.output) + count(row.reasoning) + count(row.cache_read) + count(row.cache_write),
            at: Number(row.at) || 0,
            // The model is a JSON blob: `{"id":"ag/gemini-3.8-flash","providerID":…}`.
            model: modelName(row.model),
            project: row.directory ? basename(String(row.directory)) : null
          }))
      } finally {
        db.close()
      }
    } catch {
      return []
    }
  }
  return []
}

function count(value) {
  return Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0
}

function modelName(value) {
  if (!value) return null
  const text = String(value)
  if (!text.startsWith('{')) return text
  try {
    return JSON.parse(text)?.id ?? null
  } catch {
    return null
  }
}

/**
 * One reader per provider that keeps usage on this machine. A provider Orca can launch but that
 * keeps nothing local is absent on purpose: the panel then says so instead of inventing a figure.
 */
const READERS = {
  codex: readCodexThreads,
  claude: readClaudeThreads,
  opencode: readOpencodeThreads
}

export function hasReader(provider) {
  return Object.hasOwn(READERS, provider)
}

/** Reads a provider's threads; a provider without a reader has none to read. */
export function readThreads(provider, home) {
  const reader = READERS[provider]
  return reader ? reader(home) : Promise.resolve([])
}

function codexAccount(account) {
  return {
    provider: 'codex',
    id: account.id,
    email: account.email ?? '',
    label: account.workspaceLabel ?? '',
    home: account.managedHomePath ?? '',
    runtime: account.managedHomeRuntime ?? 'host'
  }
}

function claudeAccount(account) {
  return {
    provider: 'claude',
    id: account.id,
    email: account.email ?? '',
    label: account.workspaceLabel ?? account.subscriptionType ?? '',
    home: account.managedHomePath ?? '',
    runtime: account.managedHomeRuntime ?? 'host'
  }
}

/**
 * Providers that keep usage on this machine but have no account Orca manages: OpenCode and Claude
 * sign in with their own CLI, so the tokens are theirs, not an Orca account's. They appear as one
 * row each so the totals cover the whole machine instead of only the managed homes.
 */
export async function localSources(managed) {
  const taken = new Set(managed.map((account) => account.provider))
  const out = []
  for (const provider of Object.keys(READERS)) {
    if (taken.has(provider)) continue
    const rows = await READERS[provider](homedir())
    if (rows.length === 0) continue
    out.push({
      account: {
        provider,
        id: 'local',
        email: '',
        label: 'This machine',
        home: homedir(),
        runtime: 'system',
        local: true
      },
      // Handed over with the account, so the existence check is the read itself.
      rows
    })
  }
  return out
}

/** Every managed account in the settings, with the one new launches use. */
export function accountsFromSettings(settings) {
  const accounts = [
    ...(settings?.codexManagedAccounts ?? []).map(codexAccount),
    ...(settings?.claudeManagedAccounts ?? []).map(claudeAccount)
  ]
  return {
    accounts,
    active: {
      codex: settings?.activeCodexManagedAccountId ?? null,
      claude: settings?.activeClaudeManagedAccountId ?? null
    }
  }
}

export async function readAuth(home) {
  if (!home) return null
  try {
    const parsed = JSON.parse(await readFile(join(home, 'auth.json'), 'utf8'))
    const tokens = parsed?.tokens
    if (!tokens?.access_token) return null
    return { token: tokens.access_token, accountId: tokens.account_id ?? null }
  } catch {
    return null
  }
}

/** `exp` of a JWT in milliseconds, or null when it cannot be read. */
export function jwtExpiry(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'))
    return Number.isFinite(payload.exp) ? payload.exp * 1000 : null
  } catch {
    return null
  }
}

function windowOf(value) {
  if (!value || typeof value !== 'object') return null
  const used = Number(value.used_percent)
  const resetAt = Number(value.reset_at)
  return {
    usedPercent: Number.isFinite(used) ? Math.max(0, Math.min(100, used)) : 0,
    windowSeconds: Number(value.limit_window_seconds) || 0,
    resetAt: Number.isFinite(resetAt) && resetAt > 0 ? resetAt * 1000 : null,
    resetsInSeconds: Number.isFinite(Number(value.reset_after_seconds))
      ? Number(value.reset_after_seconds)
      : null
  }
}

export function parseUsage(body) {
  return {
    status: 'ok',
    plan: body?.plan_type ?? null,
    allowed: body?.rate_limit?.allowed !== false,
    limitReached: Boolean(body?.rate_limit?.limit_reached),
    primary: windowOf(body?.rate_limit?.primary_window),
    secondary: windowOf(body?.rate_limit?.secondary_window),
    credits: body?.credits
      ? { hasCredits: Boolean(body.credits.has_credits), unlimited: Boolean(body.credits.unlimited), balance: body.credits.balance ?? null }
      : null,
    fetchedAt: Date.now()
  }
}

/** The account's own usage snapshot. Never refreshes a token: Orca does that when the agent runs. */
export async function fetchUsage(auth, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  if (!auth?.token) return { status: 'auth', error: 'no login token', fetchedAt: Date.now() }
  const expiry = jwtExpiry(auth.token)
  if (expiry !== null && expiry <= Date.now()) {
    return { status: 'expired', error: 'login token expired; run Codex once', fetchedAt: Date.now() }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers = {
      Authorization: `Bearer ${auth.token}`,
      'User-Agent': 'orca-provider-usage'
    }
    if (auth.accountId) headers['chatgpt-account-id'] = auth.accountId
    const response = await fetchImpl(USAGE_URL, { headers, signal: controller.signal })
    if (response.status === 401 || response.status === 403) {
      return { status: 'expired', error: `HTTP ${response.status}`, fetchedAt: Date.now() }
    }
    if (response.status === 429) {
      return { status: 'rate_limited', error: 'HTTP 429', fetchedAt: Date.now() }
    }
    if (!response.ok) return { status: 'error', error: `HTTP ${response.status}`, fetchedAt: Date.now() }
    return parseUsage(await response.json())
  } catch (error) {
    const aborted = error?.name === 'AbortError'
    return { status: 'error', error: aborted ? 'timeout' : String(error?.message ?? error), fetchedAt: Date.now() }
  } finally {
    clearTimeout(timer)
  }
}

export function cliCandidates(env = process.env, home = homedir()) {
  const list = [env.ORCA_CLI]
  if (process.platform === 'darwin') {
    list.push('/Applications/Orca.app/Contents/Resources/bin/orca', join(home, 'Applications/Orca.app/Contents/Resources/bin/orca'))
  }
  list.push(
    join(home, '.config', 'orca', 'linux-orca-cli-shim', 'orca'),
    '/usr/local/bin/orca',
    '/usr/bin/orca-ide',
    'orca'
  )
  return list.filter(Boolean)
}

export function resolveCli(env = process.env, home = homedir()) {
  for (const candidate of cliCandidates(env, home)) {
    if (candidate === 'orca') return candidate
    if (existsSync(candidate)) return candidate
  }
  return 'orca'
}

/** Switches the account new agent launches use. Returns when the CLI has written the choice. */
export function selectAccount({ provider, accountId, cli = resolveCli(), timeoutMs = 25000 }) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const child = spawn(cli, ['account', 'select', '--agent', provider, '--account', accountId, '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env
    })
    const timer = setTimeout(() => {
      child.kill()
      finish({ ok: false, error: 'orca account select timed out' })
    }, timeoutMs)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', (error) => finish({ ok: false, error: error.message }))
    child.on('close', (code) => {
      if (code !== 0) {
        const detail = (stderr.trim() || stdout.trim()).slice(0, 300)
        return finish({ ok: false, error: detail || `orca exited ${code}` })
      }
      try {
        const parsed = JSON.parse(stdout)
        if (parsed.ok === false) return finish({ ok: false, error: parsed.error?.message ?? 'refused' })
        finish({ ok: true })
      } catch {
        finish({ ok: false, error: 'unexpected orca output' })
      }
    })
  })
}
