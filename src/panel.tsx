// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  EmptyState,
  env,
  Grid,
  Heading,
  host,
  IconButton,
  Image,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Stack,
  Tab,
  Tabs,
  Text,
  type PanelContext,
  type Tone
} from 'orca'
import { emptySlices, type Account, type Bucket, type Day, type RangeKey, type Snapshot, type Slice, type Usage, type UsageWindow } from './protocol'

const snapshot = atom<Snapshot | null>(null)
const error = atom<string | null>(null)
const busy = atom<string | null>(null)
const now = atom(Date.now())
const view = atom<'usage' | 'accounts'>('panel-view', 'usage', { persist: 'storage' })
const range = atom<RangeKey>('panel-range', '7d', { persist: 'storage' })
const filter = atom('account-filter', 'all', { persist: 'storage' })
/**
 * What the last switch changed, so the panel can say the one thing Orca does not: a session that is
 * already running keeps the account it launched with, because Orca binds an account at launch.
 */
const switched = atom<{ name: string; running: number } | null>(null)
/**
 * A switch waiting on the person because sessions of that harness are still running. Orca asks this
 * before it moves an account; a plugin cannot restart a session (the host API has no such call), so
 * the honest thing is to ask first and then point at the control that can.
 */
const pending = atom<{ account: Account; running: number } | null>(null)

/**
 * The vendor's own mark per harness, keyed by the provider id Orca reports. Marks that are
 * monochrome by design ship in both inks, so the logo stays legible on either theme. A provider
 * with no mark still shows: its name becomes the label and a monogram tile stands in.
 */
type Mark = { label: string; logo: string | { dark: string; light: string } | null; tone: Tone }

const HARNESS: Record<string, Mark> = {
  codex: { label: 'Codex', logo: 'assets/marks/codex.png', tone: 'accent' },
  claude: { label: 'Claude', logo: 'assets/marks/claude.png', tone: 'warning' },
  opencode: {
    label: 'OpenCode',
    logo: { dark: 'assets/marks/opencode-dark.png', light: 'assets/marks/opencode-light.png' },
    tone: 'success'
  },
  devin: { label: 'Devin', logo: 'assets/marks/devin.png', tone: 'neutral' },
  antigravity: { label: 'Antigravity', logo: 'assets/marks/antigravity.png', tone: 'accent' },
  agy: { label: 'Antigravity', logo: 'assets/marks/antigravity.png', tone: 'accent' }
}

/** Tones cycled for anything a provider has no mark for, so a series never falls back to grey. */
const SERIES: Tone[] = ['accent', 'success', 'warning', 'danger', 'neutral']

function logoOf(mark: Mark | undefined): string | null {
  if (!mark?.logo) return null
  if (typeof mark.logo === 'string') return mark.logo
  return env.theme.colorScheme === 'light' ? mark.logo.light : mark.logo.dark
}

function labelOf(provider: string): string {
  return HARNESS[provider]?.label ?? provider
}

function toneOfProvider(provider: string, providers: string[]): Tone {
  const known = HARNESS[provider]?.tone
  if (known) return known
  return SERIES[providers.indexOf(provider) % SERIES.length]
}

function windowLabel(seconds: number): string {
  if (!seconds) return 'usage'
  if (seconds % 86_400 === 0) return `${seconds / 86_400}d`
  if (seconds % 3_600 === 0) return `${seconds / 3_600}h`
  return `${Math.round(seconds / 60)}m`
}

/** A duration a person reads at a glance: 4h 57m, 2d 8h, 12m, 30s. */
function span(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h ${Math.floor((seconds % 3_600) / 60)}m`
  return `${Math.floor(seconds / 86_400)}d ${Math.floor((seconds % 86_400) / 3_600)}h`
}

/** The wall-clock moment a window comes back, with the date only when it is not today. */
function clock(at: number): string {
  const date = new Date(at)
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return at - read(now) > 86_400_000 ? `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}` : time
}

/** `2026-12-14` as `Dec 14`, without re-parsing it through a time zone. */
function dayLabel(day: string): string {
  const [year, month, date] = day.split('-').map(Number)
  return new Date(year, month - 1, date).toLocaleDateString([], { month: 'short', day: 'numeric' })
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`
}

