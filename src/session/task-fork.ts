/**
 * A task that starts with all another one knows: its first turn resumes a copy of the other's CLI transcript as a session
 * of its own (`forkSession`), in its own folder. The other task is only read, and goes on as it was.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { anchorRefusal, decodeContextAnchor } from '@soma/slack/context-anchor';
import { findTranscriptPath, resolveClaudeConfigDir } from '@soma/slack/pipeline/transcript-sanitizer';

export interface TaskFork {
  /** The other task's CLI session. */
  sessionId: string;
  /** Its transcript goes with the new task up to here; none: all there is. */
  uuid?: string;
}

interface Source {
  sessionId?: string;
  contextAnchor?: string;
  compactionCount?: number;
  nodePlacement?: unknown;
  incidentRequest?: unknown;
}

const NOTHING = '아직 복제할 대화가 없는 작업입니다';
const ELSEWHERE = '원격 노드나 장애 대응의 작업은 복제할 수 없습니다';
const PASSED = '그 뒤로 대화가 압축되었거나 새로 시작되어 이 시점에서 복제할 수 없습니다';

/** Up to `anchor` (a rollback point), else up to where the last whole step of the task ended. */
export function forkOf(source: Source, anchor?: string): TaskFork | { why: string } {
  const { sessionId, contextAnchor } = source;
  if (source.nodePlacement || source.incidentRequest) return { why: ELSEWHERE };
  if (!sessionId || !findTranscriptPath(sessionId)) return { why: NOTHING };
  if (anchor !== undefined && anchorRefusal(source, anchor)) return { why: PASSED };
  const at = anchor ?? (anchorRefusal(source, contextAnchor) ? undefined : contextAnchor);
  const uuid = decodeContextAnchor(at)?.uuid;
  return { sessionId, ...(uuid ? { uuid } : {}) };
}

export function isTaskFork(raw: unknown): raw is TaskFork {
  const { sessionId, uuid } = (typeof raw === 'object' && raw ? raw : {}) as Record<string, unknown>;
  return typeof sessionId === 'string' && !!sessionId && (uuid === undefined || typeof uuid === 'string');
}

/**
 * Put the copy where the CLI looks for a session of `cwd`. Whole lines only: the task may be writing. It is dated long
 * ago, so whoever looks for the task's own transcript by its session finds that one (`findTranscriptPath`: the newest).
 */
export async function stageFork({ sessionId }: TaskFork, cwd: string): Promise<void> {
  const from = findTranscriptPath(sessionId);
  if (!from) throw new Error(NOTHING);
  const folder = path.join(resolveClaudeConfigDir(), 'projects', fs.realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, '-'));
  const to = path.join(folder, `${sessionId}.jsonl`);
  if (path.resolve(to) === path.resolve(from)) return;
  const all = await fs.promises.readFile(from);
  await fs.promises.mkdir(folder, { recursive: true, mode: 0o700 });
  await fs.promises.writeFile(to, all.subarray(0, all.lastIndexOf(0x0a) + 1), { mode: 0o600 });
  await fs.promises.utimes(to, 1, 1);
}
