# soma-work commands

## Commands

Four prefix families — each with a clear, non-overlapping purpose:

| Prefix | Scope | Persistence | Example |
|--------|-------|-------------|---------|
| `/z <topic> …` | Primary command surface (Block Kit UI where it makes sense) | User-global | `/z persona set linus` |
| `%<sub> …` | **Current session only** — override without saving | Ephemeral (reset on `new`/`renew`) | `%model opus` |
| `$<skill>` / `$<plugin>:<skill>` | **Force skill invocation** (reads `SKILL.md`, emits RPG banner at `compact` and above — at `minimal` it is not posted; recorded in the dashboard work log when the session has a conversation) | Per-message | `$z`, `$stv:new-task` |
| naked text | Bare command forms (see below) or chat / workflow dispatch | n/a | `sessions`, `new`, `fix PR 123` |

> **A skill that does not resolve**: a message that is only skill references (and their `--flags`) answers `❌ skill not found` and stops. A message that says more — a reply that quotes `$plugin:skill`, a note about a skill this host lacks — gets a `⚠️` notice and still goes to the model as written.

> **Split history (#508)**: `$` used to double as both "force skill" and "session setting". It was split — `%` took over session settings, `$` is now skill-only. Legacy `$model` / `$verbosity` / `$effort` / `$thinking` / `$thinking_summary` still work during the deprecation grace period but emit a one-line notice nudging users to `%`.

> **Dashboard composer menus (2026-11-04)**: in the dashboard's two inputs — **New task** and an open session's composer — typing `/` as the first thing lists every command you can use there, each with what it does and a typical use in grey. The new task offers every command that works without an existing session (all but the ones that act on the thread's session, such as `/compact` or `!`). A command that only answers says so in its row — its answer is posted in the Slack thread, and the dashboard says where with a link. As a new task's first message such a command is launched answer-only: it answers in the new thread and no task card is made. Admins also see the admin commands. `%` lists the session settings, and `$` at the start of any word lists every skill you can invoke, as the token that names it (`$user:…`, `$local:…`, `$<plugin>:…`). Typing filters the list; ↑↓ move, Enter or Tab picks, Esc closes. The lists come from `GET /api/dashboard/composer-menus` ([`src/conversation/composer-menus.ts`](../../../src/conversation/composer-menus.ts)); its test routes every command row's example through the production `CommandRouter`, so a row cannot name a command the bot would treat as chat. The menu itself is `@2lab.ai/ui` `<ui-composer>` `data.triggers` (0.27.0).

### `/z` — primary surface

Grammar: `/z <topic> [verb] [args...]`. See `docs/current/spec/01-slack-integration.md` for the full surface.

| Command | Description |
|---------|-------------|
| `/z help` | Show all topics |
| `/z cwd [set <path>]` | Show / set working directory |
| `/z mcp [list\|reload]` | List MCP servers / reload config |
| `/z bypass [set on\|off]` | Toggle permission bypass |
| `/z lang [set ko\|en]` | Display language for the dashboard, the Slack thread and the answers (per user, Korean by default; naked `lang ko\|en` / `language ko\|en` also accepted) |
| `/z epictasks [set on\|off]` | Allow making epics: the composer's **에픽** switch on a new task (`epic: true` on the new-task API; per user, off by default, experimental; naked `epictasks on\|off` also accepted). An epic is a Slack thread that writes a plan tree and makes each child its own thread in the same channel; its instruction to a working child waits in that child's queue. With the switch on, work the dispatcher sizes as one task or less (about 10 minutes) is made an ordinary task instead, and the thread says why; no estimate (or a failed dispatch) keeps the epic. |
| `/z projects [set on\|off]` | Your own projects on the dashboard, each with its instructions and memory (per user, off by default, experimental; naked `projects` · `projects status` · `projects on\|off` also accepted). Only a user an admin has accepted can switch it. Off hides your projects from everyone and starts no new project task; the projects and their memory stay. Seeing someone else's project does not need it. A project is made on the dashboard, not in Slack. What it does: [features](./features.md#-projects-experimental). |
| `/z persona [set <name>\|list]` | Switch persona |
| `/z model [set <name>\|list]` | Switch model (sonnet, opus, haiku) |
| `/z verbosity [set <level>]` | Set output verbosity (`minimal` · `compact` · `detail` · `verbose`). The default is `minimal`: the thread shows the task list (the main agent's — a subagent's own list lives on its dashboard entry), questions/approvals, the final answer and errors; the model's running narration, tool calls, compaction notices and skill banners (`$skill` and autoskill included) go to the dashboard work log |
| `/z session` · `sessions` | List active sessions (`sessions` naked form still accepted) |
| `/z new` · `/z renew` | Reset / renew session (naked `new` / `renew` also accepted) |
| `/z close` | Close current thread session |
| `/z restore` | Restore a session |
| `/z context` · `/z compact` | Show / compact the context window |
| `rollback` · `rollback <n>` · `rollback goal` · `rollback cancel` · `rollback redo` | Roll the model's conversation context back to just before one of your inputs, or (`rollback goal`) to where a stalled goal first failed — files are not touched (naked form only; `롤백` also works). `rollback redo` takes the last rollback back until the next message runs. On the dashboard, **⏪ 되돌리기 모드** in the detail card puts a button on each instruction in the chat and each point in the work log; **⏪ 여기로 되돌리기** on an instruction (the latest included) takes it and everything after it out of the chat and puts it back into the composer to edit, clear or resend (**↪︎ Redo** takes it back). On a card placed on a remote node, `rollback` (and the dashboard's rollback and process view) answers "노드 카드에서는 아직 지원 안 함" — the transcript is on the node (RN-8, #1533). Spec: [`docs/current/spec/context-rollback.md`](../../../docs/current/spec/context-rollback.md) |
| `/z link <type> <url>` | Attach issue/PR/doc links |
| `/z onboarding` | Run onboarding workflow |
| `/z admin [accept\|deny\|users\|config\|llmchat\|session list]` | Admin commands |
| `/z auth [switch <name>\|key [rotate]]` | llmux card: read-only capacity overview by provider (see [Auth capacity overview](#auth-capacity-overview)) + the llmux address and key, and account switch/add/remove, behind explicit Admin mode; `key` DMs your personal llmux client key, `key rotate` replaces it |
| `/z marketplace [add <x>]` | Plugin marketplace |
| `/z plugin [add\|update\|remove\|rollback\|backups]` | Manage installed plugins |
| `/z skill [list\|download]` | Skills directory |
| `/z report [today\|daily\|weekly]` | Usage reports |

### llmux SDK authentication

Soma-work uses the Claude Agent SDK's Messages transport with llmux, including
Codex-backed models from its model catalog. Each SDK call carries its selected
llmux URL and key together: the personal tenant pair when available, otherwise
the existing shared-key fallback (including helper calls without a tenant lease).
Inherited OAuth/bearer credentials,
alternative-provider selectors, and authentication custom headers cannot replace
that choice; unrelated custom headers remain available. See the [SDK authentication contract](../../../docs/current/spec/llmux-sdk-auth.md).

### Auth capacity overview

The `auth` card is first and foremost a **read-only capacity
overview** of the llmux account pool (`GET /llmux/status`), rendered the same
for everyone — admins included:

- **A picture first (2026-11-18)** — the card leads with one infographic image,
  one panel per subscription provider (Claude, Codex). Left: the amount usable
  right now as a large number, `x / total 계정분` and %, and a bar split into
  usable now / held back by a block (cooldown, model ceiling) / used this week,
  plus the model-scoped window (Fable) and how old the oldest reading is (a
  triangle when over a day). Right: a 7-day step chart of the usable amount
  coming back if nothing more is used — the next return (`다음 +1.0 · 내일 06:00`
  and its accounts), the gain within 24 h, when the pool is full again, and the
  gain of each KST day under the axis. The numbers are the dashboard's capacity
  view (account-equivalents by plan tier, the same replayed forecast), not
  tokens. Times in the picture are KST. The image's alt text says the same in
  one line per provider.
- **Per-account detail is a separate report** — on the picture card the
  account list and its paging are gone; **📋 계정별 리포트** posts a second
  picture as a new message in the card's thread (an ephemeral card gets an
  ephemeral reply to the clicker, in the card's parent thread when it has one):
  every account, one row — state with an icon and a label,
  plan, weekly remaining bar, model-scoped (Fable) remaining, when it refills
  (when a block lifts, else the weekly reset), in-flight requests and the
  reading's age. Rows run usable → blocked → weekly used up → held. Any viewer
  may ask for it (account identity is visible to all, #803).
- **Text when there is no picture** — the picture is drawn with the bundled
  Noto Sans KR (resvg) and uploaded privately by the bot that posts the card.
  When the render or upload fails, the card is the text card below. When Slack
  refuses the just-uploaded file (`invalid_blocks`), the post is retried three
  times and then the text card is sent; the report falls back to text rows the
  same way. A send that fails without a validation answer from Slack (a
  timeout, a lost response, `internal_error`) is not followed by a second post —
  the first one may have landed. An ephemeral card in a channel the bot cannot
  post to (a private channel it was never invited to) gets the text report back
  through the button's response_url.
  The picture goes only where a refusal is visible: a posted card (`auth`,
  `/z auth`, its buttons, modal submissions). An ephemeral card and the auth
  button of the `/z` help card are replaced through a response_url or a replace
  that cannot report a refused image, so they stay text. Admin mode keeps the
  paged account rows with their controls under the picture, without the
  per-provider text summary.

- **Grouped by provider** — Claude → Codex → Grok, then any other groups
  alphabetically; within a group, accounts follow the scheduler's selection
  order.
- **Normalized account equivalents, not tokens** — per-group totals sum the
  remaining `7d` (and scoped weekly, e.g. `7d-fable`) window ratios as
  account equivalents: 100% of one account = 1, with no plan weighting. The
  llmux status contract carries only utilization ratios and reset times — no
  token denominators exist, so a token balance is never shown or implied, and
  cumulative token totals are labelled as consumption, not remaining budget.
- **Reset planning** — every known reset renders as a Slack-local absolute
  timestamp plus relative time remaining, and each group summary names the
  next upcoming reset: which window, which account, and the normalized
  percentage points it recovers (valid only with no further usage; other
  windows, cooldowns and auth failures stay as reported).
- **Unknown stays unknown** — missing, expired or out-of-range windows render
  as "not supplied / re-query needed", never as 0% or 100%; model-scoped
  windows are listed separately from the shared limits, and cold/null values
  are excluded from totals with the measured coverage shown (`measured n/m`).
- **No 5-hour window** — no provider reports one since 2026-11, so the card has
  no `5h` line, total or reset. A `five_hour` an older llmux still sends is not
  read.
- **Grok / API-key accounts** — no subscription window: the card says the
  remaining amount and reset are not supplied, and shows consumption only.
- **Codex manual resets** — observed `usage_control` counters (owned /
  currently applicable) display read-only; soma-work never redeems them
  automatically.
- **Your own pools (내 구독 풀)** — in your own DM with the bot, the overview
  also shows the pools your own llmux key is served from (`GET /llmux/me`, read
  with your stored key, never the admin key; viewing never issues a key) in the
  order a request tries them: each pool's label and mode, then each
  subscription (`claude #1`-style labels) with its state, weekly remaining,
  time to reset, a ▶ on the one in use, and the loan end when lent; last, which
  pool and subscription served your latest request and when. In a channel (or
  anywhere the card is not your DM) one line points to the DM instead, and
  nothing about your pools is read. No key yet, or an llmux without that endpoint:
  one line says why. Admin mode does not show it.
- **Admin is explicit opt-in** — every entry point renders readonly; eligible
  admins get an [Admin mode] button, and only that opens the settings / add /
  remove / switch controls. A forged or stale admin click
  from a non-admin is demoted to readonly server-side.
- **Pagination** — on the text card and in Admin mode, large pools page at a
  fixed size with prev/next buttons so every account is reachable; Refresh and paging preserve the chosen view and
  page.

### Dashboard capacity

The web dashboard shows the same llmux pool as an **LLM 가용량** section between
the stats strip and the Agent inbox (`GET /api/dashboard/capacity`, llmux read at
most every 30 s; the page refetches every 60 s). It starts folded on every window
(your unfold choice is kept per device). It shows in both views, 미니멀 and
어드밴스드 (2026-11-10). Folded, one chip per subscription provider gives the
weekly window as max accounts' worth of the total and %: `Claude 주 5.6/16.0 35%`.
Below 840px the chips wrap. A chip whose oldest reading is over a day old, or
whose pool counts fewer than 80% of its accounts, carries a warning:
`Codex 주 2.37/2.4 99% ⚠ 5일 전 · 3/5 반영`. There is one bar: no provider reports
a 5-hour window since 2026-11, so the 5시간 bar of
[`docs/misc/research/2026-10-25-capacity-dual-window.md`](../../../docs/misc/research/2026-10-25-capacity-dual-window.md)
is gone, and a `five_hour` an older llmux still sends is not read.

**llmux save mode (admins, top bar).** The **세이브** chip in the top bar sets
llmux save mode: until a time you choose, llmux uses only the accounts whose
weekly quota resets before then and holds the rest like a pause, so next week's
quota is still there when work starts (for example, on Friday set Monday 15:00).
The chip reads `세이브 끔` or `세이브 ~ <time>`; a press opens a dialog with the
time (the next Monday 15:00 by default) and 켜기 / 끄기. It turns off by itself
at that time. When every account that may serve is spent, requests are refused
until then. Only admins see the chip; changing it needs Admin mode on (or the
viewer token), like the lifecycle policy. Held accounts read 세이브 모드 in the
capacity cards. API: `PUT /api/dashboard/llmux-save-mode` `{ until: <epoch seconds> | null }`
→ llmux `POST /llmux/save-mode`; needs an llmux with save mode (the chip stays
hidden on an older one).

Unfolded, each provider (Claude, Codex; API-key pools have no plan unit and are
not shown) is one simple card:

- **One bar** — `일주일 · 이번 주 남음`, `x / total 계정 · %`, with one line for
  what raises it next — how much and when, `다음 +1.0계정 · 1시간 23분 후` (the
  account is in the tooltip). An account's card reads 지금 (its weekly remaining,
  0 while blocked) and 주. "계정" = max accounts' worth: tier weight (Max x20 = 1, x5 = ¼,
  Pro $500 = 1, $200 = 0.4) × remaining — a normalised estimate, not tokens. The %
  is from the raw ratio (100% only when full); a count that rounds to the total
  keeps two decimals (`2.37 / 2.4 · 99%`).
- **One muted disclosure line**, only what is non-zero:
  `16/17 반영(차단 6 포함) · 제외 1(보류) · 측정 4시간 전` — accounts counted (and how
  many of them are blocked right now), left out (paused / auth failure / no known lift = 보류, an untiered Codex account,
  no weekly reading), Claude accounts counted on an assumed x20 plan and the oldest llmux reading when over an hour old.
- **One timeline**, now → 24h (55% of the width) → 7d: ◆ is a gain to the 일주일
  bar, in the bar's colour; refills whose labels would collide merge into one
  marker with a span. Gains come from replaying each account's resets in time
  order (blocks lifted first, then the weekly reset).
- Tiers: llmux ≥ 0.2.26 reports each account's plan — Claude `rate_limit_tier`
  (`default_claude_max_20x`), Codex `plan_type` (`pro` = $200, `promax` = $500) — and
  the dashboard uses it with no configuration. Order: `SOMA_LLMUX_ACCOUNT_TIERS`
  (`group:name=tier`, e.g. `claude:ai7=x20,claude:ai12=x5`) → the plan llmux reports → built-in defaults
  (Codex `ai1`·`ai2` = Pro $200, `ai5`·`ai6` = Pro $500). A bare llmux `max` is
  never read as x5/x20. An unmapped **Claude** account counts as Max x20 and is said
  so — `티어 미지정 15(x20 가정)` on the card, `⚠ x20 가정 15` on the folded chip — so a
  host without the map still shows its pool (2026-10-26). An unmapped
  Codex account stays out of the totals (`제외 1(티어 미지정)`).
- llmux unreachable → the section says so with a fixed reason.

Spec: [`.prd/12-cron-lane-and-llm-capacity-spec.md`](../../../.prd/12-cron-lane-and-llm-capacity-spec.md).

Wiring: [`src/slack/z/topics/auth-topic.ts`](../../../src/slack/z/topics/auth-topic.ts)
→ [`packages/llmux/src/client.ts`](../../../packages/llmux/src/client.ts) →
[`src/slack/auth/capacity.ts`](../../../src/slack/auth/capacity.ts) →
[`src/slack/auth/builder.ts`](../../../src/slack/auth/builder.ts). The pictures:
[`src/conversation/capacity-view.ts`](../../../src/conversation/capacity-view.ts) →
[`src/slack/auth/infographic-model.ts`](../../../src/slack/auth/infographic-model.ts) →
[`src/slack/auth/infographic-svg.ts`](../../../src/slack/auth/infographic-svg.ts) →
[`src/slack/auth/infographic-publish.ts`](../../../src/slack/auth/infographic-publish.ts) →
[`src/slack/slack-file-image.ts`](../../../src/slack/slack-file-image.ts) (upload, retry, text fallback);
the report button: [`src/slack/auth/account-report.ts`](../../../src/slack/auth/account-report.ts). Details and pinned
upstream source verification:
[`.prd/07-auth-capacity-spec.md`](../../../.prd/07-auth-capacity-spec.md).

### Auto-compact thresholds (`autocompact` / `compact-threshold`)

If the provider rejects a compact request, the failure notice includes the provider's error details with credentials redacted. Slack details are length-limited with an explicit truncation note; server logs retain the full redacted reason. A failure notice does not mean compaction succeeded.

`autocompact` is a message command (the message may also start with `/`, as in
`/autocompact`; it is not a separately registered Slack slash command). It sets
how many used tokens a session may reach before soma-work schedules `/compact`.
The setting is **session-scoped** — it lives on the conversation session and
persists with that session across process restarts. Use `reset` to clear it and
return to the model/default threshold.

| Form | Effect |
|------|--------|
| `/autocompact` · `autocompact` | Show the effective threshold and which source it came from |
| `/autocompact <value>` · `autocompact <value>` | Set the session threshold. Accepts `800k`, `800K`, `0.8M`, `800000`, or bare `800` (read as thousands — `autocompact 800` = 800,000); the general range is 100k–1M, but a model's own safe maximum can reject a syntactically valid value |
| `/autocompact reset` · `autocompact reset` | Clear the session override — falls back to the model default |

**Precedence** (highest wins): session override (`/autocompact <value>`) → the
model's canonical default → the legacy per-user percentage, converted against
the current model's context window.

**Model defaults** — resolved by `resolveModelProfile` in
[`src/metrics/model-profile.ts`](../../../src/metrics/model-profile.ts), which is the
source of truth for any model not listed here:

| Model | Context window | Auto-compact default |
|---|---|---|
| `claude-fable-5-2[1m]` (aliases `fable`, `fable[1m]`, `fable-5-2`, `fable-5-2[1m]`) | 1,000,000 | 750,000 |
| `claude-fable-5-1[1m]` (version-pinned aliases `fable-5-1`, `fable-5-1[1m]`) | 1,000,000 | 750,000 |
| `claude-fable-5[1m]` (version-pinned alias `fable-5`) | 1,000,000 | 750,000 |
| `claude-opus-5-6[1m]` (aliases `opus`, `opus[1m]`, `opus-5-6`, `opus-5-6[1m]`; the default model — Opus 5.6 since 2026-12-22) | 1,000,000 | 750,000 |
| `claude-opus-5-5[1m]` (version-pinned aliases `opus-5-5`, `opus-5-5[1m]`; the `opus` target from 2026-09-28 to 2026-12-22) | 1,000,000 | 750,000 |
| `claude-sonnet-5-6[1m]` (aliases `sonnet`, `sonnet[1m]`, `sonnet-5-6`, `sonnet-5-6[1m]`; since 2026-12-22) | 1,000,000 | 750,000 |
| `claude-sonnet-5-5[1m]` (version-pinned aliases `sonnet-5-5`, `sonnet-5-5[1m]`) | 1,000,000 | 750,000 |
| `claude-sonnet-4-6[1m]` (version-pinned alias `sonnet-4.6[1m]`) | 1,000,000 | 750,000 |
| `claude-haiku-5-5[1m]` (aliases `haiku`, `haiku[1m]`, `haiku-5-5`, `haiku-5-5[1m]`) | 1,000,000 | 750,000 |
| `claude-opus-5[1m]` (version-pinned alias `opus-5[1m]`) | 1,000,000 | 750,000 |
| `claude-opus-5-6`, `claude-sonnet-5-6` (bare, no `[1m]`) | 200,000 | none — falls back to the legacy per-user percentage below |
| `claude-opus-5-5` (bare, no `[1m]`) | 200,000 | none — falls back to the legacy per-user percentage below |
| `claude-opus-5` (bare, no `[1m]`) | 200,000 | none — falls back to the legacy per-user percentage below |
| `gpt-5.6-sol[1m]` (literal id only) | 1,000,000 | 600,000 |
| `gpt-5.6-sol` (bare; alias `gpt`) | 372,000 | 340,000 |
| `gpt-6-astra[1m]` (version-pinned aliases `gpt-6`, `gpt6`) | 1,000,000 | 600,000 |
| `gpt-6-astra` (bare literal only) | 272,000 | 240,000 |
| `gpt-6-luna[1m]` (aliases `luna`, `luna[1m]`) | 1,000,000 | 600,000 |
| `gpt-6-luna` (bare literal only) | 272,000 | 240,000 |
| `gpt-6.1-sol[1m]` (version-pinned alias `gpt-6.1`) | 1,000,000 | 600,000 |
| `gpt-6.1-sol` (bare literal only; 500k since the 2026-11-17 codex catalog, was 272k) | 500,000 | 450,000 |
| `gpt-6.1-terra[1m]` (aliases `terra`, `terra[1m]`) | 1,000,000 | 600,000 |
| `gpt-6.1-terra` (bare literal only) | 500,000 | 450,000 |
| `gpt-6.2-sol[1m]` (aliases `sol`, `sol[1m]`, `gpt-6.2`; since 2026-11-18) | 1,000,000 | 600,000 |
| `gpt-6.2-sol` (bare literal only) | 500,000 | 450,000 |
| `gpt-6.2-astra[1m]` (literal id only; the `astra` target from 2026-11-18 to 2026-12-13) | 1,000,000 | 600,000 |
| `gpt-6.2-astra` (bare literal only) | 272,000 | 240,000 |
| `gpt-6.3-astra[1m]` (aliases `astra`, `astra[1m]`, `gpt-6.3`; since 2026-12-13) | 1,000,000 | 600,000 |
| `gpt-6.3-astra` (bare literal only) | 272,000 | 240,000 |
| `grok-4.7` (the representative grok: dashboard `grok[1m]`, featured model button; `grok` resolves through the llmux catalog to the same pin) | 500,000 | 450,000 |
| `grok-4.6` (literal id) | 500,000 | 450,000 |

Every `gpt-…[1m]` profile, including future supported models, automatically uses
Sol's 1M window, 977,000 SDK blocking limit and 600,000 auto-compact default.
No per-model threshold registration is needed. This policy does not create
unsupported model variants or change explicitly selected bare model IDs.
Session overrides still take precedence.

`grok-4.7[1m]` / `grok-4.6[1m]` are not real models — xAI's grok window is
500,000, so a `[1m]` spelling would make the client budget for a window the
backend does not have — so they are rejected everywhere a model id is
accepted (model set, session model, `/autocompact`) with a visible
`use grok-4.7` / `use grok-4.6` message rather than being silently rewritten.

The default model is `opus` since 2026-11-19 — `claude-opus-5-6[1m]` since
2026-12-22 (it was `claude-opus-5-5[1m]` before); it was `gpt-5.6-sol` before
2026-11-19. It applies to new users, users with no stored default,
and a stored or session model that no longer resolves. Users whose saved
default was still the old default (`gpt-5.6-sol`, or the retired `gpt-5.5`)
were moved to opus once on 2026-11-19; anyone can switch back with
`model set gpt-5.6-sol` (or `gpt`). Every other saved model was left as it
was, and running sessions keep their model. The move to Opus 5.6 rewrote no
saved choice: a user or session that stored `claude-opus-5-5[1m]` stays on
Opus 5.5 until they pick `opus` again.

Opus 5.6 and Sonnet 5.6 (Anthropic, 2026-12-21) cost the same as their 5.5
rows ($4 / $20 / $0.20 cache read and $2 / $10 / $0.10 per million tokens);
Opus 5.6 fast mode is not generally available, so it has no fast price. They
need Claude Code 2.1.354 or later — the bundled Agent SDK is 0.3.354.
Neither 5.6 model can turn thinking off (the API refuses `thinking: disabled`
and `between_tools` for both): where soma-work turns thinking off — titles,
summaries and other side calls, the phone call agent, and a user's
`thinking off`, including on the default model — an Opus 5.6 or Sonnet 5.6
call runs adaptive thinking with nothing shown, at `low` effort unless an
effort was chosen. Older models keep thinking off as before.

`gpt-5.5` (and its `gpt5.5` alias) was retired on 2026-11-19: the Codex
backend no longer serves it to ChatGPT accounts. Typing it is refused with a
`use gpt-5.6-sol` message, and a stored `gpt-5.5` default or session model
falls back to the default model. Past `gpt-5.5` usage keeps its price.

Gemini models are not selectable (2026-11-21): soma-work runs as Claude Code,
and llmux does not forward Claude Code requests to Google's Antigravity
backend, which refuses them. Every name llmux routes to its gemini group is
refused with a `use claude-opus-5-6[1m]` message, even before the llmux
catalog has loaded: anything starting with `gemini` (`gemini`,
`gemini-3.8-flash-high`, …) and `argon`, `neon`, `carbon`, `hydrogen`, with
or without `[1m]`. Any other name the llmux catalog maps to a gemini row is
refused too. The model card lists no gemini rows, and a stored gemini default
or session model falls back to the default model.

`/compact-threshold <percent>` is a **deprecated** compatibility adapter, not a
second setting: it converts `<percent>` against the *current* model's context
window, writes the result into the same session token slot `/autocompact`
uses, and removes the old stored per-user percentage once the conversion
succeeds. A conversion that would land above the model's safe maximum fails
visibly instead of silently clamping.

soma-work's own threshold checker is the sole automatic-compaction authority —
the Claude Agent SDK's built-in autocompaction is disabled for every resolved
model profile, so exactly one scheduler ever decides when a session compacts.
The checker runs as each API call of a turn lands, not only when the turn ends.
A turn that crosses the threshold is stopped, the conversation is compacted,
and the work continues automatically (goal sessions through their goal loop).
A turn that started already over the threshold is not stopped — the next turn
compacts. After a restart, a session whose saved context is at or over its
threshold compacts before its next turn.

### `%` — session-scoped (ephemeral)

Overrides that apply **only to the current session** and do not persist. Cleared on `/z new` or `/z renew`.

| Command | Description |
|---------|-------------|
| `%` | Show session info (model, verbosity, effort, thinking flags) |
| `%model [<name>]` | Get / set session model (e.g. `%model opus`) |
| `%verbosity [<level>]` | Get / set session verbosity (same levels; default `minimal`, see `/z verbosity`) |
| `%effort [<level>]` | Get / set session effort |
| `%thinking [on\|off]` | Toggle extended thinking for this session |
| `%thinking_summary [on\|off]` | Toggle thinking-output display |

> The `$` prefix is still accepted for these subcommands (`$model opus`, …) during the deprecation grace period — the bot will reply with a one-line hint directing you to `%`.

### `$` — forced skill invocation

Forces the bot to read a skill's `SKILL.md` and follow it. Emits a red RPG banner ("⚡ skill 강제 발동") on resolution at `compact` and above; at `minimal` the banner is not posted (the skill still runs). At every level the banner is recorded in the dashboard work log when the session has a conversation.

| Syntax | Resolves to |
|--------|-------------|
| `$<skill>` | `src/local/skills/<skill>/SKILL.md` (bare shorthand for local skills) |
| `$zworkflow:<skill>` | Same as above, explicit form: the plugin's own name, the one the Skill tool uses |
| `$local:<skill>` | Also the same skill; a name zworkflow lacks falls back to `src/local-harness/skills/<skill>/SKILL.md` (soma-work harness plugin, e.g. `$local:auto-es`) |
| `$user:<skill>` | `DATA_DIR/{userId}/skills/<skill>/SKILL.md` (per-user skills) |
| `$<plugin>:<skill>` | `plugins/<plugin>/skills/<skill>/SKILL.md` |

Representative examples: `$z`, `$zcheck`, `$stv:new-task`. For the current inventory see [`src/local/skills/`](../../../src/local/skills/) (hardcoded lists drift — always check the directory).

Nested `$plugin:skill` references inside skill content are resolved recursively (max depth 10).

### naked — bare-text compatibility

Bare (no-prefix) `[cmd] [args]` forms run through the same command handlers as their `/z` counterparts. The source of truth is the handler chain of [`CommandRouter`](../../../packages/slack/src/commands/command-router.ts) and its `CommandParser.is*Command` matchers (including operational cards such as `auth`). In a DM, a non-admin may send only the inputs [`isDmAllowedForNonAdmin`](../../../packages/slack/src/z/whitelist.ts) accepts. Common forms:

| Form | Notes |
|------|-------|
| `session` · `sessions` | List active sessions |
| `sessions public` | Public session listing |
| `sessions terminate <key>` | Terminate a session by key |
| `dashboard` | A one-time link that signs you in to the dashboard, shown to you alone. For admins and approved users; on an install with no `ADMIN_USERS`, for anyone. A non-admin may send it in a DM |
| `theme` · `theme <name>` · `theme set <name>` · `theme=<name>` | Theme get/set (both `set`-prefixed and bare-value forms accepted) |
| `sessions theme [<name>]` · `sessions theme=<name>` | Session-scoped theme |
| `new [<prompt>]` · `renew [<prompt>]` | Reset / renew session, optional prompt carries over |
| `auth` · `auth switch <name>` | llmux card (defaults to the read-only [capacity overview](#auth-capacity-overview) for everyone, mutations admin-only behind Admin mode) |
| `key` · `auth key` | DM yourself your personal llmux client key + local Claude Code (`ANTHROPIC_BASE_URL`/`ANTHROPIC_API_KEY`) and Codex (`OPENAI_BASE_URL`/`OPENAI_API_KEY`) setup. Same user always gets the same key; llmux meters bot + local usage as one tenant. Only for a user an admin turned on in the dashboard settings **Claude Code 키** tab — off for everyone by default, admins included; anyone else is told so and gets nothing. Your work in soma-work runs on your own key (metered per person) either way. Under the key the DM lists your pools — the same summary as the `auth` card's 내 구독 풀. Every key was rotated once when this shipped (the copies people took stopped working); someone turned on gets the new key with `key`. llmux keys soma-work does not hold (issued by hand, another bot's, a service's) are listed at the bottom of the same tab, and an admin rotates them one at a time — the new secret goes to nobody |
| `key rotate` · `auth key rotate` | Replace your llmux client key: the old secret is refused from the next request and the new one is DMed with the same setup. Same llmux id, so your usage history stays one tenant; the bot's own dispatches switch to the new key too. Use it when a key leaks or your local client gets `401 Invalid proxy API key`. If an admin rotated the key directly in llmux (`llmux key rotate`), plain `key` no longer sends the stored, now-dead key — it tells you to run `key rotate`. Needs the same key access as `key` |
| `agent install` | Register your own Mac or Linux machine as a remote execution node (#1529, #1610). Exists only while the host's `config.json` `remoteNodes.registration` is on (off, the words are not a command). Answers one line, only to you where Slack allows: `curl -fsSL <publicUrl>/agent/install.sh \| SOMA_AGENT_TOKEN='<token>' bash` — paste it in a terminal on that machine (the token rides in the environment, not on a command line other users of the machine see in `ps`; an older line with `--token` still works, with a warning). The token is bound to you (the node is yours, whoever runs the line), works once and for one hour; five an hour per person. The installer runs on macOS and Linux and may be run again: it installs only what is missing (macOS: Homebrew, git, gh, Node.js 20+; Linux: git, curl, ca-certificates, bubblewrap, socat, gh, Node.js 20+ — with apt-get, dnf or pacman), takes root rights from a `sudo` that needs no password or — when run in a terminal — asks for the sudo password once there, saying why (never from the pipe); with neither it prints the exact command to run once and stops before registering, so the token is not spent, checks the agent's sha256, skips registration on a machine that is registered already (no token needed then), and starts `soma-agent` as a service of your user — launchd (the `user/<uid>` domain over a remote login), or on Linux a `systemd --user` unit (else an `@reboot` crontab line). A failure after registering keeps the registration: run the same line again. On a machine that is complete it says `already installed, service running` and changes nothing. Your nodes are listed (and deleted) in the dashboard settings **노드** tab. From agent 0.5.0 on a node updates itself when the host serves a newer agent (between turns, checked by size and sha256, rolled back if it does not come up — #1675), so a node at 0.5.0 or later never needs the line again; an older one runs it once more. A non-admin may send it in a DM |
| `agent place <node> [owner/repo]` | Run this thread's card on your own registered node (#1534, RN-5) — admins only, and only while the host's `config.json` has `remoteNodes.dispatch` on as well as `registration` (off, the words are not a command). Only your own card, only onto your own node (never someone else's card onto a personal node), only a card not already on a node and not mid-turn. The card's next turn runs on that node in `<work root>/<session>` and starts a new conversation there (the main host's transcript does not travel); `owner/repo` is the repository its git token is held to. Recorded in the remote-node audit ledger. The node's sandbox is on; its owner's switch (RN-3) frees the owner's own turns to write the whole work root and the temp folder beyond the card's folder, and lifts the network allowlist — their commands stay sandboxed, the node key and login files stay unreadable, and the home outside the work root stays read-only. Users' own placements are `node` (below, RN-3) |
| `agent release` | Free this thread's session when its node never confirmed the end of a turn (#1546) — admins only, only while `remoteNodes.dispatch` is on. The main host holds a session until the node reports its CLI gone; a node gone for good never does, and the card cannot start another turn. Recorded in the remote-node audit ledger (`session.release`) before anything is released. The node's CLI may still run there; a confirmation the node sends later is ignored |
| `node` · `node run [<node>]` · `node default <node>\|main` · `node sandbox on\|off [<node>]` | Your own nodes and where your cards run (#1535, RN-3) — only while the host has both `remoteNodes.registration` and `remoteNodes.dispatch` on (off, the words are not a command). `node` (or `node list`) shows your nodes (online, sandbox), your default run location and where this thread's card runs. `node run` takes this thread's card **waiting in your queue** out of the line and starts it on your node now ("내 맥에서 실행" — once, even if the queue starts it in the same moment), outside your task-queue limit; with several nodes name one, else your first online node is taken. A card that already started is not moved — the run location is chosen before the first turn. `node default <node>` makes your new cards start on your node from their first turn (`node default main` goes back); a node that is offline then makes the card a main card, the thread is told and the main limit applies. Scheduled jobs stay on the main host: a new card a cron fire opens runs on main whatever your default run location is (#1665 — a node card's git token covers only its channel's repository, and a node has no main-host files), unless that job was created or updated with `run_on: node` (`cron_create` / `cron_update`; `cron_list` shows `run-on:node`); a fire into a card that already exists runs where that card runs. `node sandbox off\|on` switches your node's sandbox (the owner only — it applies to your own turns; a turn an admin starts runs with the default sandbox). If you turned the sandbox off on the main host (`sandbox off`), your own turns run with it off on every node of yours too (either one turns it off). The permission mode follows the main host too: in auto or bypass your own node turns run MCP and skill calls unasked (legacy, and a turn an admin starts, still ask). Only your own card, only your own node — an admin neither runs someone else's card on a node nor a card on someone else's node. A card on your own node is outside the task-queue limit and the CPU cap (D5); once its first node turn ran it stays on that node — while the node is offline its turns are refused, never run on the main host instead |
| `cron` · `schedule` (also `크론` · `스케줄`) | Interactive cron card — per-job model/output-target dropdowns + delete button; routed as a command so autogoal can never swallow it; admins see all users' jobs with the owner shown. On a host with remote nodes a job's new card runs on the main host even when your default run location is your node; the model's `cron_create` / `cron_update` take `run_on: node` to have it follow your default run location instead (#1665, `main` is the default) |
| `cron model <name> <default\|opus\|fable\|fast\|model>` · `cron target <name> <channel\|dm\|thread>` · `cron delete <name>` | Change a job's model (`default` = creator's current model at fire time; `opus`/`fable` = latest opus/fable resolved at fire time; `fast` = the sonnet tier of the creator's current model at fire time — `sonnet` / `terra` / `grok` at medium effort for a Claude / Codex / Grok model) / delivery target / delete; admins address another user's job by appending `<@owner>` |
| `cron output <name> <#channel \| @person> …` · `cron output <name> none` | The channels beside its own thread that a job may read and post in (#1584) — a daily report for a team channel, for example. A person in the list gets the bot's DM: the job posts there, and reads, answers and changes only what it posted there itself. The command replaces the whole list; `none` clears it. At most 10. In a turn that does the job's work — its fire, what goes on from it (its goal, a resume, its turn in a queue), and the owner's own signed-in words in that card — the model then has `get_channel_messages`, `post_channel_message` and `update_channel_message` (its own messages), and `send_file` / `send_media` take `channel` + `thread_ts` — in those channels only, replies and files only under the bot's own messages, blocks without buttons or inputs (`post_channel_message` also posts a text a script wrote to a file, `text_file`), and in a private channel only while the job's owner is a member. Every call is checked again, so a change takes effect in a running turn. The bot posts; the model never gets its token. Only the job's owner sets the list, signed in (not an admin, not the dashboard's viewer token). While someone else's words are the job's prompt, it posts in its own thread only, until the owner saves the prompt again: `cron_create` / `cron_update` cannot, `cron_list` shows it as `posts-to:` |
| `$` · `$model <v>` · `$verbosity <v>` · `$effort <v>` · `$thinking <v>` · `$thinking_summary <v>` | **Legacy** session prefix during deprecation grace period (emits one-line notice, use `%` going forward) |

The Codex block in the key DM points `OPENAI_BASE_URL` at the advertised server's `/v1` endpoint and uses your same tenant key. Copy the complete `codex --model … -c …` invocation: its explicit Responses provider reads `OPENAI_API_KEY` even when you already use ChatGPT login or another provider. The exports apply to the current terminal; the invocation does not rewrite Codex config or login credentials. Use that invocation again for later llmux sessions. See [Codex gateway authentication](https://learn.chatgpt.com/docs/enterprise/connect-to-a-gateway).

Any free-form text that no command handler claims is treated as a chat / workflow dispatch prompt.

**Cron runs on the dashboard**: a session a cron fire creates starts under the job's name (not `Direct (skipDispatch)`); that title is provisional, so the first clear title — the turn summary or a linked issue/PR — replaces it, and the card fades the new title in. Its card leads with a **CRON** badge and lives in the dashboard's **CRON lane** above the columns: one tile per job with the schedule in words (cron is UTC), the next run, the last runs as a glyph-coded strip (✓ success · ✗ failed · ● running · ▲ needs you · ◌ no session), and the job's latest run as a live card. **지난 실행** opens a drawer with every kept run (the history keeps the last 20 per job) linked to its session, work log, conversation and Slack thread (`GET /api/dashboard/cron`). A cron fire injected into an existing session does not re-file that session. A default-mode fire runs in the job's own session — the session in the job's thread, or, for a job with no thread, the session an earlier fire of the job opened — when that session is awake (it waits while that session works), otherwise in a new thread. It never lands in another of the owner's sessions in the channel, and a waiting fire runs in the session it waited for. Output `thread` (and `dm`) only posts the prompt text — nothing runs it, and the run opens no session (the drawer says so before and after 지금 실행, and the run row links the thread it was posted in). Switching a thread-reply job's output to `channel` keeps its thread, so the prompt then runs in that thread's session (dashboard 편집, `cron target`, the cron card and `cron_update` alike; `cron_update` `clear_threadTs` drops the thread).

**Post-deploy QA**: a host can install an environment plugin (such as `acme-env`) that provides a `post-deploy` skill. The deploy workflow then runs post-deploy QA as its step 7, in the deploy session itself, for each repo whose deploy is confirmed (setup: [docs/runbook/add-new-deploy.md](../../../docs/runbook/add-new-deploy.md) §8.5). At `qa=max` the QA first plans every issue against a coverage matrix of what a human QA checks, then checks each case's preconditions (accounts, test data, write permission, settings). If one is missing, the run does not stop to ask: it posts the gap table, the cases that need it stay blocked (never pass), and the issue goes on the Manual QA list with what is needed. Only `ask=true` makes it ask the requester one question before running any case — provide it, proceed without it, or skip the issue — and end `deployed, QA incomplete: waiting for precondition confirmation` until they answer. A deploy requested with `$autoz` still passes `waive=autoz`; it changes only whose name the waiver carries (the report marks it `waived by $autoz`). Each environment keeps a ledger of the issues it still owes QA (one entry per issue and merge set): every run QAs this deploy's issues plus every earlier one no automatic run has tried yet (up to the profile's `autoLimit`; the rest wait for the next run), and every final post lists the Manual QA issues (mentioning the profile's `report.mention`) and the issues queued for the next automatic run. The report lists the preconditions first.

**Environment skills need an admin's approval**: the skills of a deploy-time environment plugin run for admins (`ADMIN_USERS`) at once and for everyone else only on an admin's grant. A non-admin's `$plugin:skill` or the model's `Skill` call is stopped, every admin gets a DM with the answers accept (that thread only), reject, this skill always, and — when the skill belongs to an environment such as `dev2` — that whole environment always (its skills and its servers' tools), and on approval the requester's turn is sent again so the run continues (details: [docs/runbook/add-new-deploy.md](../../../docs/runbook/add-new-deploy.md) §8.5).

**Environment users run as admins, without a sandbox**: an environment user is the `envUser` of a server-tools entry (`env:acme-dev2`). It is an admin, and its sessions run with the sandbox off on every host. Its deploy and QA skills are its own personal skills, and other users reach them through the two flows that already exist. The dashboard composer's `$` menu lists them under the environment's name (`acme-dev2`). Only an admin sees their descriptions, and a row without a grant says "needs an admin's approval" (an admin without one gets the card too). `$acme-dev2:deploy-dev2` (the environment's name, without `env:`) is another user's skill: without a grant, every admin gets a DM card — accept (once — for that message in that thread only), reject, this skill always, the whole `acme-dev2` environment always (every skill of that owner) — and the card shows the message that will run. With a grant, the message does not run in the requester's session: it runs as the environment user in a new thread of the same channel, the way a cron run request runs as the job owner, and the requester's thread gets the link and the outcome. That session receives the skill call, and the requester's words only as quoted data with every `$` neutralised, so nothing in them is read as a command or resolves another skill there. One message calls one environment skill and nothing else, at most 2,000 characters (the card shows it whole), and an environment skill is called from the message, never from inside another skill. Nobody but an admin views or copies an environment skill's body. In the environment user's thread the admins speak without asking; anyone else's words there are asked of the admins. A cron job owned by an environment user runs as it on schedule; `cron run <name>` by anyone not on its allowlist DMs the admins, and an admin's approval fires it as the environment user. The name `acme-dev2` resolves to `env:acme-dev2` before any Slack display name. A model reaches the same path with the model command `RUN_ENV_SKILL` (`{ skill: "$acme-dev2:qa-dev2", text }`, #1304): the host sends `$acme-dev2:qa-dev2 <text>` through the typed path as the turn's user (on a cron turn, the job owner), so it gets the same card and the same limits a typed request gets, and never more. It works only on an admin's turn. A non-admin's session runs in the sandbox and the environment user does not, so between the two only a request a person types may cross. A model in a non-admin session (a prompt injection, say) may not cross, even with a standing grant: the host refuses and tells the model to ask the user to type the line themselves. Only an environment user's existing skill is accepted. Your own skill, a plugin skill, another person's skill, a missing skill, or text that names more skills is rejected before anything is posted or run. The call only answers `submitted`. The model hears the outcome in a host turn (`[env-skill]`, never the user's answer): the rejection and its reason, the wait for an admin, or the link to the thread once the environment user's turn ends. Only the session that made the request is woken: if that session is gone, asleep, or was closed and reopened, nothing is sent. Host turns for requests that made no progress (rejected, or waiting for an admin) stop after three in a row, and the same pending request wakes the session only once. A typed hand-off never wakes anyone. A run that an admin approves later reports only in the thread.

**Work queues — lanes line up by keys** (.prd/36 v2): a lane is the line of work that must run one at a time, and its name is the lane (`qa-dev2`, `deploy-stage0` — lower case; the old `qa:dev2` is the same lane). Nothing is configured first: a lane exists from the first entry under its name. `config.json#workQueues` `{ "deploy": ["dev2"], "qa": ["dev2"] }` only pins lanes to show while empty (a change applies without a restart). The model uses the `work-queue` tools: `queue_try` takes a free lane or adds nothing and says what is ahead; `queue_enter` waits for a place. Both name the work by keys — Jira keys (`ABC-1234`) or GitHub `owner/repo#123` (issues and PRs share the form): the PRs a deploy ships, the issues a QA run checks. A key that already runs or waits in that lane refuses the whole entry and names who holds it and which keys are still free (`free`): the model enters again with those; if none is left, the work is already being done. A waiting entry ends its turn — no polling, no cron, no question — and the host wakes its thread when its turn comes; `queue_done` hands the lane to the next. A turn nobody works on (5 minutes idle, 10 minutes waiting on a person) is given back by the host with one line in the thread — ending `— 마지막 오류: <error>` when the session was stopped on an error (waiting for its own retry, or with its retries spent). A rule every session gets: a busy lane is a wait even where a skill says to take its own lock (a lock directory or file) and stop when it is busy — `queue_enter` the lane by that name and end the turn. While a session waits in a queue, or an environment hand-off it asked for runs, it waits on the host: the goal loop does not judge it and unfinished work does not go on by itself (a turn an auto-compact stop cut did not end on that wait, so the goal loop carries it on once; a turn that ended silently still waits). A card that waits in a lane is not in the board's columns but in the **작업 큐** section under the CRON lane. An environment hand-off ends only when the environment user's thread holds no entry. The deploy workflow enters `deploy-<target>` by its PRs before the confirmation; `deploy-qa` enters `qa-<target>` by its issue keys before its lock. **Lane threads**: a QA batch names the deploy it covers when it enters (`deploy`: repo, target, after, before?, version?) and reports how far it got (`queue_progress`: N issues, M cases, each issue's status and — optionally — the people who must act on it (`notify`: Slack user or user-group IDs), the report link). For a lane listed in `config.json#workQueueThreads` — `{ "qa-staging": { "channel": "C…", "mention": "<!subteam^S…|qa-team>", "browse": "https://<site>/browse" } }` — the host keeps one root per batch in that channel: opened as soon as the entry lines up (QA 대기, its place in line; 준비 중 once the lane grants the turn), turned to 진행 중 with one mention of the group only when the entry, holding the lane, reports the real start (`started: true`, or an issue put `running` — a report made while still waiting, or outcomes a resumed run copies from an earlier one, are no start), updated on every report — while the session is stopped on an error — waiting for its own retry, or with its retries spent — the root says so under its header with the error as the session kept it and, while a retry is armed, when it retries (`오류로 멈춤 — <error> · HH:MM KST 자동 재개 (n/m)`), and the line goes when the error does or a turn runs again — and closed by what the run reported (green 완료 only when every issue of the reported `total` passed — unreported ones count as 미완; 실패 / 막힘 / 보류 counts; 미완 when issues are left open (waiting or running) or `queue_done` gave a `reason` with no issue result (nothing passed / failed / blocked) — with issue results the label comes from the issues and the `reason` shows in the result reply; 미실행 when no QA ran, 취소, 중단 with the reason; a turn given back while its session was stopped on an error — idle, stuck, gone, or by an admin — adds `— 마지막 오류: <error>`, in the root and in the result reply). The one result reply lists the issues a person must now pick up (still waiting, running or blocked — however the run ended: closing a run does not QA a blocked issue) and calls the group again only when its start call went out: a run cancelled or ended before it started (its deploy rolled back, say) still lists them but does not call the lane's group, and a root opened for a run that already ended never mentions it. An issue's own people (`notify` — whom to name is the producer's to know, not the host's) are mentioned once, in that reply only: after its line among the issues left, or, for a settled issue (passed, failed, skipped), under `확인 요청 n건`; the root never carries them. Errors are shown verbatim in a code span, secrets masked first (`token=…`, `Bearer …`, keys) — one line, at most 300 characters, `& < >` escaped (a backtick becomes `'`). An entry without `deploy` gets no thread (the note is never parsed); only the host's admins and environment users, and the lane's `allow` list, open one. Every message carries a `[wq-N <nonce>]` mark and its intent is stored before it goes out, so a restart or a lost answer finds it in Slack instead of sending it twice; an unreadable state file pauses posting rather than starting over. The work-queue views never carry a run's progress (its report link) or the error it stopped on. The roots' ts live in `DATA_DIR/work-queue-threads.json`, so a restart keeps updating the same root; a change to the config applies without a restart. The ledger is a SQLite file (`DATA_DIR/work-queues.sqlite3`, one transaction per change; a v1 ledger still reads): it survives a restart, and a turn granted while the host was down is woken after it.

**Task card link leak report**: every day at `SOMA_LINK_LEAK_REPORT_HOUR` (in `REPORT_TIMEZONE`), the host lists the PRs and issues the GitHub App opened in the last 24 hours (deploy PRs excluded) and checks each against every task card's links, live and archived. It posts how many reached no card, which landed on another session's card (the creating session comes from the write that made the PR), and the run of days with nothing missed. It alerts only after a baseline week, and only above that week's median. Set `SOMA_LINK_LEAK_REPORT_CHANNEL` to turn the daily post on; `report leaks` shows the current figure in the thread whenever the GitHub App is configured.

**Deploy release notes**: after a deploy, the deploy workflow writes the notes with `zworkflow:release-notes` and emits one `release_notes` directive per repo. The host posts a short root message — `repo target · version` plus up to three TL;DR lines — and the full notes as replies in its thread (cut losslessly, never truncated). The operator decides the channel with `SOMA_RELEASE_NOTES_CHANNELS` in the host's `.env` (for example `acme/app@deploy/dev2=C0DEV2CHAN1,*=session`): an exact `owner/repo@branch` or `branch` match goes to that channel, `*=session` keeps unmatched deploys in the deploy session's channel, and without `*` an unmatched deploy stays in the deploy thread. Unset means the deploy session's channel, as before. A failed post never moves the notes to another channel's root; they land in the deploy thread with a warning.

**Bare commands (#531)**: Bare forms such as `persona linus` or `model sonnet` run directly through their handlers. `/soma`, `/session` and `/new` only return guidance to use `/z`.
