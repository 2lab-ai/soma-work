/**
 * Lane threads — every QA batch of a configured lane gets one channel thread, kept by the host.
 *
 * All QA runs line up in a lane (`qa-staging`), so the lane is the one place that sees every run start, wait and end —
 * whichever skill runs it and however it ends. A producer names the deploy its batch covers when it enters
 * (`deploy`, structured — the note is never parsed) and reports progress (`queue_progress`). From the ledger the host
 * keeps one root per entry in the lane's channel (`config.json#workQueueThreads`):
 *
 * - **line-up** → the root at once: `<KST> - <target> QA <ver> (<sha7>) · QA 대기 (대기열 n번째)`, N issues, each issue
 *   with its status, the run's own thread link. A turn the lane granted but the producer has not taken up yet reads
 *   `QA 준비 중`.
 * - **really starts** (the producer said `started`, or put an issue `running`, while it holds the lane) →
 *   `QA 진행 중` and one reply that mentions the QA group — once, never before the work starts, and never from a root
 *   opened after its run ended.
 * - **progress** → `총 N 건 / 총 M 케이스 진행중`, each issue's status, the report link (`QA 리포트 (진행 중)` until
 *   the run is closed, then `최종 QA 리포트`).
 * - **stopped on an error** (the host stamped `holderError`: its session waits for its own retry, or its retries ran
 *   out) → the running root says so under its header (`오류로 멈춤`), with the error as the session kept it (secrets
 *   masked) and, while a retry is armed, when it retries; the line goes when the error does.
 * - **every end** → by what the run reported, not by how the lane was freed: all passed `QA 완료`, failures
 *   `QA 완료 — 실패 n`, unfinished `QA 미완` (issues left open, or a reason when no issue passed, failed or blocked —
 *   otherwise the issues decide the label and the reason shows in the result reply), never ran `QA 미실행`, given back
 *   `QA 중단`, nothing reported `QA 종료`; one result reply. A turn the host gave back while its session was stopped
 *   on a model error shows that error (`마지막 오류`) in the closed root and the result reply. A run that ends with
 *   issues left (still waiting, running or blocked — however it ended) lists them in that reply —
 *   the host is the one left to say so when a session dies — and calls the QA group again only when its start call
 *   went out: a run cancelled or ended before it started, or a root opened after its run ended, calls nobody. An
 *   entry that entered and ended between two looks still gets its closed root, so no batch is invisible.
 * - **each issue's people** → an issue may name who must act on it (`notify` in `queue_progress`: Slack user or
 *   user-group IDs — its owner, say; whom to name is the producer's to know, never the host's). The result reply
 *   mentions them, once and nowhere else: at the end of that issue's line among the issues left, and for a settled
 *   issue (passed, failed, skipped) under `확인 요청 n건`. The root, edited on every report, never carries them, and a
 *   run that names nobody gets the reply it always got.
 *
 * Who may open a thread: the host's admins, environment users and the lane's `allow` list (`mayAnnounce`) — a
 * channel announcement with a group mention is not something any session that can line up may make.
 *
 * Delivery is at-most-once per message, by intent: before a root or a reply goes out the host stores that it is about
 * to send it; after a crash between the send and the save it looks the message up in Slack (`findOwn`, by the
 * `[wq-…]` marker every message carries) instead of sending again. The thread map lives in
 * `DATA_DIR/work-queue-threads.json` (atomic, `.bak`); an unreadable file stops all posting until it reads again (it is
 * never replaced by an empty one), a refused save keeps new roots from going out until it saves. A closed thread is
 * forgotten only after its record left the ledger, so the same record never gets a second root; an open thread whose
 * record left the ledger is closed as `기록 없음`. A Slack error that will not pass (deleted root, archived channel)
 * closes the thread instead of retrying forever. When Slack asks to wait (a 429 with Retry-After), no lane-thread call
 * goes out — for any run — until that wait has passed. Only this host's bot writes these messages.
 */

import { randomBytes } from 'node:crypto';
import { type ChatPostMessageArguments, LogLevel, WebClient, type WebClientOptions } from '@slack/web-api';
import { atomicWriteJson, readJsonWithBackup } from '@soma/common/atomic-json';
import { SLACK_CLIENT_OPTIONS } from '@soma/common/slack-client-options';
import type { LaneThreadConfig } from 'somalib/work-queue/config';
import { laneRunKey } from 'somalib/work-queue/lane-thread-file';
import type { WorkQueueEntry, WorkQueueLedger } from 'somalib/work-queue/ledger';
import { queuePosition } from 'somalib/work-queue/ledger';
import type { LineRecord } from 'somalib/work-queue/line';
import {
  type RunIssue,
  type RunIssueStatus,
  readRunNotify,
  type WorkQueueDeploy,
  type WorkQueueProgress,
} from 'somalib/work-queue/run';
import { Logger } from '../logger';
import { errorSpan, type HolderLastError } from './host';

export interface LaneThreadSlack {
  /** A channel message (`threadTs` = a reply). Throws when Slack refuses. */
  post(channel: string, text: string, threadTs?: string): Promise<{ ts?: string }>;
  /** Edit our own message. Throws when Slack refuses. */
  update(channel: string, ts: string, text: string): Promise<void>;
  /** The link to a message; null when it cannot be read. */
  permalink(channel: string, ts: string): Promise<string | null>;
  /**
   * Our own message holding `marker`: a channel message since `oldestMs`, or (with `threadTs`) a reply in that
   * thread. Its ts when found, undefined when not; throws when Slack cannot be read.
   */
  findOwn(channel: string, marker: string, opts: { threadTs?: string; oldestMs: number }): Promise<string | undefined>;
}

export type LaneThreadPhase = 'opening' | 'waiting' | 'running' | 'closed';

