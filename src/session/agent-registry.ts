/**
 * Per-session agent registry (spec 12, `.prd/12-dashboard-agent-tree-spec.md`).
 *
 * The main agent is the session; every subagent it (or another subagent)
 * starts gets one record here, keyed by the id of the tool call that started
 * it — the id the SDK stamps on every frame of that subagent as
 * `parent_tool_use_id`. A record carries the agent's own task ledger (its
 * TodoWrite lists — never the main agent's), its tool-call count, and its
 * status.
 *
 * Status rules:
 *   - the SDK's settle (`task_notification`, terminal `task_updated`) is
 *     authoritative and may correct an earlier inferred end;
 *   - a foreground agent's tool result ends it (`ok` → completed, else failed);
 *     a background acknowledgement does not;
 *   - a running agent nobody can see any more — its turn ended without its
 *     result, the process restarted — is `unknown`, not `stopped`: we lost
 *     sight of it, we did not see it stop;
 *   - a progress frame of an `unknown` agent proves it alive again; a
 *     `SendMessage` resume (its result names the agent) revives a finished
 *     agent, and a bare new start revives a `stopped` one (#966); nothing else
 *     moves a finished agent back to running.
 *
 * Records are created only by a spawn (the `Agent` / `Task` call, or the first
 * frame of an agent not seen before) — never by SDK task lifecycle, which also
 * fires for background Bash commands; lifecycle of a non-agent task type is
 * ignored outright.
 *
 * Bounds: at most {@link AGENT_REGISTRY_MAX} records — the oldest finished
 * agents go first, and an agent that is running, or is an ancestor of a kept
 * agent, is never dropped (the bound may then be exceeded). Only the newest
 * {@link AGENT_LEDGER_KEEP} finished agents keep their task ledgers.
 *
 * Pure functions over plain data; the session owns the object and persists it.
 */

import { type AgentTreeEvent, normalizeAgentId } from '@soma/slack/agent-tree';
import {
  applyTodoList,
  emptyTaskLedger,
  recordAgentToolCall,
  sanitizeTaskLedger,
  stampWorkLogTask,
  type TaskLedger,
  type TodoInput,
} from './task-ledger';

export type AgentStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'unknown';

/** Tokens and API-equivalent cost of a set of API calls. */
export interface SpendTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  costUsd: number;
}

/**
 * Version of the spend calculation (`agent-spend.ts`: what counts as a call,
 * the zero-usage estimate, the price table). A spend sealed under another
 * version is unsealed on restore, so the current calculation re-reads it.
 * Bump it whenever the calculation or the prices change.
 */
// 4 (#813): a spend records the agent's model — older sealed spends are re-read once to get it.
// 5 (2026-11-10): price rows for Fable 5.2, gpt-6.1-terra, gpt-6-sol / gpt-6-luna and grok-4.5–4.7
// (before, they were priced at Fable 5's or the Sonnet fallback rates) — sealed spends are re-read.
// 6 (2026-11-10): price rows for Sonnet 5.5 and Haiku 5.5 (before, the Sonnet fallback) — re-read.
// 7 (2026-11-18): price rows for gpt-6.2-sol and gpt-6.2-astra (before, the Sonnet fallback) — re-read.
// 8 (2026-12-13): price row for gpt-6.3-astra / gpt-6.3 (before, the Sonnet fallback) — re-read.
// 9 (2026-12-22): price rows for Opus 5.6 (before, Opus 5's rates) and Sonnet 5.6 (before, the Sonnet fallback) — re-read.
export const SPEND_CALC_VERSION = 9;

/**
 * What one subagent spent: its own API calls, read from its transcript
 * (`agent-spend.ts`). A nested subagent with a record of its own keeps its
 * calls there; one with no record (started in the foreground by a subagent —
 * the host never sees it) is counted here, on the nearest agent above it.
 */