function compact(count: number): string {
  if (count >= 1e9) return `${(count / 1e9).toFixed(1)}B`
  if (count >= 1e6) return `${(count / 1e6).toFixed(1)}M`
  if (count >= 1e3) return `${Math.round(count / 1e3)}k`
  return String(count)
}

function percentOf(window: UsageWindow | null): number {
  return Math.round(window?.usedPercent ?? 0)
}

function toneOf(percent: number): Tone {
  return percent >= 90 ? 'danger' : percent >= 70 ? 'warning' : 'success'
}

/** Spent means the account cannot start work right now, not merely that it is close. */
function isSpent(account: Account): boolean {
  const usage = account.usage
  if (usage?.status !== 'ok') return false
  return usage.limitReached || percentOf(usage.primary) >= 100
}

function nameOf(account: Account): string {
  return account.label || account.email || account.id.slice(0, 8)
}

function headroom(account: Account): number {
  const usage = account.usage
  if (usage?.status !== 'ok') return -1
  return 100 - Math.max(percentOf(usage.primary), percentOf(usage.secondary))
}

function share(tokens: number, total: number): number {
  return total > 0 ? Math.round((tokens / total) * 100) : 0
}

/** The mark box every harness shares. A logo is trimmed and padded to one square canvas on disk, so
 *  every vendor's mark fills the same optical box; the monogram fallback occupies that same box, and
 *  the box never shrinks, so a long account name truncates instead of squeezing the mark. */
const MARK_PX = 40

function ProviderMark({ provider }: { provider: string }) {
  const mark = HARNESS[provider]
  const logo = logoOf(mark)
  return (
    <Box width={MARK_PX} height={MARK_PX} align="center" justify="center" shrink={false}>
      {logo ? (
        <Image src={logo} alt="" size="xs" fit="contain" />
      ) : (
        <Box background="muted" radius="sm" width={MARK_PX} height={MARK_PX} align="center" justify="center">
          <Text size="xs" weight="semibold">
            {(mark?.label ?? provider).slice(0, 2).toUpperCase()}
          </Text>
        </Box>
      )}
    </Box>
  )
}

/** A figure with its caption above and its note below, the shape every tile in the panel shares. */
function Stat({ label, value, note, tone }: { label: string; value: string; note?: string; tone?: Tone }) {
  return (
    <Box background="muted" radius="md" padding="sm">
      <Stack gap="none">
        <Text muted size="xs" truncate>
          {label}
        </Text>
        <Text size="md" weight="semibold" truncate tone={tone}>
          {value}
        </Text>
        {note ? (
          <Text muted size="xs" truncate>
            {note}
          </Text>
        ) : null}
      </Stack>
    </Box>
  )
}

/** A bar sized against the largest value in its chart; `height` is pixels, so it needs no axis. */
function Bar({ value, max, tone, height }: { value: number; max: number; tone: Tone; height: number }) {
  const filled = max > 0 && value > 0 ? Math.max(2, Math.round((value / max) * height)) : 0
  return (
    <Box grow minWidth={0} maxWidth={24} align="end" justify="end" height={height}>
      {filled > 0 ? <Box background={tone} height={filled} width="100%" /> : null}
    </Box>
  )
}

/**
 * Days as the chart can actually draw them. A sidebar is about 300px wide, so 90 bars would be
 * thinner than a pixel: past a dozen they are summed into equal buckets and the bucket's first day
 * labels it. The numbers are added, never averaged, so the chart still totals what the range spent.
 */
