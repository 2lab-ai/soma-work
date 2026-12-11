/**
 * Lane names (.prd/36 v2 D11) and `config.json#workQueues`.
 *
 * A lane is named by the work that uses it — `qa-dev2`, `deploy-stage0` — and exists from its first entry: nothing
 * has to be configured before a session lines up (SSOT_4 "미리 설정된게 아니라"). A name is lower case,
 * `[a-z0-9][a-z0-9._-]{0,47}`. The first form (`<lane>:<env>`, .prd/36 v1) still reads: `qa:dev2` is `qa-dev2`, and
 * a deploy branch as the environment (`deploy:deploy/<env>`, `refs/heads/…`) is the environment.
 *
 * `config.json#workQueues` only pins lanes: a pinned lane is listed (board, settings, `queue_list`) even while it is
 * empty. `{ "deploy": ["dev2"], "qa": ["dev2"] }` pins `deploy-dev2` and `qa-dev2`; the #726 array form still reads.
 * Never throws: a bad entry is skipped with a warning.
 */

import * as fs from 'node:fs';

export const QUEUE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;

/** `refs/heads/deploy/<env>`, `deploy/<ENV>` → `<env>` (the old forms named deploy branches). */
function legacyTarget(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^refs\/heads\//, '')
    .replace(/^deploy\//, '');
}

/**
 * A lane name as a model or a person writes it, in its one spelling: lower case, surrounding space gone, and the
 * v1 `<lane>:<env>` form joined with `-` (the environment without a `refs/heads/` or `deploy/` prefix).
 */
export function normalizeQueueName(raw: string): string {
  const text = raw.trim().toLowerCase();
  const at = text.indexOf(':');
  if (at < 0) return text;
  return `${text.slice(0, at)}-${legacyTarget(text.slice(at + 1))}`;
}

export function isQueueName(name: string): boolean {
  return QUEUE_NAME_RE.test(name);
}

/** The lanes `config.json#workQueues` pins, in order, each once. */
export function parseWorkQueuesConfig(raw: unknown): { queues: string[]; warnings: string[] } {
  const queues: string[] = [];
  const warnings: string[] = [];
  const add = (lane: string, envs: unknown, where: string): void => {
    if (!Array.isArray(envs)) {
      warnings.push(`${where}: expected a list of environments — skipped`);
      return;
    }
    for (const env of envs) {
      const name = typeof env === 'string' ? normalizeQueueName(`${lane}:${env}`) : '';
      if (!isQueueName(name) || !lane.trim() || typeof env !== 'string' || !env.trim()) {
        warnings.push(`${where}: "${lane}" × "${String(env)}" is not a short lower-case name — skipped`);
        continue;
      }
      if (!queues.includes(name)) queues.push(name);
    }
  };

  if (raw === undefined || raw === null) return { queues, warnings };
  if (Array.isArray(raw)) {
    // `[]` was the #726 way to turn the queue off: nothing pinned, nothing to warn about.
    if (raw.length === 0) return { queues, warnings };
    warnings.push('workQueues: the old array form — write { "<lane>": ["<env>", …] } instead');
    raw.forEach((entry, i) => {
      const e = (entry ?? {}) as Record<string, unknown>;
      add(typeof e.workflow === 'string' ? e.workflow : '', e.targets, `workQueues[${i}]`);
    });
    return { queues, warnings };
  }
  if (typeof raw !== 'object') {
    warnings.push('workQueues: expected { "<lane>": ["<env>", …] } — nothing pinned');
    return { queues, warnings };
  }
  for (const [lane, envs] of Object.entries(raw as Record<string, unknown>)) add(lane, envs, `workQueues.${lane}`);
  return { queues, warnings };
}

/**
 * The lanes `config.json#workQueues` pins, re-read when the file changes. A config that cannot be read keeps the last
 * good list (and pins nothing before the first good read): pinning only decides what is listed while empty, never
 * whether a lane can be used.
 */
export function readPinnedQueuesFromConfigFile(
  configFile: string | undefined,
  warn?: (message: string) => void,
): () => readonly string[] {
  let good: { mtimeMs: number; queues: string[] } | undefined;
  return () => {
    if (!configFile) return [];
    try {
      const mtimeMs = fs.statSync(configFile).mtimeMs;
      if (good?.mtimeMs === mtimeMs) return good.queues;
      const raw: unknown = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      const parsed = parseWorkQueuesConfig(
        raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>).workQueues : undefined,
      );
      for (const warning of parsed.warnings) warn?.(`config.json ${warning}`);
      good = { mtimeMs, queues: parsed.queues };
      return parsed.queues;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        warn?.(`config.json unreadable — keeping the last pinned lanes: ${(error as Error)?.message}`);
      }
      return good?.queues ?? [];
    }
  };
}