export interface AgentSpend extends SpendTotals {
  /** API calls counted (one per message id). */
  calls: number;
  /** Models the price table does not know — priced at the fallback rate, so the cost is an estimate. */
  unpricedModels?: string[];
  /** Calls whose usage the transcript left all-zero, estimated from the calls around them (`agent-spend.ts`). */
  estimatedCalls?: number;
  /** {@link SPEND_CALC_VERSION} the spend was calculated with. */
  version?: number;
  /** Subagents without a record of their own whose calls are counted here (`agent-spend.ts`). */
  nestedAgents?: number;
  /**
   * soma-work#813 — the model that did most of the agent's work (the most tokens), as its transcript names it. The
   * dashboard draws its maker's mark on the agent.
   */
  model?: string;
}

/** The subagents' spend added up (records still kept plus those the cap dropped). */
export interface SubagentSpendSum extends SpendTotals {
  /** Subagents counted. */
  agents: number;
  /** Some of it was priced at the fallback rate. */
  unpriced?: true;
  /** Some of it was estimated (calls recorded without usage). */
  estimated?: true;
}

export interface AgentRecord {
  /** The id of the tool call that started the agent. */
  id: string;
  /** Spawn order in the session, 1-based (`A1`, `A2`, …); never reused. */
  n: number;
  /** The agent that started it; absent = the main agent. */
  parentId?: string;
  /** `subagent_type` (or the spawning tool's name for a non-Agent spawner). */
  type?: string;
  description?: string;
  background?: boolean;
  status: AgentStatus;
  startedAt: number;
  /** When it ended — or, for `unknown`, when we lost sight of it. */
  endedAt?: number;
  /** Tool calls the agent made: the larger of the two counts below (never their sum). */
  toolCalls: number;
  /** Its `tool` work-log entries seen so far. */
  loggedTools?: number;
  /** The SDK's own cumulative count (task_progress / settle / Agent outcome). */
  reportedTools?: number;
  lastTool?: string;
  /**
   * The SDK's `total_tokens` for the run — the size of its last context, NOT
   * what it spent (see `spend`). Kept as the SDK sent it; never shown as spend.
   */
  tokens?: number;
  /** What it spent — its own API calls, from its transcript. */
  spend?: AgentSpend;
  /** The SDK session it ran in (where its transcript lives). */
  sdkSessionId?: string;
  /** `spend` is final: read after the agent ended and its turn closed. */
  spendFinal?: true;
  /**
   * RN-8a — a node card's agent only: the mirror generation (`start`) of each transcript the final spend was read
   * from, by its mirror name. A file sealed again under another start makes the spend read again (review R3 of #1627).
   */
  spendFinalStarts?: Record<string, string>;
  /** Run time the SDK reported. */
  durationMs?: number;
  /** The SDK's one-line summary (progress summary, or the settle's). */
  summary?: string;
  /** The SDK task id, once `task_started` named it. */
  taskId?: string;
  /** The status came from the SDK's settle (not inferred). */
  settled?: true;
  /** Its own TodoWrite lists. */
  ledger?: TaskLedger;
}

/**
 * The main agent's own counts — the root node of the session's agent tree.
 * Same rule as a subagent's logged tools: one per `tool` work-log entry it made.
 */
export interface AgentRootStats {
  toolCalls: number;
  lastTool?: string;
  /** When it made that call (ms): a tool from a turn before the latest instruction is not what it does now. */
  lastToolAt?: number;
}

export interface AgentRegistry {
  /** The number the next new agent gets. */
  nextN: number;
  /** Oldest first. */
  agents: AgentRecord[];
  /** The main agent (absent until it calls a tool). */
  root?: AgentRootStats;
  /** The spend of the records {@link AGENT_REGISTRY_MAX} dropped — so the subagents' sum never shrinks. */
  prunedSpend?: SubagentSpendSum;
}