export function chartDays(days: Day[], maxBars: number): Day[] {
  if (days.length <= maxBars) return days
  const size = Math.ceil(days.length / maxBars)
  const out: Day[] = []
  for (let index = 0; index < days.length; index += size) {
    const group = days.slice(index, index + size)
    out.push({
      day: group[0].day,
      tokens: group.reduce((sum, day) => sum + day.tokens, 0),
      sessions: group.reduce((sum, day) => sum + day.sessions, 0)
    })
  }
  return out
}

/** A horizontal share bar: a track, and the part of it this entry holds. */
function ShareBar({ percent, tone }: { percent: number; tone: Tone }) {
  return (
    <Box height={6} radius="full" background="muted" width="100%">
      <Box background={tone} radius="full" height={6} width={`${Math.max(percent, 2)}%`} />
    </Box>
  )
}

/** The daily bars. Labels only at the ends, so a narrow sidebar does not turn into a calendar. */
function DailyChart({ days }: { days: Day[] }) {
  const chart = chartDays(days, 14)
  const max = Math.max(...chart.map((day) => day.tokens), 0)
  if (chart.length === 0) {
    return (
      <Text muted size="xs">
        Nothing recorded yet.
      </Text>
    )
  }
  return (
    <Stack gap="xs">
      <Box direction="row" gap="xs" align="end" height={72}>
        {chart.map((day) => (
          <Bar key={day.day} value={day.tokens} max={max} tone="accent" height={72} />
        ))}
      </Box>
      <Row justify="between" gap="xs" wrap>
        <Text muted size="xs">
          {dayLabel(chart[0].day)}
        </Text>
        <Text muted size="xs" truncate>
          peak {compact(max)}
        </Text>
        <Text muted size="xs">
          {dayLabel(chart[chart.length - 1].day)}
        </Text>
      </Row>
    </Stack>
  )
}

/** A ranking: rank, name, share bar, tokens. One row per model, project or harness. */
function RankRow({
  index,
  entry,
  total,
  tone,
  note
}: {
  index: number
  entry: Bucket
  total: number
  tone: Tone
  note?: string
}) {
  const percent = share(entry.tokens, total)
  return (
    <Stack gap="xs">
      <Row justify="between" align="center" gap="sm">
        <Row gap="sm" align="center">
          <Text muted size="xs">
            {index + 1}
          </Text>
          <Box grow minWidth={0}>
            <Text size="sm" truncate>
              {entry.key}
            </Text>
          </Box>
        </Row>
        <Box direction="row" gap="sm" align="center" shrink={false}>
          <Text muted size="xs">
            {percent}%
          </Text>
          <Text size="xs" weight="medium">
            {compact(entry.tokens)}
          </Text>
        </Box>
      </Row>
      <ShareBar percent={percent} tone={tone} />
      {note ? (
        <Text muted size="xs" truncate>
          {note}
        </Text>
      ) : null}
    </Stack>
  )
}

