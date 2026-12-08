/**
 * What a lane entry runs for: the deploy a QA batch covers (`deploy`) and how far the run got
 * (`progress`). The producer — the QA skill that lines up — names both in structured fields; the host never parses a
 * free-text note for them. The host turns them into the lane's channel thread (`src/work-queue/lane-threads.ts`).
 *
 * Every value that reaches a Slack message is checked here to a shape that carries no markup: a repo, a branch, a
 * commit, a version, a work key, an http(s) link without `<`, `>` or `|`, a Slack user or user-group ID.
 */
import { normalizeWorkKey } from './keys';

export interface WorkQueueDeploy {
  /** `owner/name`. */
  repo: string;
  /** The branch deployed to, e.g. `deploy/staging`. */
  target: string;
  /** The previous deploy's commit (7–40 hex), when the producer knows it. */
  before?: string;
  /** The deployed commit (7–40 hex). */
  after: string;
  /** The deployed version, e.g. `1.4.2`, when the producer knows it. */
  version?: string;
}

export const RUN_ISSUE_STATUSES = ['waiting', 'running', 'passed', 'failed', 'blocked', 'skipped'] as const;
export type RunIssueStatus = (typeof RUN_ISSUE_STATUSES)[number];

export interface RunIssue {
  key: string;
  status: RunIssueStatus;
  /**
   * The people who must act on this issue (its owner, say), as the producer names them: Slack user (`U…` / `W…`) or
   * user-group (`S…`) IDs, at most {@link RUN_NOTIFY_MAX}, each once, in the producer's order. The host mentions them
   * once, in the run's result reply — who they are and whom to fall back on is the producer's to know, never the
   * host's. Stored only when there is someone to mention: a kept progress never holds an empty list.
   */
  notify?: string[];
}

/** One progress report as the producer sends it: every field optional, at least one present. */
export interface RunProgressUpdate {
  /** The QA work really started (the producer's own signal, not the lane's promotion). */
  started?: boolean;
  /** Issues this run checks (N). */
  total?: number;
  /** Test cases planned (M). */
  cases?: number;
  issues?: RunIssue[];
  /** The live or final report, an http(s) link. */
  report?: string;
}

export interface WorkQueueProgress extends Omit<RunProgressUpdate, 'started'> {
  /** When the run, holding its lane, said the QA work started (`started`, or the first issue put `running`). */
  startedAt?: number;
  updatedAt?: number;
}

/** Issues one run lists at most. */
export const RUN_ISSUES_MAX = 50;
/** People one issue names at most (`notify`). */
export const RUN_NOTIFY_MAX = 10;
const COUNT_MAX = 100_000;

const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9._][A-Za-z0-9._/-]{0,99}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/;
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,39}$/;
const LINK_RE = /^https?:\/\/[^\s<>|]{1,500}$/;
/** A Slack user (`U…`, `W…`) or user-group (`S…`) ID. */
const NOTIFY_ID_RE = /^[UWS][A-Z0-9]{2,20}$/;

type Parsed<T, K extends string> = ({ ok: true } & Record<K, T>) | { ok: false; message: string };

function str(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/** A deploy as `queue_enter` / `queue_try` name it. */
export function parseRunDeploy(raw: unknown): Parsed<WorkQueueDeploy, 'deploy'> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: '`deploy` is an object: {repo, target, after, before?, version?}.' };
  }
  const r = raw as Record<string, unknown>;
  const repo = str(r.repo);
  const target = str(r.target);
  const after = str(r.after)?.toLowerCase();
  const before = str(r.before)?.toLowerCase();
  const version = str(r.version);
  if (!repo || !REPO_RE.test(repo)) return { ok: false, message: '`deploy.repo` is owner/name.' };
  if (!target || !BRANCH_RE.test(target) || target.includes('..')) {
    return { ok: false, message: '`deploy.target` is the branch deployed to (e.g. deploy/staging).' };
  }
  if (!after || !SHA_RE.test(after)) return { ok: false, message: '`deploy.after` is the deployed commit (hex).' };
  if (r.before !== undefined && (!before || !SHA_RE.test(before))) {
    return { ok: false, message: '`deploy.before` is the previous commit (hex).' };
  }
  if (r.version !== undefined && (!version || !VERSION_RE.test(version))) {
    return { ok: false, message: '`deploy.version` is a version like 1.4.2.' };
  }
  return {
    ok: true,
    deploy: { repo, target, ...(before ? { before } : {}), after, ...(version ? { version } : {}) },
  };
}

/**
 * A stored `notify` read by type: the Slack IDs in it, each once, in order, at most {@link RUN_NOTIFY_MAX} — anything
 * else in it is left out, and a value that is no list reads as nobody. Never throws: the ledger reads progress without
 * checking it, so whoever reads a stored list (the ledger's reader, the host before it writes a mention) reads it
 * through here.
 */