export const AGENT_REGISTRY_MAX = 100;
export const AGENT_LEDGER_KEEP = 40;
/** How long an ended record whose spend was never read is kept over the cap. */
const UNREAD_KEEP_MS = 24 * 60 * 60 * 1000;
const TEXT_MAX = 300;
const TYPE_MAX = 80;
const STATUSES = new Set<AgentStatus>(['running', 'completed', 'failed', 'stopped', 'unknown']);

const clip = (v: string, max: number) => (v.length > max ? v.slice(0, max) : v);

/** The holder the registry lives on: a session (or a test double). */
export interface AgentHolder {
  agents?: AgentRegistry;
  taskLedger?: TaskLedger;
}

export function agentById(reg: AgentRegistry | undefined, rawId: string | undefined): AgentRecord | undefined {
  if (!reg || !rawId) return undefined;
  const id = normalizeAgentId(rawId);
  for (const a of reg.agents) if (a.id === id) return a;
  return undefined;
}

function agentByTaskId(reg: AgentRegistry, taskId: string): AgentRecord | undefined {
  for (const a of reg.agents) if (a.taskId === taskId) return a;
  return undefined;
}

function ensureRegistry(h: AgentHolder): AgentRegistry {
  if (!h.agents) h.agents = { nextN: 1, agents: [] };
  return h.agents;
}

function isFinished(a: AgentRecord): boolean {
  return a.status !== 'running';
}

/** Create the agent `id` if it is new. Returns it and whether it was created. */
function ensureAgent(h: AgentHolder, rawId: string, ts: number): { agent: AgentRecord; created: boolean } {
  const id = normalizeAgentId(rawId);
  const reg = ensureRegistry(h);
  const known = agentById(reg, id);
  if (known) return { agent: known, created: false };
  const agent: AgentRecord = { id, n: reg.nextN++, status: 'running', startedAt: ts, toolCalls: 0 };
  reg.agents.push(agent);
  return { agent, created: true };
}

/** Fill a field only when it is still empty (a later, thinner report never erases what we know). */
function fill<K extends 'type' | 'description' | 'parentId'>(a: AgentRecord, key: K, v: unknown, max: number): boolean {
  if (a[key] !== undefined || typeof v !== 'string' || !v) return false;
  a[key] = clip(v, max) as AgentRecord[K];
  return true;
}

/** Two observations of one count (our log, the SDK's report): show the larger, never the sum (review R4). */
function setTools(a: AgentRecord, logged: number | undefined, reported: number | undefined): boolean {
  if (logged !== undefined) a.loggedTools = logged;
  if (reported !== undefined) a.reportedTools = Math.max(a.reportedTools ?? 0, reported);
  const next = Math.max(a.loggedTools ?? 0, a.reportedTools ?? 0);
  if (next === a.toolCalls) return false;
  a.toolCalls = next;
  return true;
}

function finish(a: AgentRecord, status: AgentStatus, ts: number): boolean {
  if (a.status === status && a.endedAt !== undefined) return false;
  a.status = status;
  a.endedAt = ts;
  return true;
}

/**
 * Fold one event into the holder's registry (in place). Returns whether
 * anything changed (the host pushes the card only then).
 */
export function applyAgentEvent(h: AgentHolder, event: AgentTreeEvent): boolean {
  const changed = applyOne(h, event);
  // Bounds after the record is complete (parent known) and after every end (review R5).
  if (changed && h.agents) enforceBounds(h.agents);
  return changed;
}

/**
 * The agent is active again (resumed by SendMessage, alive after we lost
 * sight of it, or reporting late): its transcript may grow, so a sealed spend
 * is read again (`agent-spend.ts`).
 */
function unseal(agent: AgentRecord): boolean {
  if (!agent.spendFinal) return false;
  delete agent.spendFinal;
  delete agent.spendFinalStarts;
  return true;
}