/** The banner: the range's total and who new sessions launch on. The daily shape is its own card. */
function Hero({ state, slice }: { state: Snapshot | null; slice: Slice }) {
  const accounts = state?.accounts ?? []
  const active = accounts.find((account) => account.active)
  const usage = active?.usage
  const tightest = usage?.status === 'ok' ? Math.max(percentOf(usage.primary), percentOf(usage.secondary)) : null
  const age = state ? Math.max(0, Math.round((read(now) - state.at) / 1000)) : null
  const live = age !== null && age <= (state?.refreshSeconds ?? 5) * 2
  return (
    <Box background="accent" radius="lg" padding="md" border>
      <Stack gap="sm">
        <Row justify="between" align="start" gap="sm" wrap>
          <Box grow minWidth={0}>
            <Text size="sm" weight="semibold" truncate>
              Provider Usage
            </Text>
            <Text muted size="xs" truncate>
              {state ? (
                <>
                  Updated <RelativeTime at={state.at} /> · every {state.refreshSeconds}s
                </>
              ) : (
                'Reading accounts…'
              )}
            </Text>
          </Box>
          <Row gap="xs" align="center">
            <Badge tone={live ? 'success' : 'neutral'}>{live ? 'live' : 'stale'}</Badge>
            <IconButton
              icon="refresh"
              label="Refresh usage"
              tooltip="Read every account now"
              size="sm"
              onPress={() => void refresh(true)}
            />
          </Row>
        </Row>
        <Row gap="sm" align="end" wrap>
          <Heading level={1}>{compact(slice.tokens)}</Heading>
          <Text muted size="xs" truncate>
            tokens · {plural(slice.sessions, 'session')}
          </Text>
        </Row>
        <Separator />
        <Row justify="between" align="center" gap="sm" wrap>
          <Box direction="row" gap="sm" align="center" grow minWidth={0}>
            {active ? <ProviderMark provider={active.provider} /> : null}
            <Box grow minWidth={0}>
              <Stack gap="none">
                <Text size="sm" weight="semibold" truncate>
                  {active ? nameOf(active) : 'No account in use'}
                </Text>
                <Text muted size="xs" truncate>
                  {active
                    ? tightest !== null
                      ? `${tightest}% of tightest window`
                      : usage && usage.status !== 'ok'
                        ? usage.error
                        : labelOf(active.provider)
                    : 'Add one in Orca’s account switcher'}
                </Text>
              </Stack>
            </Box>
          </Box>
          {active ? <SwitchButton account={active} /> : null}
        </Row>
      </Stack>
    </Box>
  )
}

function UsageRow({ window }: { window: UsageWindow }) {
  const percent = percentOf(window)
  const reset = window.resetAt
  return (
    <Stack gap="xs">
      <Row justify="between" align="center">
        <Text size="xs" weight="medium">
          {windowLabel(window.windowSeconds)} window
        </Text>
        <Text size="xs" weight="semibold" tone={toneOf(percent)}>
          {percent}%
        </Text>
      </Row>
      <Progress label={`${windowLabel(window.windowSeconds)} window`} labelHidden value={percent} />
      <Row justify="between">
        <Text muted size="xs">
          {reset ? `resets in ${span(reset - read(now))}` : 'reset unknown'}
        </Text>
        {reset ? (
          <Text muted size="xs">
            {clock(reset)}
          </Text>
        ) : null}
      </Row>
    </Stack>
  )
}

function UsageBody({ usage }: { usage: Usage | null }) {
  if (!usage) {
    return (
      <Text muted size="xs">
        Waiting for the first reading.
      </Text>
    )
  }
  if (usage.status !== 'ok') {
    const warn = usage.status === 'expired' || usage.status === 'auth'
    return (
      <Text tone={warn ? 'warning' : 'danger'} size="xs">
        {usage.error}
      </Text>
    )
  }
  const windows = [usage.primary, usage.secondary].filter((window): window is UsageWindow => Boolean(window))
  return (
    <Stack gap="sm">
      {windows.length ? (
        windows.map((window) => <UsageRow key={window.windowSeconds} window={window} />)
      ) : (
        <Text muted size="xs">
          No rate-limit window reported.
        </Text>
      )}
      {usage.credits?.hasCredits ? (
        <Text muted size="xs">
          Credits: {usage.credits.balance ?? '0'}
        </Text>
      ) : null}
    </Stack>
  )
}

/**
 * Live sessions of this harness in the focused workspace: they keep the account they launched with
 * until they are restarted. `-1` when the list cannot be read, so the notice speaks in general terms.
 */
async function runningSessions(provider: string): Promise<number> {
  try {
    const { agents } = await host.call('agents.list')
    return agents.filter(
      (agent) =>
        (agent.agent ?? '').toLowerCase() === provider.toLowerCase() &&
        (agent.state === 'working' || agent.state === 'blocked' || agent.state === 'waiting')
    ).length
  } catch {
    return -1
  }
}

/** Asks first when sessions would be left behind, then switches. */
async function requestSwitch(account: Account): Promise<void> {
  if (read(busy) !== null) return
  set(busy, account.id)
  const running = await runningSessions(account.provider)
  set(busy, null)
  if (running > 0) {
    set(pending, { account, running })
    return
  }
  await switchTo(account)
}

