# Provider Usage

An Orca plugin: every provider you run, and what its sessions spent.

![Provider Usage: the Usage view and the Accounts view](images/screenshot-both.png)

Every managed provider account Orca knows, and what its sessions spent. Two views:

- **Usage** — a 7d / 30d / 90d / all range over each account's own session records: tokens and
  sessions, the daily shape, and the share that went to each harness, model and project.
- **Accounts** — every account with its rate-limit windows and reset times, and one press to make
  another the account new agents launch on.

- **Every provider, from its own store.** Accounts come from Orca's settings, so Codex, Claude,
  OpenCode, Devin and Antigravity all appear; a provider with no rate-limit endpoint still shows its
  account, marked with the reason. Each harness carries the vendor's own mark (`assets/marks/`),
  monochrome marks shipped in both inks so they read on either theme.

  | Provider | Where its tokens come from |
  |---|---|
  | Codex | `state_5.sqlite` in each managed home: one row per thread, `tokens_used` |
  | Claude | `~/.claude/projects/**/*.jsonl`: assistant lines, one message counted once by id |
  | OpenCode | `~/.local/share/opencode/opencode.db`: the `session` row's token columns |

  OpenCode and Claude sign in through their own CLI, so they have no Orca account to switch; they
  appear once as **This machine**. Devin and Antigravity keep nothing local this panel can read, so
  their accounts show with usage marked unsupported rather than a made-up figure.
- **Remembers where you were.** The view, the range and the account filter are persisted atoms, so
  reopening the panel lands on the same place instead of the default.
- **Bounded on purpose.** The worker slices the history once per poll into the four ranges and caps
  each ranking at six entries, so switching a range or a view never asks the worker again. The chart
  sums days into at most fourteen bars, because a 300px sidebar cannot draw ninety; the tokens are
  added, never averaged, so the bars still total what the range spent. Every row wraps or truncates
  instead of running past the panel edge.
- **Realtime, never a manual refresh.** The worker starts polling when the plugin is enabled — not
  when a panel asks — and its timer never stops, so every account's usage and reset times move on
  their own while the panel is closed. One snapshot per poll goes to every open panel and the status
  bar; countdowns and the "live / Ns ago" badge redraw every second from that snapshot. A refusal
  (429, expired login, timeout) holds back only the account it happened to, so one bad login cannot
  freeze the other readings. `orca plugin logs` prints a heartbeat line a minute as proof it is
  alive.
- **Status bar.** The item shows the active account's short window, names the emptiest alternative
  once the active one passes 70 %, and its tooltip lists every account plus the token total.
- **Switch, and the restart it implies.** `accounts.select` runs `orca account select`. Orca binds an
  account when a session starts, so a session already running keeps the old one. Like Orca's own
  switcher, the panel asks before it moves: when live sessions of that harness exist in the focused
  workspace (`agents.list`, filtered to the provider), it names the count and offers *Switch anyway*
  or *Keep the current one*. After the switch it says which status-bar control restarts them
  (Orca's own *Restart Session* / *Restart N Sessions*), because the plugin API has no call that can
  restart a session itself. With none running it switches straight away. Needs `agent:read` and
  `notifications:show`.

A right-sidebar panel (`src/panel.tsx`) and the plugin's own worker (`src/worker.ts`). The panel asks
with `plugin.request`, the worker answers with `orca.panels.handle` and tells every open panel with
`orca.panels.post`; `src/protocol.ts` types both sides. Orca transpiles both files when they load, so
there is no build step: save and the panel or worker reloads (a worker reload drops its in-memory
cache, which only costs one refetch).
`orca plugin test .` runs `src/panel.test.tsx` and `src/worker.test.ts` in Node with `orca/testing`,
and `orca plugin check .` renders the panel with the worker in each `src/panel.check.ts` scenario;
`npx tsc -p .` type-checks against the typings `orca plugin types .` writes to `.orca/types/`.

Token totals are read from each account's own `state_5.sqlite` (`threads.tokens_used`), so they
cover what that account's sessions spent. A session two managed homes both hold counts once. There
is no per-window split: one row carries one running total and one timestamp, so a long session would
dump its whole history into whichever window it last touched.

Harness marks in `assets/marks/` come from the LobeHub icon set (`@lobehub/icons-static-svg`, MIT)
and are trimmed, then padded back to one square canvas so every vendor's mark fills the same optical
box. They are drawn inside a fixed, non-shrinking box, so a long account name truncates instead of
squeezing the logo.

## Install

From the catalog once published, or straight from this repository:

```sh
orca plugin install syharipf/provider-usage
```

Orca prints a fingerprint and the exact `--approve` command the first time, because the plugin runs
its own worker code with your user's access to this machine. It reads local files only: nothing is
uploaded.

## Develop

```sh
orca plugin validate .
orca plugin dev watch .    # loads this folder into Orca and prints its logs and reloads; Ctrl-C unloads it
```

Orca names the publisher after where the plugin is installed from: the GitHub or GitLab owner of
its repository, or `local` for a folder. See
https://github.com/stablyai/orca/blob/main/docs/reference/plugin-authoring.md.