function applyOne(h: AgentHolder, event: AgentTreeEvent): boolean {
  if (event.kind !== 'turn_end' && h.agents) {
    const seen =
      agentById(h.agents, event.agentId) ??
      (event.kind === 'lifecycle' && event.taskId ? agentByTaskId(h.agents, event.taskId) : undefined);
    if (seen) unseal(seen);
  }
  switch (event.kind) {
    case 'spawn': {
      const { agent, created } = ensureAgent(h, event.agentId, event.ts);
      let changed = created;
      changed =
        fill(agent, 'parentId', event.parentAgentId ? normalizeAgentId(event.parentAgentId) : undefined, TEXT_MAX) ||
        changed;
      changed = fill(agent, 'type', event.agentType, TYPE_MAX) || changed;
      changed = fill(agent, 'description', event.description, TEXT_MAX) || changed;
      if (event.background === true && agent.background !== true) {
        agent.background = true;
        changed = true;
      } else if (event.background === false && agent.background === undefined) {
        agent.background = false;
        changed = true;
      }
      return changed;
    }
    case 'todos': {
      if (!Array.isArray(event.todos)) return false;
      const { agent } = ensureAgent(h, event.agentId, event.ts);
      agent.ledger = applyTodoList(agent.ledger, event.todos as TodoInput[], event.ts);
      return true;
    }
    case 'returned': {
      const agent = agentById(h.agents, event.agentId);
      if (!agent) return false;
      if (event.ack) {
        if (agent.background === true) return false;
        agent.background = true;
        return true;
      }
      let changed = event.toolUses !== undefined ? setTools(agent, undefined, event.toolUses) : false;
      if (event.durationMs !== undefined && agent.durationMs !== event.durationMs) {
        agent.durationMs = event.durationMs;
        changed = true;
      }
      // The SDK's settle outranks a tool result.
      if (agent.settled) return changed;
      if (agent.status === 'running' || agent.status === 'unknown') {
        changed = finish(agent, event.ok ? 'completed' : 'failed', event.ts) || changed;
      }
      return changed;
    }
    case 'lifecycle': {
      if (event.taskType && event.taskType !== 'local_agent') return false;
      const reg = h.agents;
      if (!reg) return false;
      const agent = agentById(reg, event.agentId) ?? agentByTaskId(reg, event.taskId);
      if (!agent) return false;
      let changed = false;
      if (!agent.taskId && event.taskId) {
        agent.taskId = event.taskId;
        changed = true;
      }
      changed = fill(agent, 'type', event.agentType, TYPE_MAX) || changed;
      changed = fill(agent, 'description', event.description, TEXT_MAX) || changed;
      if (event.background === true && agent.background !== true) {
        agent.background = true;
        changed = true;
      }
      if (event.summary) {
        const summary = clip(event.summary, TEXT_MAX);
        if (agent.summary !== summary) {
          agent.summary = summary;
          changed = true;
        }
      }
      if (event.lastTool && agent.lastTool !== event.lastTool) {
        agent.lastTool = clip(event.lastTool, TYPE_MAX);
        changed = true;
      }
      if (event.usage) {
        if (event.usage.totalTokens > 0 && agent.tokens !== event.usage.totalTokens) {
          agent.tokens = event.usage.totalTokens;
          changed = true;
        }
        if (event.usage.durationMs > 0 && agent.durationMs !== event.usage.durationMs) {
          agent.durationMs = event.usage.durationMs;
          changed = true;
        }
        if (event.usage.toolUses > 0) changed = setTools(agent, undefined, event.usage.toolUses) || changed;
      }
      if (event.phase === 'settled' && event.status) {
        agent.settled = true;
        changed = finish(agent, event.status, event.ts) || changed;
      } else if (agent.status === 'unknown' && !agent.settled) {
        // Seen again: it is alive.
        agent.status = 'running';
        agent.endedAt = undefined;
        changed = true;
      } else if (
        event.phase === 'started' &&
        agent.status !== 'running' &&
        (event.resumed === true || agent.status === 'stopped')
      ) {
        // #966 — the agent was resumed: it runs again, so the next restart can name it. A
        // `SendMessage` result that resumed it (`resumed`) revives it from any finished status; a
        // bare start revives only a `stopped` agent (the SDK registers a resumed subagent anew) —
        // a completed or failed one is not revived by a start alone.
        agent.status = 'running';
        agent.endedAt = undefined;
        delete agent.settled;
        changed = true;
      }
      return changed;
    }
    case 'turn_end': {
      let changed = false;
      for (const a of h.agents?.agents ?? []) {
        if (a.status === 'running' && a.background !== true) changed = finish(a, 'unknown', event.ts) || changed;
      }
      return changed;
    }
  }
}