async function switchTo(account: Account): Promise<void> {
  set(pending, null)
  set(busy, account.id)
  set(error, null)
  try {
    const result = await plugin.request('accounts.select', { provider: account.provider, accountId: account.id })
    if (!result.ok) {
      set(error, result.error ?? 'the switch was refused')
      return
    }
    const [running, fresh] = await Promise.all([
      runningSessions(account.provider),
      plugin.request('accounts.read', { force: true })
    ])
    set(snapshot, fresh)
    const name = nameOf(account)
    set(switched, { name, running })
    // A desktop notification too: the panel may be behind the window the person is working in.
    void host
      .call('notifications.show', {
        title: `Now launching agents on ${name}`,
        body:
          running > 0
            ? `${running} session${running === 1 ? ' is' : 's are'} still on the old account. Orca's status bar offers Restart ${
                running === 1 ? 'Session' : `${running} Sessions`
              } to move ${running === 1 ? 'it' : 'them'} over.`
            : 'Sessions already running keep the account they started with. Start a new one to use this account.'
      })
      .catch(() => {})
  } catch (cause) {
    set(error, String((cause as Error)?.message ?? cause))
  } finally {
    set(busy, null)
  }
}

function SwitchButton({ account, label }: { account: Account; label?: string }) {
  const pending = read(busy) === account.id
  return (
    <Button
      size="xs"
      variant={account.active ? 'outline' : 'solid'}
      icon={account.active ? 'check' : 'agent'}
      disabled={account.active || pending || read(busy) !== null}
      tooltip="New agent launches on this host use this account"
      onPress={() => void requestSwitch(account)}
    >
      {account.active ? 'In use' : pending ? 'Switching…' : (label ?? 'Switch')}
    </Button>
  )
}

function AccountCard({ account }: { account: Account }) {
  const mark = HARNESS[account.provider]
  const name = nameOf(account)
  const email = account.email && account.email !== name ? account.email : null
  const plan = account.usage?.status === 'ok' ? account.usage.plan : null
  const tokens = account.tokens
  const spent = isSpent(account)
  return (
    <Box background="card" border={spent ? 'danger' : true} radius="md" padding="md">
      <Stack gap="sm">
        <Row gap="sm" align="start">
          <ProviderMark provider={account.provider} />
          <Box grow minWidth={0}>
            <Stack gap="none">
              <Text weight="semibold" truncate>
                {name}
              </Text>
              <Text muted size="xs" truncate>
                {email ?? mark?.label ?? account.provider}
              </Text>
              <Row gap="xs" align="center" wrap>
                {account.active ? <Badge tone="success">Active</Badge> : null}
                {spent ? <Badge tone="danger">Spent</Badge> : null}
                {plan ? <Badge tone="accent">{plan}</Badge> : null}
              </Row>
            </Stack>
          </Box>
        </Row>
        <UsageBody usage={account.usage} />
        <Separator />
        <Row justify="between" align="center" gap="sm" wrap>
          <Box grow minWidth={0}>
            <Text muted size="xs" truncate>
              {tokens
                ? `${compact(tokens.total)} tokens · ${tokens.sessions} sessions`
                : account.shared
                  ? 'Sessions counted under another account'
                  : 'No local token record'}
            </Text>
            {account.shared && tokens ? (
              <Text muted size="xs" truncate>
                the rest is counted under another account
              </Text>
            ) : null}
          </Box>
          {account.local ? (
            <Text muted size="xs">
              signed in by its own CLI
            </Text>
          ) : (
            <SwitchButton account={account} />
          )}
        </Row>
      </Stack>
    </Box>
  )
}