export interface LaneThreadRecord {
  queue: string;
  channel: string;
  /** The root; absent while `opening` (the post is on its way or its answer was lost). */
  ts?: string;
  /** `<KST> - <target> QA <ver> (<sha7>)`, for a close without a record. */
  header: string;
  /** Random per thread: with the entry id it makes the messages' mark unique across hosts and ledgers. */
  nonce?: string;
  /**
   * The entry id the marks carry, when the thread is kept under another key: a new ledger reused its id for another
   * run, so the old thread moved aside to be closed under its own marks.
   */
  entry?: string;
  /** The run it belongs to ({@link laneRunKey}): an entry id reused by a new ledger is another run. */
  run?: string;
  phase: LaneThreadPhase;
  /** The start reply is about to go / went out — only then does the result reply call the group back. */
  startIntent?: boolean;
  /** The start is handled: its reply went out, or it never will (a root opened for a run that had already ended). */
  started: boolean;
  /** The result reply is about to go / went out. */
  resultIntent?: boolean;
  resulted: boolean;
  /** The root text Slack last accepted. */
  text: string;
  /** The run's own thread (where the producer works and reports). */
  runLink?: string;
  openedAt: number;
  updatedAt: number;
}

export interface LaneThreadState {
  version: 1;
  /** When lane threads first ran on this host. */
  since: number;
  /**
   * Since when each lane is configured here (reset when it leaves the config): its records that ended before are
   * history, not batches to show.
   */
  lanes?: Record<string, number>;
  threads: Record<string, LaneThreadRecord>;
}

export interface LaneThreadStore {
  /** The stored state; undefined when there is none yet. Throws when it exists but cannot be read. */
  load(): LaneThreadState | undefined;
  save(state: LaneThreadState): void;
}

export interface LaneThreadsDeps {
  config: () => Readonly<Record<string, LaneThreadConfig>>;
  slack: LaneThreadSlack;
  store: LaneThreadStore;
  /** May this holder open a lane's channel thread (besides the lane's `allow`)? Absent: only the lane's `allow`. */
  mayAnnounce?: (user: string, lane: LaneThreadConfig) => boolean;
  now?: () => number;
}

/** Records and closed threads older than this are history: never a new root, and the closed map entry may go. */
export const LANE_THREAD_KEEP_MS = 14 * 24 * 60 * 60_000;

/** Slack errors that will not pass by retrying: the thread is closed instead. */
const PERMANENT_SLACK_ERRORS = new Set([
  'message_not_found',
  'thread_not_found',
  'channel_not_found',
  'is_archived',
  'not_in_channel',
  'cant_update_message',
  'edit_window_closed',
  'msg_too_long',
]);

function slackError(error: unknown): string | undefined {
  const e = error as { data?: { error?: unknown }; code?: unknown } | null;
  const code = e?.data?.error;
  return typeof code === 'string' ? code : undefined;
}

/** How long Slack asked us to wait (its Retry-After, in seconds, on a refused 429) in ms; undefined when it did not. */
function retryAfterMs(error: unknown): number | undefined {
  const e = error as { code?: unknown; retryAfter?: unknown } | null;
  if (e?.code !== 'slack_webapi_rate_limited_error') return undefined;
  const seconds = Number(e.retryAfter);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

/** A Slack call not made: Slack asked us to wait and the wait has not passed. Tried again on a later look. */
class SlackWaiting extends Error {}

/**
 * The value `map` holds under `key` itself — never one it inherits. Lane names and entry ids come from outside, and a
 * lane named `constructor` must not find `Object`.
 */
function own<T>(map: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.getOwnPropertyDescriptor(map, key)?.value as T | undefined;
}

/** A map keyed by outside names, with no prototype: `__proto__` or `constructor` is a key like any other. */
function dict<T>(from?: Readonly<Record<string, T>>): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, from);
}

const STATUS_KO: Record<RunIssueStatus, string> = {
  waiting: '대기',
  running: '진행 중',
  passed: '통과',
  failed: '실패',
  blocked: '막힘',
  skipped: '보류',
};

/** The report link's label: final only once the run is closed — a run that still works may write to it. */
const FINAL_REPORT = '최종 QA 리포트';
const LIVE_REPORT = 'QA 리포트 (진행 중)';

const RELEASE_KO: Record<string, string> = {
  'holder-idle': '세션이 일을 하지 않음',
  'holder-asking': '사람 답을 오래 기다림',
  'holder-stuck': '턴이 너무 오래 멈춰 있음',
  'holder-gone': '세션이 사라짐',
  'wake-expired': '차례를 알리지 못함',
};

/** `YYYY-MM-DD HH:MM KST`. */
export function kstStamp(ms: number): string {
  const d = new Date(ms + 9 * 60 * 60_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} KST`;
}

/** `19분 15초`, `1시간 2분`. */
export function durationKo(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return m ? `${h}시간 ${m}분` : `${h}시간`;
  if (m > 0) return sec ? `${m}분 ${sec}초` : `${m}분`;
  return `${sec}초`;
}

/** A key as a link: a Jira key under `browse`, a GitHub key on github.com, else the bare key. */
function keyLink(key: string, browse: string | undefined): string {
  const gh = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([0-9]+)$/.exec(key);
  if (gh) return `<https://github.com/${gh[1]}/${gh[2]}/issues/${gh[3]}|${key}>`;
  return browse ? `<${browse}/${key}|${key}>` : key;
}