/**
 * Stamp a work-log entry with the task in progress of the agent that made it
 * (the main agent's ledger when it has no `agentId`) and count a `tool` entry
 * on that agent. An entry of an agent the registry has never seen creates a
 * placeholder record, so its log stays reachable. Returns the stamped copy.
 */
export function stampWorkLogAgent<E extends { kind: string; tool?: string; agentId?: string }>(
  h: AgentHolder,
  entry: E,
  now: number,
): E & { taskId?: string; taskTitle?: string } {
  // Work before the model's first TodoWrite is held on the ledger too (review R1).
  if (entry.kind === 'tool' && !h.taskLedger) h.taskLedger = emptyTaskLedger(now);
  if (!entry.agentId) {
    if (entry.kind === 'tool') {
      const reg = ensureRegistry(h);
      const root: AgentRootStats = reg.root ?? { toolCalls: 0 };
      root.toolCalls += 1;
      if (entry.tool) {
        root.lastTool = clip(String(entry.tool), TYPE_MAX);
        root.lastToolAt = now;
      }
      reg.root = root;
    }
    return stampWorkLogTask(h.taskLedger, entry);
  }
  const { agent, created } = ensureAgent(h, entry.agentId, now);
  unseal(agent);
  if (entry.kind === 'tool') {
    setTools(agent, (agent.loggedTools ?? 0) + 1, undefined);
    if (entry.tool) agent.lastTool = clip(String(entry.tool), TYPE_MAX);
    // 2026-10-29 T5: a subagent works for the main task that is in progress —
    // its tool calls count there too (as the subagents' share, not the main agent's).
    recordAgentToolCall(h.taskLedger);
  }
  if (created && h.agents) enforceBounds(h.agents);
  return stampWorkLogTask(agent.ledger, entry);
}

/** A subagent a restart stopped, named in the restart resume so the model can pick it up (#966). */
export interface StoppedAgentRef {
  /** Spawn order (`A3`). */
  n: number;
  /** The SDK task id — the agent ID `SendMessage` resumes. */
  taskId: string;
  type?: string;
  description?: string;
}

/** At most this many stopped agents are carried to the resume (the newest). */
export const STOPPED_AGENTS_MAX = 8;

/**
 * #966 — the agents a restart stopped: in a registry read back from disk, the
 * top-level agents still marked `running` (a nested one is its parent's to
 * resume) that have an SDK task id, the id `SendMessage` takes. Read BEFORE
 * {@link loseRunningAgents} marks them `unknown`. `before`: those the previous boot was to name, in a resume that was cut
 * before its prompt was read (`session.cutAgents`, as the file has it), but for one that finished since.
 */
export function stoppedAgentsOf(reg: AgentRegistry | undefined, before?: unknown): StoppedAgentRef[] {
  const text = (value: unknown) => (typeof value === 'string' && value.length > 0 ? value : undefined);
  const running = (reg?.agents ?? []).filter((a) => a.status === 'running' && !a.parentId);
  const refs = new Map<string, StoppedAgentRef>();
  for (const a of [...(Array.isArray(before) ? before : []), ...running]) {
    const [n, taskId] = [finitePositive(a?.n), text(a?.taskId)];
    const [type, description] = [text(a?.type), text(a?.description)];
    if (!n || !taskId || reg?.agents.some((known) => known.taskId === taskId && known.status === 'completed')) continue;
    refs.set(taskId, { n, taskId, ...(type ? { type } : {}), ...(description ? { description } : {}) });
  }
  return [...refs.values()].slice(-STOPPED_AGENTS_MAX);
}