/** Names where the work can go when the account in use has nothing left. */
function SpentCallout({ state }: { state: Snapshot }) {
  if (!state.maxed) return null
  const active = state.accounts.find((account) => account.active)
  const alternative = state.accounts
    .filter((account) => !account.active && account.usage?.status === 'ok' && !isSpent(account))
    .sort((a, b) => headroom(b) - headroom(a))[0]
  return (
    <Callout
      tone="warning"
      title={
        active && isSpent(active)
          ? `${nameOf(active)} is spent`
          : `${state.maxed} of ${state.accounts.length} accounts spent`
      }
    >
      <Stack gap="sm">
        <Text size="xs">
          {alternative
            ? `${nameOf(alternative)} has the most room left: ${headroom(alternative)}% of its window free.`
            : 'Every account is at its limit. Nothing to switch to until a window resets.'}
        </Text>
        {alternative ? <SwitchButton account={alternative} label="Switch to it" /> : null}
      </Stack>
    </Callout>
  )
}

/** The tightest window any account is running, and when it comes back. */
function nextReset(accounts: Account[]): { at: number; percent: number } | null {
  let soonest: { at: number; percent: number } | null = null
  for (const account of accounts) {
    const usage = account.usage
    if (usage?.status !== 'ok') continue
    for (const window of [usage.primary, usage.secondary]) {
      if (!window?.resetAt) continue
      if (!soonest || window.resetAt < soonest.at) soonest = { at: window.resetAt, percent: percentOf(window) }
    }
  }
  return soonest
}

async function refresh(force: boolean): Promise<void> {
  try {
    set(snapshot, await plugin.request('accounts.read', { force }))
    set(error, null)
  } catch (cause) {
    set(error, String((cause as Error)?.message ?? cause))
  }
}

/** Runs once before the first render; what it pushes to `subscriptions` ends with the panel. */
export function setup(ctx: PanelContext): () => void {
  ctx.subscriptions.push(plugin.on('accounts.state', (payload) => set(snapshot, payload)))
  void refresh(false)
  // Countdowns and the "updated Ns ago" line are recomputed every second; the fetch itself follows
  // the refresh setting, and stops while the panel is hidden.
  const tick = setInterval(() => {
    if (!read(ctx.visible)) return
    set(now, Date.now())
  }, 1000)
  // Coming back into view is when the reading is most likely stale: fetch at once.
  let wasVisible = read(ctx.visible)
  const watch = setInterval(() => {
    const visible = read(ctx.visible)
    if (visible && !wasVisible) void refresh(false)
    wasVisible = visible
  }, 500)
  // Neither timer may keep a process alive on its own (a closed panel clears them; a test run
  // should not have to wait for them).
  for (const timer of [tick, watch]) (timer as unknown as { unref?: () => void }).unref?.()
  return () => {
    clearInterval(tick)
    clearInterval(watch)
  }
}

const RANGES: { value: RangeKey; label: string }[] = [
  { value: '7d', label: '7d' },
  { value: '30d', label: '30d' },
  { value: '90d', label: '90d' },
  { value: 'all', label: 'All' }
]

const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'available', label: 'Available' },
  { value: 'spent', label: 'Spent' }
] as const