/**
 * Where a lane's QA batches get their channel thread, `config.json#workQueueThreads`:
 * `{ "qa-staging": { "channel": "C0QATHRD01", "mention": "<!subteam^S…|qa-team>", "browse": "https://…/browse" } }`.
 * - `channel` — a channel id; the host's bot posts the root there (it must be a member).
 * - `mention` — who is called once when a run really starts, and once more by its result reply when that run ends with
 *   issues left: a user group `<!subteam^S…>` (optionally `|name`) or a user `<@U…>`. A run that never started, or
 *   whose root opened only after it ended, calls nobody. The calls are thread replies, where `<!here>`, `<!channel>`
 *   and `<!everyone>` notify nobody — they are left out with a warning. Absent: the replies go without one.
 * - `browse` — where a Jira key links (`<browse>/<KEY>`); GitHub keys always link to github.com.
 * - `allow` — who may open the lane's channel thread besides the host's admins and environment users (`env:<name>`):
 *   Slack user ids (`U…`/`W…`) or `env:<name>`. Anyone else can still line up; their entry just gets no thread.
 * A lane that is not here gets no thread. A bad entry is skipped with a warning — nothing raw reaches Slack.
 */
export interface LaneThreadConfig {
  channel: string;
  mention?: string;
  browse?: string;
  allow?: string[];
}

const CHANNEL_ID_RE = /^[CG][A-Z0-9]{6,20}$/;
const MENTION_RE = /^(<!subteam\^S[A-Z0-9]{6,20}(\|[A-Za-z0-9._-]{1,40})?>|<@[UW][A-Z0-9]{6,20}>)$/;
/** Channel-wide mentions: they notify nobody from a thread reply, where the start call goes. */
const CHANNEL_WIDE_RE = /^<!(here|channel|everyone)(\|[^>]*)?>$/;
const BROWSE_RE = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._~/-]*)?$/;
const PRODUCER_RE = /^([UW][A-Z0-9]{6,20}|env:[a-z0-9][a-z0-9._-]{0,47})$/;

export function parseLaneThreadsConfig(raw: unknown): {
  threads: Record<string, LaneThreadConfig>;
  warnings: string[];
} {
  const threads: Record<string, LaneThreadConfig> = {};
  const warnings: string[] = [];
  if (raw === undefined || raw === null) return { threads, warnings };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push('workQueueThreads: expected { "<lane>": { "channel": "C…" } } — no lane posts a thread');
    return { threads, warnings };
  }
  for (const [laneRaw, value] of Object.entries(raw as Record<string, unknown>)) {
    const lane = normalizeQueueName(laneRaw);
    const where = `workQueueThreads.${laneRaw}`;
    const v = (value ?? {}) as Record<string, unknown>;
    if (!isQueueName(lane)) {
      warnings.push(`${where}: not a lane name — skipped`);
      continue;
    }
    const channel = typeof v.channel === 'string' ? v.channel.trim() : '';
    if (!CHANNEL_ID_RE.test(channel)) {
      warnings.push(`${where}.channel: a channel id (C…) — skipped`);
      continue;
    }
    const entry: LaneThreadConfig = { channel };
    if (v.mention !== undefined) {
      const mention = typeof v.mention === 'string' ? v.mention.trim() : '';
      if (MENTION_RE.test(mention)) entry.mention = mention;
      else if (CHANNEL_WIDE_RE.test(mention)) {
        warnings.push(
          `${where}.mention: ${mention} notifies nobody from a thread reply — left out (write <!subteam^S…> or <@U…>)`,
        );
      } else warnings.push(`${where}.mention: write <!subteam^S…> or <@U…> — left out`);
    }
    if (v.browse !== undefined) {
      const browse = typeof v.browse === 'string' ? v.browse.trim().replace(/\/+$/, '') : '';
      if (BROWSE_RE.test(browse)) entry.browse = browse;
      else warnings.push(`${where}.browse: an https link (…/browse) — left out`);
    }
    if (v.allow !== undefined) {
      const list = Array.isArray(v.allow) ? v.allow : [];
      const allow = list
        .filter((u): u is string => typeof u === 'string' && PRODUCER_RE.test(u.trim()))
        .map((u) => u.trim());
      if (allow.length !== list.length || !Array.isArray(v.allow)) {
        warnings.push(`${where}.allow: a list of Slack user ids (U…) or env:<name> — bad items left out`);
      }
      if (allow.length > 0) entry.allow = allow;
    }
    threads[lane] = entry;
  }
  return { threads, warnings };
}

/**
 * `config.json#workQueueThreads`, re-read when the file changes. An unreadable config keeps the last good value; before
 * the first good read it throws (the lane threads skip that look) — a config it cannot read is not an empty one. No
 * file at all is no lane.
 */
export function readLaneThreadsFromConfigFile(
  configFile: string | undefined,
  warn?: (message: string) => void,
): () => Readonly<Record<string, LaneThreadConfig>> {
  let good: { mtimeMs: number; threads: Record<string, LaneThreadConfig> } | undefined;
  return () => {
    if (!configFile) return {};
    try {
      const mtimeMs = fs.statSync(configFile).mtimeMs;
      if (good?.mtimeMs === mtimeMs) return good.threads;
      const raw: unknown = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      const parsed = parseLaneThreadsConfig(
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Record<string, unknown>).workQueueThreads
          : undefined,
      );
      for (const warning of parsed.warnings) warn?.(`config.json ${warning}`);
      good = { mtimeMs, threads: parsed.threads };
      return parsed.threads;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return good?.threads ?? {};
      warn?.(`config.json unreadable — keeping the last lane threads: ${(error as Error)?.message}`);
      if (!good) throw error;
      return good.threads;
    }
  };
}