/** One line of model-written text: no line breaks, quotes or backticks, clipped. */
function oneLine(text: string, max: number): string {
  const flat = text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[`"]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The resume's lines for {@link stoppedAgentsOf}:
 * `- A3 general-purpose "Build ui-working element" — agent ID afa413d9893ddb0c3`.
 * The type and description are model-written, so each is kept to one clipped line.
 */
export function formatStoppedAgents(agents: StoppedAgentRef[] | undefined): string[] {
  return (agents ?? []).slice(0, STOPPED_AGENTS_MAX).map((a) => {
    const type = a.type ? ` ${oneLine(a.type, 40)}` : '';
    const description = a.description ? ` "${oneLine(a.description, 80)}"` : '';
    return `- A${a.n}${type}${description} — agent ID ${oneLine(a.taskId, 80)}`;
  });
}

/** After a restart: every agent still marked running is out of sight. Returns a copy. */
export function loseRunningAgents(reg: AgentRegistry | undefined, now: number): AgentRegistry | undefined {
  if (!reg) return undefined;
  const out: AgentRegistry = {
    nextN: reg.nextN,
    agents: reg.agents.map((a) => (a.status === 'running' ? { ...a, status: 'unknown', endedAt: now } : a)),
  };
  if (reg.root) out.root = { ...reg.root };
  if (reg.prunedSpend) out.prunedSpend = { ...reg.prunedSpend };
  // Nothing runs now: an excess the running agents held is released.
  enforceBounds(out);
  return out;
}

function enforceBounds(reg: AgentRegistry): void {
  // Ledgers: only the newest AGENT_LEDGER_KEEP finished agents keep theirs.
  let finishedSeen = 0;
  for (let i = reg.agents.length - 1; i >= 0; i--) {
    const a = reg.agents[i];
    if (!isFinished(a)) continue;
    finishedSeen++;
    if (finishedSeen > AGENT_LEDGER_KEEP && a.ledger) a.ledger = undefined;
  }
  if (reg.agents.length <= AGENT_REGISTRY_MAX) return;
  const byId = new Map(reg.agents.map((a) => [a.id, a]));
  const pinned = new Set<string>();
  for (const a of reg.agents) {
    if (isFinished(a)) continue;
    // A running agent and every ancestor it hangs from.
    let cur: AgentRecord | undefined = a;
    while (cur && !pinned.has(cur.id)) {
      pinned.add(cur.id);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
  }
  // Oldest first, and only a record whose spend is settled (sealed, or never
  // had a transcript): one whose final spend is still to be read stays until
  // the turn end seals it — dropping it would lose that spend for good. A
  // record unread a day after it ended (its transcript cannot be read) goes.
  const now = Date.now();
  const settled = (a: AgentRecord) =>
    a.spendFinal === true || !a.taskId || (a.endedAt !== undefined && now - a.endedAt > UNREAD_KEEP_MS);
  const drop = new Set<string>();
  let excess = reg.agents.length - AGENT_REGISTRY_MAX;
  for (const a of reg.agents) {
    if (excess <= 0) break;
    if (pinned.has(a.id) || !settled(a)) continue;
    drop.add(a.id);
    excess--;
  }
  if (!drop.size) return;
  reg.agents = reg.agents.filter((a) => {
    if (!drop.has(a.id)) return true;
    if (a.spend) reg.prunedSpend = addSpend(reg.prunedSpend, a.spend, a.spend.unpricedModels?.length ? 1 : 0);
    return false;
  });
}

function addSpend(
  sum: SubagentSpendSum | undefined,
  s: SpendTotals & { estimatedCalls?: number },
  unpriced: number,
): SubagentSpendSum {
  const out: SubagentSpendSum = sum
    ? { ...sum }
    : { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, costUsd: 0, agents: 0 };
  out.inputTokens += s.inputTokens;
  out.outputTokens += s.outputTokens;
  out.cacheReadTokens += s.cacheReadTokens;
  out.cacheCreateTokens += s.cacheCreateTokens;
  out.costUsd += s.costUsd;
  out.agents += 1;
  if (unpriced) out.unpriced = true;
  if (s.estimatedCalls) out.estimated = true;
  return out;
}

/**
 * The subagents' spend added up — every record that has one, plus what the
 * record cap dropped. Undefined when no subagent spend is known. A sum of
 * disjoint spends (each record holds only its own calls), so nothing is
 * counted twice.
 */
export function subagentSpendOf(reg: AgentRegistry | undefined): SubagentSpendSum | undefined {
  if (!reg) return undefined;
  let sum: SubagentSpendSum | undefined = reg.prunedSpend ? { ...reg.prunedSpend } : undefined;
  for (const a of reg.agents) if (a.spend) sum = addSpend(sum, a.spend, a.spend.unpricedModels?.length ? 1 : 0);
  return sum;
}

function finitePositive(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}

/** Restore a persisted registry. Anything that is not one reads as none; bad records are dropped. */
export function sanitizeAgentRegistry(raw: unknown): AgentRegistry | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const nextN = finitePositive(r.nextN);
  if (!nextN || !Array.isArray(r.agents)) return undefined;
  const agents: AgentRecord[] = [];
  const seen = new Set<string>();
  for (const item of r.agents) {
    if (!item || typeof item !== 'object') continue;
    const a = item as Record<string, unknown>;
    const n = finitePositive(a.n);
    const startedAt = finitePositive(a.startedAt);
    if (typeof a.id !== 'string' || !a.id || seen.has(a.id) || !n || !startedAt) continue;
    seen.add(a.id);
    const rec: AgentRecord = {
      id: normalizeAgentId(a.id),
      n: Math.floor(n),
      status: STATUSES.has(a.status as AgentStatus) ? (a.status as AgentStatus) : 'unknown',
      startedAt,
      toolCalls: Math.floor(finitePositive(a.toolCalls) ?? 0),
    };
    if (typeof a.parentId === 'string' && a.parentId) rec.parentId = normalizeAgentId(a.parentId);
    if (typeof a.type === 'string' && a.type) rec.type = clip(a.type, TYPE_MAX);
    if (typeof a.description === 'string' && a.description) rec.description = clip(a.description, TEXT_MAX);
    if (typeof a.background === 'boolean') rec.background = a.background;
    const endedAt = finitePositive(a.endedAt);
    if (endedAt) rec.endedAt = endedAt;
    if (typeof a.lastTool === 'string' && a.lastTool) rec.lastTool = clip(a.lastTool, TYPE_MAX);
    const tokens = finitePositive(a.tokens);
    if (tokens) rec.tokens = tokens;
    const durationMs = finitePositive(a.durationMs);
    if (durationMs) rec.durationMs = durationMs;
    if (typeof a.summary === 'string' && a.summary) rec.summary = clip(a.summary, TEXT_MAX);
    if (typeof a.taskId === 'string' && a.taskId) rec.taskId = clip(a.taskId, TYPE_MAX);
    if (a.settled === true) rec.settled = true;
    const logged = finitePositive(a.loggedTools);
    if (logged) rec.loggedTools = Math.floor(logged);
    const reported = finitePositive(a.reportedTools);
    if (reported) rec.reportedTools = Math.floor(reported);
    // A record from before the two counts were kept: its count was the log's.
    if (rec.loggedTools === undefined && rec.reportedTools === undefined && rec.toolCalls > 0)
      rec.loggedTools = rec.toolCalls;
    const spend = sanitizeSpend(a.spend);
    if (spend) {
      const calls = finiteNonNegative((a.spend as Record<string, unknown>).calls);
      rec.spend = { ...spend, calls: Math.floor(calls ?? 0) };
      const est = finiteNonNegative((a.spend as Record<string, unknown>).estimatedCalls);
      if (est) rec.spend.estimatedCalls = Math.min(Math.floor(est), rec.spend.calls);
      const version = finitePositive((a.spend as Record<string, unknown>).version);
      if (version) rec.spend.version = Math.floor(version);
      const nested = finitePositive((a.spend as Record<string, unknown>).nestedAgents);
      if (nested) rec.spend.nestedAgents = Math.min(Math.floor(nested), 10_000);
      const model = (a.spend as Record<string, unknown>).model;
      if (typeof model === 'string' && model) rec.spend.model = clip(model, TYPE_MAX);
      const unpriced = (a.spend as Record<string, unknown>).unpricedModels;
      if (Array.isArray(unpriced)) {
        const names = unpriced.filter((m): m is string => typeof m === 'string' && m.length > 0).slice(0, 10);
        if (names.length) rec.spend.unpricedModels = names.map((m) => clip(m, TYPE_MAX));
      }
    }
    if (typeof a.sdkSessionId === 'string' && a.sdkSessionId) rec.sdkSessionId = clip(a.sdkSessionId, TYPE_MAX);
    // A seal holds only for the current calculation: an older one is re-read.
    if (a.spendFinal === true && rec.spend?.version === SPEND_CALC_VERSION) {
      rec.spendFinal = true;
      const starts = a.spendFinalStarts;
      if (starts && typeof starts === 'object' && !Array.isArray(starts)) {
        const kept = Object.entries(starts as Record<string, unknown>)
          .filter((e): e is [string, string] => typeof e[1] === 'string' && e[0].length <= 256 && e[1].length <= 8192)
          .slice(0, 512);
        if (kept.length) rec.spendFinalStarts = Object.fromEntries(kept);
      }
    }
    const ledger = sanitizeTaskLedger(a.ledger);
    if (ledger) rec.ledger = ledger;
    agents.push(rec);
  }
  // Never hand out a spawn number that is already taken.
  const highest = agents.reduce((m, a) => Math.max(m, a.n), 0);
  const reg: AgentRegistry = { nextN: Math.max(Math.floor(nextN), highest + 1), agents };
  const root = sanitizeRootStats(r.root);
  if (root) reg.root = root;
  const pruned = sanitizeSpend(r.prunedSpend);
  const prunedAgents = r.prunedSpend ? finitePositive((r.prunedSpend as Record<string, unknown>).agents) : undefined;
  if (pruned && prunedAgents) {
    reg.prunedSpend = { ...pruned, agents: Math.floor(prunedAgents) };
    if ((r.prunedSpend as Record<string, unknown>).unpriced === true) reg.prunedSpend.unpriced = true;
    if ((r.prunedSpend as Record<string, unknown>).estimated === true) reg.prunedSpend.estimated = true;
  }
  enforceBounds(reg);
  return reg;
}

function finiteNonNegative(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** The five spend counters, all finite and ≥ 0 — or nothing. */
function sanitizeSpend(raw: unknown): SpendTotals | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const fields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens', 'costUsd'] as const;
  const out = {} as SpendTotals;
  for (const f of fields) {
    const v = finiteNonNegative(r[f]);
    if (v === undefined) return undefined;
    out[f] = v;
  }
  return out;
}

function sanitizeRootStats(raw: unknown): AgentRootStats | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const toolCalls = finitePositive(r.toolCalls);
  if (!toolCalls) return undefined;
  const out: AgentRootStats = { toolCalls: Math.floor(toolCalls) };
  if (typeof r.lastTool === 'string' && r.lastTool) out.lastTool = clip(r.lastTool, TYPE_MAX);
  const at = finitePositive(r.lastToolAt);
  if (at) out.lastToolAt = Math.floor(at);
  return out;
}