/** The usage view: totals, the daily shape, and what the tokens went on. */
function UsageView({ state, slice }: { state: Snapshot | null; slice: Slice }) {
  const providers = slice.providers
  const providerNames = providers.map((entry) => entry.key)
  const top = slice.models[0]
  return (
    <Stack gap="md">
      <Grid columns={2} gap="sm">
        <Stat label="tokens" value={compact(slice.tokens)} note={`${compact(slice.tokens / Math.max(1, slice.sessions))} per session`} />
        <Stat label="sessions" value={String(slice.sessions)} note={plural(slice.days.filter((day) => day.tokens > 0).length, 'active day')} />
        <Stat label="models" value={String(slice.models.length)} note={top ? `${top.key} leads` : 'none recorded'} />
        <Stat label="projects" value={String(slice.projects.length)} note={slice.projects[0]?.key ?? 'none recorded'} />
      </Grid>

      <Card title="Daily tokens" description="Each session counted on the day it last ran.">
        <DailyChart days={slice.days} />
      </Card>

      <Card title="By harness" description="Share of the tokens in this range.">
        <Stack gap="sm">
          {providers.length ? (
            providers.map((entry) => (
              <RankRow
                key={entry.key}
                index={providerNames.indexOf(entry.key)}
                entry={{ ...entry, key: labelOf(entry.key) }}
                total={slice.tokens}
                tone={toneOfProvider(entry.key, providerNames)}
                note={plural(entry.sessions, 'session')}
              />
            ))
          ) : (
            <Text muted size="xs">
              No sessions in this range.
            </Text>
          )}
        </Stack>
      </Card>

      <Card title="Models" description="Largest first, in this range.">
        <Stack gap="sm">
          {slice.models.length ? (
            slice.models.map((entry, index) => (
              <RankRow
                key={entry.key}
                index={index}
                entry={entry}
                total={slice.tokens}
                tone="accent"
                note={plural(entry.sessions, 'session')}
              />
            ))
          ) : (
            <Text muted size="xs">
              No model recorded for these sessions.
            </Text>
          )}
        </Stack>
      </Card>

      <Card title="Projects" description="The folder each session ran in.">
        <Stack gap="sm">
          {slice.projects.length ? (
            slice.projects.map((entry, index) => (
              <RankRow
                key={entry.key}
                index={index}
                entry={entry}
                total={slice.tokens}
                tone="success"
                note={plural(entry.sessions, 'session')}
              />
            ))
          ) : (
            <Text muted size="xs">
              No project recorded for these sessions.
            </Text>
          )}
        </Stack>
      </Card>

      <Text muted size="xs">
        Read from each managed account's own session records on this machine. Nothing is sent
        anywhere. A session that two accounts hold counts once.
      </Text>
    </Stack>
  )
}

/** The accounts view: every account, its windows, and the press that makes it the one in use. */
function AccountsView({ state }: { state: Snapshot | null }) {
  const accounts = [...(state?.accounts ?? [])].sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1
    if (isSpent(a) !== isSpent(b)) return isSpent(a) ? 1 : -1
    return headroom(b) - headroom(a)
  })
  const chosen = read(filter)
  const shown = accounts.filter((account) => {
    if (chosen === 'active') return account.active
    if (chosen === 'spent') return isSpent(account)
    if (chosen === 'available') return account.usage?.status === 'ok' && !isSpent(account)
    return true
  })
  const count = (predicate: (account: Account) => boolean) => String(accounts.filter(predicate).length)
  const reset = nextReset(accounts)
  const available = accounts.filter((account) => account.usage?.status === 'ok' && !isSpent(account))
  const harnesses = new Set(accounts.map((account) => account.provider)).size

  return (
    <Stack gap="md">
      {accounts.length ? (
        <Grid columns={2} gap="sm">
          <Stat label="accounts" value={String(accounts.length)} note={plural(harnesses, 'harness', 'harnesses')} />
          <Stat
            label="available"
            value={String(available.length)}
            note={accounts.find((account) => account.active) ? 'with room left' : 'nothing in use'}
            tone={available.length ? 'success' : 'danger'}
          />
          <Stat
            label="spent"
            value={state?.maxed ? String(state.maxed) : 'none'}
            note={state?.maxed ? 'switch accounts' : 'all have room'}
            tone={state?.maxed ? 'danger' : 'success'}
          />
          <Stat
            label="next reset"
            value={reset ? span(reset.at - read(now)) : '—'}
            note={reset ? `at ${clock(reset.at)}` : 'no window reported'}
          />
        </Grid>
      ) : null}

      {state ? <SpentCallout state={state} /> : null}

      {accounts.length ? (
        <Select
          label="Which accounts"
          labelHidden
          value={chosen}
          options={FILTERS.map((entry) => ({
            value: entry.value,
            label:
              entry.value === 'all'
                ? `${entry.label} (${accounts.length})`
                : entry.value === 'active'
                  ? `${entry.label} (${count((account) => account.active)})`
                  : entry.value === 'spent'
                    ? `${entry.label} (${count(isSpent)})`
                    : `${entry.label} (${count((account) => account.usage?.status === 'ok' && !isSpent(account))})`
          }))}
          onChange={(value) => set(filter, value)}
        />
      ) : null}

      {accounts.length === 0 && state ? (
        <EmptyState
          title="No managed accounts"
          description="Add an account in Orca's account switcher first."
          icon="agent"
        />
      ) : null}
      {accounts.length > 0 && shown.length === 0 ? (
        <Text muted size="xs">
          No account matches this view.
        </Text>
      ) : null}

      {shown.map((account) => (
        <AccountCard account={account} />
      ))}

      <Text muted size="xs">
        Usage comes from each provider's own rate-limit endpoint; nothing is sent anywhere. Switching
        changes the account new agent launches use — terminals already running keep theirs.
      </Text>
    </Stack>
  )
}

