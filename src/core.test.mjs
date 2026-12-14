// Runs the reader against a throwaway Orca profile and a fake fetch: no network, no real account.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  accountsFromSettings,
  fetchUsage,
  jwtExpiry,
  parseUsage,
  readClaudeThreads,
  readOpencodeThreads,
  profileDbPath,
  readSettings,
  readThreads
} from './core.mjs'

const jwt = (payload) => `x.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.y`

test('reads accounts and the active selection from Orca settings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'provider-usage-'))
  try {
    await mkdir(join(dir, 'profiles', 'local-default'), { recursive: true })
    const db = new DatabaseSync(profileDbPath(dir))
    db.exec('create table profile_state_documents (domain text primary key, payload text not null)')
    const payload = JSON.stringify({
      codexManagedAccounts: [
        { id: 'a1', email: 'one@example.com', workspaceLabel: 'Personal (Plus)', managedHomePath: '/h/a1', managedHomeRuntime: 'host' }
      ],
      activeCodexManagedAccountId: 'a1',
      claudeManagedAccounts: [],
      activeClaudeManagedAccountId: null
    })
    db.prepare('insert into profile_state_documents (domain, payload) values (?, ?)').run('settings', payload)
    db.close()

    const settings = await readSettings(dir)
    assert.equal(settings.activeCodexManagedAccountId, 'a1')
    const { accounts, active } = accountsFromSettings(settings)
    assert.deepEqual(active, { codex: 'a1', claude: null })
    assert.deepEqual(accounts, [
      { provider: 'codex', id: 'a1', email: 'one@example.com', label: 'Personal (Plus)', home: '/h/a1', runtime: 'host' }
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('parseUsage keeps both windows and the plan', () => {
  const usage = parseUsage({
    plan_type: 'plus',
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: { used_percent: 45.4, limit_window_seconds: 18000, reset_at: 1000 },
      secondary_window: { used_percent: 26, limit_window_seconds: 604800, reset_at: 2000 }
    }
  })
  assert.equal(usage.status, 'ok')
  assert.equal(usage.plan, 'plus')
  assert.equal(usage.primary.usedPercent, 45.4)
  assert.equal(usage.primary.resetAt, 1_000_000)
  assert.equal(usage.secondary.windowSeconds, 604800)
})

test('fetchUsage sends the account token and maps a refusal', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers })
    return new Response(JSON.stringify({ plan_type: 'plus', rate_limit: { primary_window: { used_percent: 10 } } }), { status: 200 })
  }
  const token = jwt({ exp: Math.floor(Date.now() / 1000) + 3600 })
  const usage = await fetchUsage({ token, accountId: 'acc' }, { fetchImpl })
  assert.equal(usage.status, 'ok')
  assert.equal(calls[0].headers['chatgpt-account-id'], 'acc')
  assert.equal(calls[0].headers.Authorization, `Bearer ${token}`)

  const refused = await fetchUsage({ token, accountId: 'acc' }, { fetchImpl: async () => new Response('', { status: 401 }) })
  assert.equal(refused.status, 'expired')
})

test('fetchUsage reports an expired token without a request', async () => {
  let called = false
  const token = jwt({ exp: Math.floor(Date.now() / 1000) - 60 })
  const usage = await fetchUsage(
    { token, accountId: 'acc' },
    { fetchImpl: async () => ((called = true), new Response('{}')) }
  )
  assert.equal(usage.status, 'expired')
  assert.equal(called, false)
  assert.ok(jwtExpiry(token) < Date.now())
})

test('reads the account own thread tokens, and nothing from a home without them', async () => {
  const home = await mkdtemp(join(tmpdir(), 'provider-usage-home-'))
  try {
    const db = new DatabaseSync(join(home, 'state_5.sqlite'))
    db.exec(
      'create table threads (id text primary key, tokens_used integer, updated_at integer, updated_at_ms integer, model text, cwd text)'
    )
    db.prepare('insert into threads values (?, ?, ?, ?, ?, ?)').run(
      't1', 1200, 1, 1_700_000_000_000, 'gpt-6.2-sol', '/home/you/Projects/Free Talk'
    )
    db.prepare('insert into threads values (?, ?, ?, ?, ?, ?)').run('t2', null, 2, null, null, null)
    db.close()

    const rows = await readThreads('codex', home)
    assert.deepEqual(rows, [
      { id: 't1', tokens: 1200, at: 1_700_000_000_000, model: 'gpt-6.2-sol', project: 'Free Talk' },
      { id: 't2', tokens: 0, at: 2000, model: null, project: null }
    ])
    assert.deepEqual(await readThreads('codex', join(home, 'missing')), [])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('counts a Claude session once per message, across its content blocks', async () => {
  const home = await mkdtemp(join(tmpdir(), 'provider-usage-claude-'))
  try {
    const project = join(home, 'projects', '-home-you-Projects-Free-Talk')
    await mkdir(project, { recursive: true })
    const usage = (input, output, read, write) => ({
      input_tokens: input,
      output_tokens: output,
      cache_read_input_tokens: read,
      cache_creation_input_tokens: write
    })
    const line = (id, at, tokens) =>
      JSON.stringify({
        type: 'assistant',
        sessionId: 'session-one',
        timestamp: at,
        cwd: '/home/you/Projects/Free Talk',
        message: { id, model: 'claude-sonnet-4-5', usage: tokens }
      })
    const user = JSON.stringify({ type: 'user', sessionId: 'session-one', message: { role: 'user' } })
    // The same message twice, as one line per content block, must count once.
    const body = [
      user,
      line('msg-a', '2026-12-01T10:00:00.000Z', usage(10, 100, 1000, 500)),
      line('msg-a', '2026-12-01T10:00:00.000Z', usage(10, 100, 1000, 500)),
      line('msg-b', '2026-12-02T11:00:00.000Z', usage(20, 200, 0, 0))
    ].join('\n')
    await writeFile(join(project, 'session-one.jsonl'), `${body}\n`)

    const rows = await readClaudeThreads(home)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, 'session-one')
    assert.equal(rows[0].tokens, 1610 + 220)
    assert.equal(rows[0].model, 'claude-sonnet-4-5')
    assert.equal(rows[0].project, 'Free Talk')
    assert.equal(rows[0].at, Date.parse('2026-12-02T11:00:00.000Z'))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('reads OpenCode sessions from its database, model blob and all', async () => {
  const home = await mkdtemp(join(tmpdir(), 'provider-usage-opencode-'))
  try {
    const dir = join(home, '.local', 'share', 'opencode')
    await mkdir(dir, { recursive: true })
    const db = new DatabaseSync(join(dir, 'opencode.db'))
    db.exec(`create table session (
      id text primary key, directory text, model text, time_updated integer,
      tokens_input integer, tokens_output integer, tokens_reasoning integer,
      tokens_cache_read integer, tokens_cache_write integer
    )`)
    db.prepare('insert into session values (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'ses_1',
      '/home/you/Projects/Free Talk',
      '{"id":"ag/gemini-3.8-flash","providerID":"byok"}',
      1_791_890_078_642,
      1000,
      100,
      50,
      25,
      5
    )
    db.close()

    const rows = await readOpencodeThreads(home)
    assert.equal(rows.length, 1)
    assert.deepEqual(rows[0], {
      id: 'ses_1',
      tokens: 1180,
      at: 1_791_890_078_642,
      model: 'ag/gemini-3.8-flash',
      project: 'Free Talk'
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