/** Free text from a producer or a reason, as plain words on one line: no links, mentions or formatting marks. */
function plain(text: string | undefined, max = 200): string {
  return (text ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[<>|*_`~]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/ {2,}/g, ' ')
    .trim()
    .slice(0, max);
}

/** A report link as stored, checked again before it becomes a Slack link. */
function reportLink(v: RunView): string | undefined {
  const r = v.progress?.report;
  return r && /^https?:\/\/[^\s<>|]{1,500}$/.test(r) ? r : undefined;
}

/** A host reason (`holder-idle`, `admin:<id>`) in words; a producer's reason as plain text. */
function reasonText(end: LineRecord['end'] | undefined, reason: string | undefined): string {
  if (!reason) return '';
  if (end === 'released' || end === 'cancelled') {
    if (reason.startsWith('admin:')) return '관리자가 차례를 끝냄';
    if (end === 'released' && RELEASE_KO[reason]) return RELEASE_KO[reason];
  }
  return plain(reason);
}

/**
 * The run's mark in every message (`[wq-1 a1b2c3]` root, `[wq-1 a1b2c3 start]`, `[wq-1 a1b2c3 result]`) — ASCII,
 * never translated; the nonce keeps it unique across hosts whose ledgers both have a `wq-1`.
 */
function marker(id: string, nonce: string | undefined, kind?: 'start' | 'result'): string {
  const base = nonce ? `${id} ${nonce}` : id;
  return kind ? `[${base} ${kind}]` : `[${base}]`;
}

/** What one entry (or its record) looks like to the thread. */
interface RunView {
  id: string;
  queue: string;
  deploy: WorkQueueDeploy;
  keys: string[];
  progress?: WorkQueueProgress;
  enteredAt: number;
  holder: { user: string; channel: string; threadTs: string };
  /** Live: waiting/running with its place. Ended: how. */
  live?: { state: 'waiting' | 'running'; position: number };
  ended?: { end: LineRecord['end']; endedAt: number; reason?: string; detail?: string };
  /** Live: the model error its session is stopped on (the host's `holderError`). */
  error?: HolderLastError;
}

/**
 * The first words of a running root's error line — a root closed as 기록 없음 drops the line by them. Not "모델 호출
 * 오류": the error a session stopped on may be Slack's or the bot's own as well as the model's.
 */
const STOPPED_ON_ERROR = ':warning: 오류로 멈춤';

/** `HH:MM KST`. */
function kstClock(ms: number): string {
  return kstStamp(ms).slice('YYYY-MM-DD '.length);
}

/** ` · 15:31 KST 자동 재개 (2/3)` — as much of the session's own retry as is known. */
function resumeText(e: HolderLastError): string {
  const when = e.retryAt !== undefined ? `${kstClock(e.retryAt)} ` : '';
  const count = e.attempt !== undefined && e.maxAttempts !== undefined ? ` (${e.attempt}/${e.maxAttempts})` : '';
  return when || count ? ` · ${when}자동 재개${count}` : '';
}

/**
 * The line under a root's header that says a model error stopped the run: while it runs and its session waits on one,
 * the error and when it retries; once closed, how its turn was given back and the last error.
 */
function errorLine(v: RunView): string | undefined {
  if (v.live?.state === 'running' && v.error) {
    return `${STOPPED_ON_ERROR} — ${errorSpan(v.error.text)}${resumeText(v.error)}`;
  }
  if (v.ended?.detail) {
    const words = reasonText(v.ended.end, v.ended.reason);
    return `${words ? `${words} — ` : ''}마지막 오류: ${errorSpan(v.ended.detail)}`;
  }
  return undefined;
}

/** A stored text (the ledger reads extras without checking them): a non-empty string, else nothing. */
function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** A stored `holderError` read by type: its text, and its retry only as finite numbers. */
function holderErrorView(value: unknown): HolderLastError | undefined {
  const x = value as Partial<HolderLastError> | null | undefined;
  const text = x && typeof x === 'object' ? textOf(x.text) : undefined;
  if (!x || !text) return undefined;
  const num = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? n : undefined);
  return { text, retryAt: num(x.retryAt), attempt: num(x.attempt), maxAttempts: num(x.maxAttempts) };
}

/**
 * The QA work really started — only the producer's evidence (`started: true`, or an issue really worked on). The
 * lane granting the turn, or the thread taking it, is not a start: a run can still stop before any QA.
 */
function startedAt(v: RunView): number | undefined {
  return v.progress?.startedAt;
}

function issuesOf(v: RunView): RunIssue[] {
  const reported = v.progress?.issues ?? [];
  const keys = v.keys.filter((k) => !reported.some((i) => i.key === k));
  return [...reported, ...keys.map((key) => ({ key, status: 'waiting' as const }))];
}

function count(issues: Array<{ status: RunIssueStatus }>, s: RunIssueStatus): number {
  return issues.filter((i) => i.status === s).length;
}

/** How many issues the batch holds — the larger of its reported total and the issues named. One count everywhere. */
function batchSize(v: RunView, issues: Array<unknown>): number {
  return Math.max(v.progress?.total ?? 0, issues.length);
}

/** Issues the batch holds by its reported total that no report named — never counted as passed. */
function unreported(v: RunView, issues: Array<unknown>): number {
  return batchSize(v, issues) - issues.length;
}

/** An issue some run really finished QA on (a skip or a wait is not one). */
function hasOutcome(issues: Array<{ status: RunIssueStatus }>): boolean {
  return issues.some((i) => i.status === 'passed' || i.status === 'failed' || i.status === 'blocked');
}

function tally(issues: Array<{ status: RunIssueStatus }>): string {
  const order: RunIssueStatus[] = ['passed', 'failed', 'blocked', 'skipped', 'running', 'waiting'];
  return order
    .map((s) => [s, count(issues, s)] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${STATUS_KO[s]} ${n}`)
    .join(' · ');
}

function phaseOf(v: RunView): { emoji: string; label: string; closed: boolean } {
  if (v.live?.state === 'waiting') {
    return { emoji: ':hourglass_flowing_sand:', label: `QA 대기 (대기열 ${v.live.position}번째)`, closed: false };
  }
  if (v.live?.state === 'running') {
    return startedAt(v) !== undefined
      ? { emoji: ':arrows_counterclockwise:', label: 'QA 진행 중', closed: false }
      : { emoji: ':hourglass_flowing_sand:', label: 'QA 준비 중 (차례 받음)', closed: false };
  }
  const e = v.ended;
  const start = startedAt(v);
  const took = e && start !== undefined ? ` · ${durationKo(e.endedAt - start)}` : '';
  const issues = issuesOf(v);
  if (start === undefined) {
    // This run never started its own QA. A producer that never reported at all is not called a failure or a success.
    if (e?.end === 'released') return { emoji: ':no_entry_sign:', label: 'QA 중단 (시작 전)', closed: true };
    if (e?.end === 'done' && !v.progress && !e.reason) {
      return { emoji: ':ballot_box_with_check:', label: 'QA 종료 (진행 보고 없음)', closed: true };
    }
    // Outcomes it reported from an earlier run (a resume) are still the batch's result; without any, nothing ran.
    if (!hasOutcome(issues)) return { emoji: ':no_entry_sign:', label: 'QA 미실행', closed: true };
  }
  if (e?.end === 'cancelled') return { emoji: ':no_entry_sign:', label: `QA 취소${took}`, closed: true };
  if (e?.end === 'released') return { emoji: ':warning:', label: `QA 중단${took}`, closed: true };
  // done: what the run reported decides, not how the lane was freed. Green only when every issue of the batch —
  // as many as its reported total — passed. Unfinished: issues left open, or a reason when no issue got a result
  // (none passed, failed or blocked). Issues that got their results decide the label; the result reply still says
  // the reason.
  const open = count(issues, 'waiting') + count(issues, 'running') + unreported(v, issues);
  if (open > 0 || (e?.reason && !hasOutcome(issues))) {
    return { emoji: ':warning:', label: `QA 미완${took}`, closed: true };
  }
  const failed = count(issues, 'failed');
  const blocked = count(issues, 'blocked');
  const skipped = count(issues, 'skipped');
  if (failed > 0) return { emoji: ':x:', label: `QA 완료 — 실패 ${failed}${took}`, closed: true };
  if (blocked > 0) return { emoji: ':warning:', label: `QA 완료 — 막힘 ${blocked}${took}`, closed: true };
  if (skipped > 0) return { emoji: ':warning:', label: `QA 완료 — 보류 ${skipped}${took}`, closed: true };
  return { emoji: ':white_check_mark:', label: `QA 완료${took}`, closed: true };
}

export function headerOf(v: Pick<RunView, 'deploy' | 'enteredAt'>): string {
  const version = v.deploy.version ? `${v.deploy.version} ` : '';
  return `${kstStamp(v.enteredAt)} - ${v.deploy.target} QA ${version}(${v.deploy.after.slice(0, 7)})`;
}

/** The root message of a run's thread. */
export function renderRoot(
  v: RunView,
  config: Pick<LaneThreadConfig, 'browse'>,
  runLink: string | undefined,
  nonce: string | undefined,
): string {
  const phase = phaseOf(v);
  const issues = issuesOf(v);
  const total = batchSize(v, issues);
  const cases = v.progress?.cases;
  const lines: string[] = [`${phase.emoji} *${headerOf(v)}* · ${phase.label}`];
  const stopped = errorLine(v);
  if (stopped) lines.push(stopped);
  const caseText = cases !== undefined ? `총 ${cases} 케이스` : '케이스 집계 중';
  if (phase.closed) {
    const missing = unreported(v, issues);
    const summary = [tally(issues), missing > 0 ? `미보고 ${missing}` : ''].filter(Boolean).join(' · ');
    lines.push(`총 ${total} 건 / ${caseText} — ${summary || '결과 없음'}`);
  } else if (v.live?.state === 'running' && startedAt(v) !== undefined) {
    lines.push(`총 ${total} 건 / ${caseText}${cases !== undefined ? ' 진행중...' : ''}`);
  } else {
    lines.push(`총 ${total} 건 / ${caseText} · 대기`);
  }
  for (const i of issues) lines.push(`• ${keyLink(i.key, config.browse)} — ${STATUS_KO[i.status]}`);
  const links: string[] = [];
  const report = reportLink(v);
  if (report) links.push(`<${report}|${phase.closed ? FINAL_REPORT : LIVE_REPORT}>`);
  if (runLink) links.push(`<${runLink}|실행 스레드>`);
  const range = v.deploy.before ? ` ${v.deploy.before.slice(0, 7)}..${v.deploy.after.slice(0, 7)}` : '';
  links.push(`${marker(v.id, nonce)} ${v.deploy.repo}${range}`);
  lines.push(links.join(' · '));
  return lines.join('\n');
}

function startText(v: RunView, mention: string | undefined, nonce: string | undefined): string {
  const issues = issuesOf(v);
  const total = batchSize(v, issues);
  const cases = v.progress?.cases !== undefined ? `총 ${v.progress.cases} 케이스` : '케이스 집계 중';
  return `${mention ? `${mention} ` : ''}QA 시작 ${marker(v.id, nonce, 'start')} — ${headerOf(v)}. 총 ${total} 건 / ${cases}. 진행 상황은 이 스레드의 첫 메시지에서 갱신됩니다.`;
}

/** What a person must still QA, however the run ended: closing a run does not QA an issue it left blocked. */
const LEFT_OPEN: readonly RunIssueStatus[] = ['waiting', 'running', 'blocked'];

/**
 * The issues a person must now pick up: those still waiting or running when the run ended, and the blocked ones — on
 * every end, the producer's own `done` included. Passed, failed and skipped are settled.
 */
function leftOver(issues: RunIssue[]): RunIssue[] {
  return issues.filter((i) => LEFT_OPEN.includes(i.status));
}

/**
 * The people an issue names (`notify`), as Slack mentions: `<@U…>` for a user, `<!subteam^S…>` for a user group,
 * one space apart; nothing when it names nobody. The stored list is read by type first ({@link readRunNotify}) — only
 * an ID ever becomes a mention. For the result reply alone: it goes out once, so they are called once.
 */
function peopleOf(issue: RunIssue): string {
  return readRunNotify(issue.notify)
    .map((id) => (id.startsWith('S') ? `<!subteam^${id}>` : `<@${id}>`))
    .join(' ');
}

/**
 * The one reply every end gets. A session that died cannot post its own list of what is left, so a run that ends with
 * issues left names them here — those with no key (fewer named than the reported total) by count — and calls
 * `config.mention` (the caller passes it only for a run whose start call went out). A turn given back while its
 * session was stopped on a model error says that error.
 *
 * It is also the one place an issue's own people (`notify`) are mentioned: after its line among the issues left, and
 * — for a settled issue, whose result someone must still take to its next step — in a list of its own after them. A
 * run that names nobody reads exactly as before.
 */
function resultText(
  v: RunView,
  config: Pick<LaneThreadConfig, 'mention' | 'browse'>,
  nonce: string | undefined,
): string {
  const issues = issuesOf(v);
  const e = v.ended;
  const link = reportLink(v);
  const report = link ? ` · <${link}|${FINAL_REPORT}>` : '';
  const why = reasonText(e?.end, e?.reason);
  const last = e?.detail ? ` — 마지막 오류: ${errorSpan(e.detail)}` : '';
  const finished = issues.filter((i) => i.status !== 'waiting' && i.status !== 'running');
  // Out of the whole batch, as the root counts it.
  const all = batchSize(v, issues);
  const lines = [
    `*결과* ${marker(v.id, nonce, 'result')} — ${phaseOf(v).label}${why ? `: ${why}` : ''}${last}. ` +
      `끝난 이슈 ${finished.length}/${all}: ${tally(finished) || '없음'}${report}`,
  ];
  const left = leftOver(issues);
  const missing = unreported(v, issues);
  if (left.length + missing > 0) {
    lines.push(
      `${config.mention ? `${config.mention} ` : ''}수동 확인 필요 ${left.length + missing}건 — 자동 QA 가 끝내지 못한 이슈` +
        (missing > 0 ? ` · 미보고 ${missing}건` : ''),
    );
    for (const i of left) {
      const people = peopleOf(i);
      lines.push(`• ${keyLink(i.key, config.browse)} — ${STATUS_KO[i.status]}${people ? ` · ${people}` : ''}`);
    }
  }
  const settled = issues
    .filter((i) => !LEFT_OPEN.includes(i.status))
    .map((i) => ({ issue: i, people: peopleOf(i) }))
    .filter((x) => x.people);
  if (settled.length > 0) {
    lines.push(`확인 요청 ${settled.length}건 — 결과를 보고 다음 단계로 옮길 사람`);
    for (const { issue, people } of settled) {
      lines.push(`• ${keyLink(issue.key, config.browse)} — ${STATUS_KO[issue.status]} · ${people}`);
    }
  }
  return lines.join('\n');
}

function viewOfEntry(ledger: WorkQueueLedger, e: WorkQueueEntry): RunView | undefined {
  if (!e.deploy) return undefined;
  return {
    id: e.id,
    queue: e.queue,
    deploy: e.deploy,
    keys: [...e.keys],
    progress: e.progress,
    enteredAt: e.enteredAt,
    holder: { ...e.holder },
    live: { state: e.state, position: queuePosition(ledger, e) },
    error: holderErrorView(e.holderError),
  };
}

function viewOfRecord(r: LineRecord): RunView | undefined {
  if (!r.deploy) return undefined;
  return {
    id: r.id,
    queue: r.queue,
    deploy: r.deploy,
    keys: [...r.keys],
    progress: r.progress,
    enteredAt: r.enteredAt,
    holder: { ...r.holder },
    ended: { end: r.end, endedAt: r.endedAt, reason: r.reason, detail: textOf(r.detail) },
  };
}

class PostingBlocked extends Error {}

export class LaneThreads {
  private readonly logger = new Logger('LaneThreads');
  private readonly now: () => number;
  private state: LaneThreadState | undefined;
  /** The last save was refused: nothing goes to Slack until a save goes through. */
  private dirty = false;
  private running: Promise<void> | undefined;
  private pending: WorkQueueLedger | undefined;
  private readonly refused = new Set<string>();
  /** Slack asked to wait until then (Retry-After): no lane-thread call before it, for any run. */
  private slackWaitUntil = 0;
  /** Every Slack call goes through {@link call}: none while Slack's wait runs. */
  private readonly slack: LaneThreadSlack;

  constructor(private readonly deps: LaneThreadsDeps) {
    this.now = deps.now ?? Date.now;
    const s = deps.slack;
    this.slack = {
      post: (channel, text, threadTs) => this.call(() => s.post(channel, text, threadTs)),
      update: (channel, ts, text) => this.call(() => s.update(channel, ts, text)),
      permalink: (channel, ts) => this.call(() => s.permalink(channel, ts)),
      findOwn: (channel, mark, opts) => this.call(() => s.findOwn(channel, mark, opts)),
    };
  }

  /** Slack asked to wait and the wait has not passed. */
  private slackWaits(): boolean {
    return this.now() < this.slackWaitUntil;
  }

  /** One Slack call — not made while Slack's wait runs; a 429 that names a wait starts one. */
  private async call<T>(fn: () => Promise<T>): Promise<T> {
    if (this.slackWaits()) throw new SlackWaiting('Slack asked to wait');
    try {
      return await fn();
    } catch (error) {
      const wait = retryAfterMs(error);
      if (wait !== undefined) {
        this.slackWaitUntil = Math.max(this.slackWaitUntil, this.now() + wait);
        this.logger.warn('Lane threads: Slack asked to wait — no lane-thread call until then', {
          retryAfterMs: wait,
        });
      }
      throw error;
    }
  }

  /**
   * Bring every configured lane's threads in line with `ledger` (a ledger the host really read — never its empty
   * starting value). One sync at a time: a call while one runs waits for it and then runs once with the latest
   * ledger. Never rejects.
   */
  sync(ledger: WorkQueueLedger): Promise<void> {
    this.pending = ledger;
    if (!this.running) {
      this.running = (async () => {
        try {
          while (this.pending) {
            const next = this.pending;
            this.pending = undefined;
            try {
              await this.syncOnce(next);
            } catch (error) {
              this.logger.warn('Lane threads sync failed', { error: (error as Error)?.message ?? String(error) });
            }
          }
        } finally {
          this.running = undefined;
        }
      })();
    }
    return this.running;
  }

  /** The state, or undefined while the stored one cannot be read (nothing is posted then — never a fresh map). */
  private loadState(): LaneThreadState | undefined {
    if (this.state) return this.state;
    let loaded: LaneThreadState | undefined;
    try {
      loaded = this.deps.store.load();
    } catch (error) {
      this.logger.warn('Lane threads unreadable — posting paused until it reads', {
        error: (error as Error)?.message ?? String(error),
      });
      return undefined;
    }
    this.state = loaded
      ? { ...loaded, lanes: dict(loaded.lanes), threads: dict(loaded.threads) }
      : { version: 1, since: this.now(), lanes: dict(), threads: dict() };
    if (!loaded) this.save();
    return this.state;
  }

  /** Save; false (and `dirty`) when the store refused. */
  private save(): boolean {
    if (!this.state) return false;
    try {
      this.deps.store.save(this.state);
      this.dirty = false;
      return true;
    } catch (error) {
      this.dirty = true;
      this.logger.warn('Lane threads not saved — Slack waits until it saves', {
        error: (error as Error)?.message ?? String(error),
      });
      return false;
    }
  }

  /** Record that a message is about to go out; refuse to send it when that cannot be stored. */
  private intend(): void {
    if (!this.save()) throw new PostingBlocked('the thread map cannot be saved');
  }

  private async syncOnce(ledger: WorkQueueLedger): Promise<void> {
    let config: Readonly<Record<string, LaneThreadConfig>>;
    try {
      config = this.deps.config();
    } catch {
      return;
    }
    const state = this.loadState();
    if (!state) return;
    // A map Slack is ahead of is not kept: nothing goes out until it saves again.
    if (this.dirty && !this.save()) return;
    const now = this.now();
    state.lanes ??= dict();
    const lanes = state.lanes;
    // A lane shows the batches that end from the moment it is configured here — never its backlog, and never what
    // ended while it was switched off.
    let changed = false;
    for (const lane of Object.keys(lanes)) {
      if (!own(config, lane)) {
        delete lanes[lane];
        changed = true;
      }
    }
    for (const lane of Object.keys(config)) {
      if (own(lanes, lane) === undefined) {
        lanes[lane] = now;
        changed = true;
      }
    }
    if (changed && !this.save()) return;
    const inLedger = new Set<string>();
    for (const e of ledger.entries) {
      inLedger.add(e.id);
      // Every entry, deploy or not: a thread kept under its id for another run moves aside (closed below).
      const t = this.threadOf(e.id, laneRunKey(e));
      const view = viewOfEntry(ledger, e);
      if (!view || t === null || t?.phase === 'closed') continue;
      await this.keep(view, own(config, e.queue), t);
    }
    for (const r of ledger.records) {
      if (inLedger.has(r.id)) continue;
      inLedger.add(r.id);
      const t = this.threadOf(r.id, laneRunKey(r));
      const view = viewOfRecord(r);
      if (!view || t === null || t?.phase === 'closed') continue;
      // A batch that ended before its lane was configured here, or long ago, is history: no root for it.
      const since = Math.max(own(lanes, r.queue) ?? now, now - LANE_THREAD_KEEP_MS);
      if (!t && r.endedAt < since) continue;
      await this.keep(view, own(config, r.queue), t);
    }
    // A ledger that never held anything (a fresh file) says nothing about the threads already open.
    if (ledger.seq > 0 || ledger.records.length > 0) await this.closeOrphans(inLedger);
    this.forgetOld(inLedger);
  }

  /**
   * The thread kept for run `run` of entry `id`. One kept under the id that is not proven to be this run (a new ledger
   * counts from wq-1 again: when it lined up and the thread it runs in differ — {@link laneRunKey}; a record with no
   * run key proves nothing) moves aside, to be closed under its own marks as an orphan, and this run gets its own —
   * through the announce check like any new thread. Asked for every entry and record, with or without a deploy, so an
   * id reused by a run that gets no thread still closes the old one. Null while that move cannot be stored (nothing
   * goes out for it then).
   */
  private threadOf(id: string, run: string): LaneThreadRecord | undefined | null {
    const state = this.state;
    if (!state) return null;
    const t = own(state.threads, id);
    if (!t || t.run === run) return t;
    state.threads[`${id}@${t.openedAt}`] = { ...t, entry: t.entry ?? id };
    delete state.threads[id];
    if (!this.save()) return null;
    this.logger.info('Lane thread of another run moved aside — the ledger reused its id', { entry: id });
    return undefined;
  }

  /** Post, update and reply for one run until its thread matches it. Stops at the first refusal (tried again later). */
  private async keep(
    v: RunView,
    lane: LaneThreadConfig | undefined,
    existing: LaneThreadRecord | undefined,
  ): Promise<void> {
    const state = this.state;
    if (!state) return;
    // Slack asked to wait: no record, no intent, no call until the wait has passed.
    if (this.slackWaits()) return;
    // A lane taken out of the config opens no new thread; one already open is still kept and closed.
    if (!existing && !lane) return;
    let t = existing;
    try {
      if (!t) {
        if (!lane || !this.allowed(v, lane)) return;
        t = {
          queue: v.queue,
          channel: lane.channel,
          header: headerOf(v),
          run: laneRunKey(v),
          nonce: randomBytes(3).toString('hex'),
          phase: 'opening',
          // A root opened for a run that had already ended announces nothing — the call would come after the fact.
          // Stored with the opening intent, so a lost answer and a restart do not bring the call back.
          started: !!v.ended,
          resulted: false,
          text: '',
          openedAt: this.now(),
          updatedAt: this.now(),
        };
        state.threads[v.id] = t;
        this.intend();
        const runLink = await this.runLink(v);
        if (runLink) t.runLink = runLink;
        const text = renderRoot(v, { browse: lane.browse }, t.runLink, t.nonce);
        const posted = await this.slack.post(t.channel, text);
        if (!posted.ts) throw new Error('Slack gave no ts');
        t.ts = posted.ts;
        t.text = text;
        t.phase = v.live?.state ?? 'running';
        t.updatedAt = this.now();
        this.save();
        this.logger.info('Lane thread opened', { entry: v.id, queue: v.queue, channel: t.channel, ts: t.ts });
      } else if (!t.ts) {
        // The post's answer was lost (a crash or a timeout): find it before posting again.
        const found = await this.slack.findOwn(t.channel, marker(v.id, t.nonce), {
          oldestMs: t.openedAt - 60_000,
        });
        t.runLink ??= await this.runLink(v);
        if (found) {
          t.ts = found;
        } else {
          // First posted now: when the run already ended, this is a root opened after the fact — no call, stored
          // with the post intent (a root found here was posted while it ran, and its start is still told).
          if (v.ended) t.started = true;
          this.intend();
          const text = renderRoot(v, { browse: lane?.browse }, t.runLink, t.nonce);
          const posted = await this.slack.post(t.channel, text);
          if (!posted.ts) throw new Error('Slack gave no ts');
          t.ts = posted.ts;
          t.text = text;
        }
        t.phase = v.live?.state ?? 'running';
        t.updatedAt = this.now();
        this.save();
      }
      const ts = t.ts as string;
      const text = renderRoot(v, { browse: lane?.browse }, t.runLink, t.nonce);
      if (text !== t.text) {
        await this.slack.update(t.channel, ts, text);
        t.text = text;
        t.updatedAt = this.now();
        this.save();
      }
      if (startedAt(v) !== undefined && !t.started && v.live?.state !== 'waiting') {
        await this.sendOnce(t, v.id, 'start', startText(v, lane?.mention, t.nonce));
        t.started = true;
        if (v.live) t.phase = 'running';
        t.updatedAt = this.now();
        this.save();
      }
      if (v.ended && !t.resulted) {
        // The group is called back for what is left only where it was called to start: a run that never started
        // (its deploy rolled back, say), or a root opened after its run ended, still lists what is left but calls
        // nobody.
        const called = startedAt(v) !== undefined && t.startIntent === true;
        await this.sendOnce(
          t,
          v.id,
          'result',
          resultText(v, { mention: called ? lane?.mention : undefined, browse: lane?.browse }, t.nonce),
        );
        t.resulted = true;
        t.phase = 'closed';
        t.updatedAt = this.now();
        this.save();
        this.logger.info('Lane thread closed', { entry: v.id, queue: v.queue, end: v.ended.end });
      }
    } catch (error) {
      this.failed(v.id, t, error);
    }
  }

  /**
   * One reply, once: when an earlier attempt may have reached Slack (its intent is stored), look for it first; else
   * store the intent and send.
   */
  private async sendOnce(t: LaneThreadRecord, id: string, kind: 'start' | 'result', text: string): Promise<void> {
    const intent = kind === 'start' ? 'startIntent' : 'resultIntent';
    if (t[intent]) {
      const found = await this.slack.findOwn(t.channel, marker(id, t.nonce, kind), {
        threadTs: t.ts,
        oldestMs: t.openedAt,
      });
      if (found) return;
    }
    t[intent] = true;
    this.intend();
    await this.slack.post(t.channel, text, t.ts);
  }

  /** A refused call: a lasting Slack error closes the thread; anything else is tried again later. */
  private failed(id: string, t: LaneThreadRecord | undefined, error: unknown): void {
    if (error instanceof SlackWaiting) return;
    const code = slackError(error);
    if (t && code && PERMANENT_SLACK_ERRORS.has(code)) {
      t.phase = 'closed';
      t.resulted = true;
      t.updatedAt = this.now();
      this.save();
      this.logger.warn('Lane thread given up — Slack will not take it', { entry: id, error: code });
      return;
    }
    this.logger.warn('Lane thread not brought up to date — tried again later', {
      entry: id,
      error: code ?? (error as Error)?.message ?? String(error),
    });
  }

  /** Only the host's admins and environment users (`mayAnnounce`) and the lane's `allow` open a channel thread. */
  private allowed(v: RunView, lane: LaneThreadConfig): boolean {
    const user = v.holder.user;
    if (lane.allow?.includes(user)) return true;
    let ok = false;
    try {
      ok = this.deps.mayAnnounce ? this.deps.mayAnnounce(user, lane) : false;
    } catch {
      ok = false;
    }
    if (!ok && !this.refused.has(v.id)) {
      this.refused.add(v.id);
      this.logger.info('Lane thread not opened — the holder may not announce in this lane', { entry: v.id, user });
    }
    return ok;
  }

  /** An open thread whose entry and record both left the ledger is closed as 기록 없음 (a 200-record rotation, a forget). */
  private async closeOrphans(inLedger: Set<string>): Promise<void> {
    const state = this.state;
    if (!state) return;
    for (const [key, t] of Object.entries(state.threads)) {
      if (t.phase === 'closed' || inLedger.has(key)) continue;
      if (this.slackWaits()) return;
      const id = t.entry ?? key;
      try {
        if (!t.ts) {
          // Its post never confirmed and nothing is left to show: look once, else let it go.
          const found = await this.slack.findOwn(t.channel, marker(id, t.nonce), {
            oldestMs: t.openedAt - 60_000,
          });
          if (!found) {
            delete state.threads[key];
            this.save();
            continue;
          }
          // Kept before the edit goes out: if its answer is lost, a restart edits this root again, not hunts for it.
          t.ts = found;
          t.updatedAt = this.now();
          this.intend();
        }
        // The mark stays in the root (one never confirmed has no stored text): it is how a later look finds it.
        const mark = marker(id, t.nonce);
        // Closed now: the report it last linked is the last one it will have, and a model error it was stopped on is
        // no longer live (its record, which would say how it ended, is gone).
        const rest = t.text
          .split('\n')
          .slice(1)
          .filter((line) => !line.startsWith(STOPPED_ON_ERROR))
          .join('\n')
          .replace(`|${LIVE_REPORT}>`, `|${FINAL_REPORT}>`);
        const body = rest.includes(mark) ? rest : [rest, mark].filter(Boolean).join('\n');
        const text = `:grey_question: *${t.header}* · QA 종료 (기록 없음)\n${body}`;
        if (text !== t.text) {
          await this.slack.update(t.channel, t.ts, text);
          t.text = text;
        }
        if (!t.resulted) {
          await this.sendOnce(
            t,
            id,
            'result',
            `*결과* ${marker(id, t.nonce, 'result')} — 작업 큐에 이 실행의 기록이 남아 있지 않아 닫습니다. 결과는 실행 스레드를 보세요.`,
          );
          t.resulted = true;
        }
        t.phase = 'closed';
        t.updatedAt = this.now();
        this.save();
      } catch (error) {
        this.failed(id, t, error);
      }
    }
  }

  /** The link to the run's own thread — a real per-run link (no generic page passes for the report). */
  private async runLink(v: RunView): Promise<string | undefined> {
    try {
      const link = await this.slack.permalink(v.holder.channel, v.holder.threadTs);
      return link && /^https:\/\/[^\s<>|]+$/.test(link) ? link : undefined;
    } catch {
      return undefined;
    }
  }

  /** Closed threads go once their record left the ledger and they are old — never while the record could be re-read. */
  private forgetOld(inLedger: Set<string>): void {
    const state = this.state;
    if (!state) return;
    const cut = this.now() - LANE_THREAD_KEEP_MS;
    let changed = false;
    for (const [id, t] of Object.entries(state.threads)) {
      if (t.phase === 'closed' && t.updatedAt < cut && !inLedger.has(id)) {
        delete state.threads[id];
        changed = true;
      }
    }
    if (changed) this.save();
  }
}

/**
 * The Web client lane posts go through. It never sends again on its own: a POST whose answer was lost may have landed,
 * and only the stored intent and `findOwn` decide whether to send it again. A rate-limited call is refused at once
 * (Slack took nothing) with Slack's Retry-After, which {@link LaneThreads} waits out before any further call; a call
 * that hangs gives up after 30 seconds (the intent covers it).
 */
export function laneThreadPostClient(token: string, extra: Pick<WebClientOptions, 'adapter'> = {}): WebClient {
  return new WebClient(token, {
    ...SLACK_CLIENT_OPTIONS,
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
    timeout: 30_000,
    logLevel: LogLevel.ERROR,
    ...extra,
  });
}

/** `post` over a Web client: the text as is, in the thread when given, without unfurls. */
export function slackLanePost(client: {
  chat: { postMessage(args: ChatPostMessageArguments): Promise<{ ts?: string }> };
}): LaneThreadSlack['post'] {
  return async (channel, text, threadTs) => {
    const r = await client.chat.postMessage({
      channel,
      text,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      unfurl_links: false,
      unfurl_media: false,
    });
    return { ts: r.ts };
  };
}

/**
 * `findOwn` over a Slack Web client: our own bot's message (by `auth.test`'s bot id or user id) holding `marker`,
 * read page by page to the end — a channel's history since `oldestMs`, or every reply of `threadTs`. Not found only
 * once every page was read; any refusal throws (the caller tries again later).
 */
export function slackFindOwn(client: SlackReadClient): LaneThreadSlack['findOwn'] {
  let me: { botId?: string; userId?: string } | undefined;
  return async (channel, marker, { threadTs, oldestMs }) => {
    if (!me) {
      const r = await client.auth.test();
      me = { botId: r.bot_id, userId: r.user_id };
    }
    const own = (m: SlackPageMessage) =>
      (!!me?.botId && m.bot_id === me.botId) || (!!me?.userId && m.user === me.userId);
    let cursor: string | undefined;
    do {
      const page = threadTs
        ? await client.conversations.replies({ channel, ts: threadTs, limit: 200, ...(cursor ? { cursor } : {}) })
        : await client.conversations.history({
            channel,
            oldest: (oldestMs / 1000).toFixed(6),
            limit: 200,
            ...(cursor ? { cursor } : {}),
          });
      const hit = (page.messages ?? []).find((m) => typeof m.text === 'string' && m.text.includes(marker) && own(m));
      if (hit?.ts) return hit.ts;
      cursor = page.response_metadata?.next_cursor || undefined;
    } while (cursor);
    return undefined;
  };
}

/** The part of a Slack Web client `slackFindOwn` reads (method shapes, so the real client fits). */
export interface SlackReadClient {
  auth: { test(): Promise<{ bot_id?: string; user_id?: string }> };
  conversations: {
    history(args: { channel: string; oldest: string; limit: number; cursor?: string }): Promise<SlackPage>;
    replies(args: { channel: string; ts: string; limit: number; cursor?: string }): Promise<SlackPage>;
  };
}

interface SlackPageMessage {
  ts?: string;
  text?: string;
  bot_id?: string;
  user?: string;
}
interface SlackPage {
  messages?: SlackPageMessage[];
  response_metadata?: { next_cursor?: string };
}

/** The stored threads, `DATA_DIR/work-queue-threads.json` (atomic write, `.bak` fallback — rules/config.md 3–4). */
export { LANE_THREADS_FILE } from 'somalib/work-queue/lane-thread-file';

const PHASES: readonly LaneThreadPhase[] = ['opening', 'waiting', 'running', 'closed'];

/** A map stored as a list is not one: what is set on it as a property is lost on the next save. */
function isMap(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === 'object' && !Array.isArray(x);
}

/**
 * Every field a thread record is read by, of its type — a record missing its `openedAt` would look Slack up from
 * `NaN` forever. A file with one bad record is unreadable as a whole (the `.bak`, else posting pauses).
 */
function isThreadRecord(x: unknown): x is LaneThreadRecord {
  if (!isMap(x)) return false;
  const text = (v: unknown) => typeof v === 'string';
  const maybeText = (v: unknown) => v === undefined || typeof v === 'string';
  const maybeFlag = (v: unknown) => v === undefined || typeof v === 'boolean';
  return (
    text(x.queue) &&
    text(x.channel) &&
    text(x.header) &&
    text(x.text) &&
    PHASES.includes(x.phase as LaneThreadPhase) &&
    typeof x.started === 'boolean' &&
    typeof x.resulted === 'boolean' &&
    Number.isFinite(x.openedAt) &&
    Number.isFinite(x.updatedAt) &&
    maybeText(x.ts) &&
    maybeText(x.nonce) &&
    maybeText(x.entry) &&
    maybeText(x.run) &&
    maybeText(x.runLink) &&
    maybeFlag(x.startIntent) &&
    maybeFlag(x.resultIntent)
  );
}

function parseLaneThreadState(raw: unknown): LaneThreadState {
  const s = raw as LaneThreadState | null;
  if (!s || s.version !== 1 || !Number.isFinite(s.since) || !isMap(s.threads)) {
    throw new Error('work-queue-threads: not a v1 state');
  }
  if (s.lanes !== undefined && (!isMap(s.lanes) || !Object.values(s.lanes).every((at) => Number.isFinite(at)))) {
    throw new Error('work-queue-threads: lanes is not a map of times');
  }
  if (!Object.values(s.threads).every(isThreadRecord)) {
    throw new Error('work-queue-threads: a thread of the wrong shape');
  }
  return s;
}

/** The file store: undefined when neither the file nor its `.bak` exists; throws when they exist but cannot be read. */
export function laneThreadFileStore(file: string, warn: (message: string) => void): LaneThreadStore {
  return {
    load: () => readJsonWithBackup(file, parseLaneThreadState, { warn }),
    // A live file that does not read never becomes the backup — it would replace the one good generation.
    save: (state) => atomicWriteJson(file, state, { warn, validatePrevious: (raw) => !!parseLaneThreadState(raw) }),
  };
}