export default function Panel() {
  const state = read(snapshot)
  const message = read(error)
  const notice = read(switched)
  const waiting = read(pending)
  const tab = read(view)
  const slice = state?.slices[read(range)] ?? emptySlices()[read(range)]

  return (
    <Stack gap="md">
      <Hero state={state} slice={slice} />

      {waiting ? (
        <Callout
          tone="warning"
          title={`${waiting.running} ${waiting.running === 1 ? 'session is' : 'sessions are'} still on the current account`}
        >
          <Stack gap="sm">
            <Text size="xs">
              {labelOf(waiting.account.provider)} binds an account when a session starts, so switching
              now leaves {waiting.running === 1 ? 'that session' : 'those sessions'} on the account they
              already hold. Restart {waiting.running === 1 ? 'it' : 'them'} afterwards from Orca's status
              bar to move {waiting.running === 1 ? 'it' : 'them'} over.
            </Text>
            <Row gap="sm" wrap>
              <Button
                size="xs"
                variant="solid"
                icon="check"
                disabled={read(busy) !== null}
                onPress={() => void switchTo(waiting.account)}
              >
                Switch to {nameOf(waiting.account)}
              </Button>
              <Button size="xs" variant="outline" disabled={read(busy) !== null} onPress={() => set(pending, null)}>
                Keep the current one
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {notice ? (
        <Callout tone="accent" title={`Switched to ${notice.name}`}>
          <Stack gap="sm">
            <Text size="xs">
              {notice.running > 0
                ? `${notice.running} ${notice.running === 1 ? 'session is' : 'sessions are'} still on the old account. Restart ${
                    notice.running === 1 ? 'it' : 'them'
                  } from Orca's status bar — Restart ${
                    notice.running === 1 ? 'Session' : `${notice.running} Sessions`
                  } — to continue on this account. New sessions already use it.`
                : notice.running === 0
                  ? 'No session of this harness is running here, so the next one you start uses this account.'
                  : 'Sessions already running keep the account they started with. Orca\'s status bar restarts them; new ones use this account.'}
            </Text>
            <Button size="xs" variant="outline" icon="check" onPress={() => set(switched, null)}>
              Got it
            </Button>
          </Stack>
        </Callout>
      ) : null}

      {message ? (
        <Callout tone="danger" title="Could not read accounts">
          {message}
        </Callout>
      ) : null}
      {state?.error ? (
        <Callout tone="warning" title="Orca settings">
          {state.error}
        </Callout>
      ) : null}

      <Tabs label="Which view" value={tab} onChange={(value) => set(view, value as 'usage' | 'accounts')}>
        <Tab value="usage" label="Usage" />
        <Tab value="accounts" label="Accounts" />
      </Tabs>

      {tab === 'usage' ? (
        <>
          <Tabs label="Which range" value={read(range)} onChange={(value) => set(range, value as RangeKey)}>
            {RANGES.map((entry) => (
              <Tab key={entry.value} value={entry.value} label={entry.label} />
            ))}
          </Tabs>
          <UsageView state={state} slice={slice} />
        </>
      ) : (
        <AccountsView state={state} />
      )}
    </Stack>
  )
}