export function readRunNotify(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  for (const id of raw) {
    if (ids.length >= RUN_NOTIFY_MAX) break;
    if (typeof id === 'string' && NOTIFY_ID_RE.test(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** `notify` as a report sends it: every item an ID, at most {@link RUN_NOTIFY_MAX} as sent; kept each once, in order. */
function parseNotify(raw: unknown, key: string): { ok: true; notify: string[] } | { ok: false; message: string } {
  if (!Array.isArray(raw) || raw.length > RUN_NOTIFY_MAX) {
    return { ok: false, message: `\`notify\` is a list of at most ${RUN_NOTIFY_MAX} Slack IDs (${key}).` };
  }
  const notify: string[] = [];
  for (const item of raw) {
    const id = typeof item === 'string' ? item.trim() : '';
    if (!NOTIFY_ID_RE.test(id)) {
      return {
        ok: false,
        message: `Not a Slack user (U…, W…) or user-group (S…) ID in \`notify\` of ${key}: ${String(item).slice(0, 40)}.`,
      };
    }
    if (!notify.includes(id)) notify.push(id);
  }
  return { ok: true, notify };
}

function count(raw: unknown): number | undefined | false {
  if (raw === undefined) return undefined;
  return Number.isInteger(raw) && (raw as number) >= 0 && (raw as number) <= COUNT_MAX ? (raw as number) : false;
}

/** One `queue_progress` report. */
export function parseRunProgress(raw: unknown): Parsed<RunProgressUpdate, 'progress'> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: 'Progress is an object.' };
  const r = raw as Record<string, unknown>;
  const progress: RunProgressUpdate = {};
  if (r.started !== undefined) {
    if (r.started !== true) return { ok: false, message: '`started` is true (the QA work started).' };
    progress.started = true;
  }
  const total = count(r.total);
  if (total === false) return { ok: false, message: '`total` is the number of issues (a whole number ≥ 0).' };
  if (total !== undefined) progress.total = total;
  const cases = count(r.cases);
  if (cases === false) return { ok: false, message: '`cases` is the number of test cases (a whole number ≥ 0).' };
  if (cases !== undefined) progress.cases = cases;
  if (r.issues !== undefined) {
    if (!Array.isArray(r.issues) || r.issues.length > RUN_ISSUES_MAX) {
      return { ok: false, message: `\`issues\` is a list of at most ${RUN_ISSUES_MAX} {key, status, notify?}.` };
    }
    const issues: RunIssue[] = [];
    for (const item of r.issues) {
      const i = (item ?? {}) as Record<string, unknown>;
      const key = typeof i.key === 'string' ? normalizeWorkKey(i.key) : undefined;
      const status = i.status as RunIssueStatus;
      if (!key) return { ok: false, message: `Not a Jira or GitHub key: ${String(i.key)}.` };
      if (!RUN_ISSUE_STATUSES.includes(status)) {
        return { ok: false, message: `\`status\` is one of ${RUN_ISSUE_STATUSES.join(', ')} (${key}).` };
      }
      const at = issues.findIndex((x) => x.key === key);
      // Left out = say nothing about who (the merge keeps the earlier list); a list, even an empty one, replaces it.
      let notify = at >= 0 ? issues[at].notify : undefined;
      if (i.notify !== undefined) {
        const named = parseNotify(i.notify, key);
        if (!named.ok) return named;
        notify = named.notify;
      }
      const issue: RunIssue = { key, status, ...(notify ? { notify } : {}) };
      if (at >= 0) issues[at] = issue;
      else issues.push(issue);
    }
    progress.issues = issues;
  }
  if (r.report !== undefined) {
    const report = str(r.report);
    if (!report || !LINK_RE.test(report)) {
      return { ok: false, message: '`report` is an http(s) link without spaces, <, > or |.' };
    }
    progress.report = report;
  }
  if (Object.keys(progress).length === 0) {
    return { ok: false, message: 'Say what changed: started, total, cases, issues or report.' };
  }
  return { ok: true, progress };
}

/**
 * The progress after one more report: the fields it names replace the old ones, and the issues it names take their
 * new status in place (a key named for the first time goes last). An issue named without `notify` keeps the people it
 * had; with a list it takes that list, and an empty one leaves it with nobody (the field goes). Never drops a key — a
 * report that would take the run past {@link RUN_ISSUES_MAX} issues is refused by the ledger (`setProgress`), not cut
 * here.
 *
 * `held`: the entry holds its lane. Only then can the report be the start of the QA work (`startedAt`) — a run still
 * waiting for its turn has not begun, whatever it says.
 */
export function mergeProgress(
  prev: WorkQueueProgress | undefined,
  update: RunProgressUpdate,
  now: number,
  held: boolean,
): WorkQueueProgress {
  const { updatedAt: _ignored, ...base } = prev ?? {};
  const next: WorkQueueProgress = { ...base };
  // Evidence the QA work began: the producer said so, or it put an issue under QA now. An outcome alone is not —
  // a resumed run reports what an earlier run found before it starts its own work.
  const began = update.started === true || (update.issues ?? []).some((i) => i.status === 'running');
  if (held && began && next.startedAt === undefined) next.startedAt = now;
  if (update.total !== undefined) next.total = update.total;
  if (update.cases !== undefined) next.cases = update.cases;
  if (update.report !== undefined) next.report = update.report;
  if (update.issues) {
    const issues = [...(prev?.issues ?? [])];
    for (const i of update.issues) {
      const at = issues.findIndex((x) => x.key === i.key);
      // Left out: the people it had. A list, even an empty one, replaces them. Either way only IDs are kept.
      const notify = readRunNotify(i.notify !== undefined ? i.notify : at >= 0 ? issues[at].notify : undefined);
      const issue: RunIssue = { key: i.key, status: i.status, ...(notify.length > 0 ? { notify } : {}) };
      if (at >= 0) issues[at] = issue;
      else issues.push(issue);
    }
    next.issues = issues;
  }
  next.updatedAt = now;
  return next;
}
