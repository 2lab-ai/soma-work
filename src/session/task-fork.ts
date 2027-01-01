/**
 * A task that starts with all another one knows: its first turn resumes a copy of the other's CLI transcript as a session
 * of its own (`forkSession`), in its own folder. The other task is only read, and goes on as it was.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { anchorRefusal, decodeContextAnchor } from '@soma/slack/context-anchor';
import { findTranscriptPath, resolveClaudeConfigDir } from '@soma/slack/pipeline/transcript-sanitizer';
import { transcriptOnActiveChain } from './context-rollback';

export interface TaskFork {
  /** The other task's CLI session. */
  sessionId: string;
  /** Its transcript goes with the new task up to here; none: all there is. */
  uuid?: string;
  /** … or, where no such step is known, up to this byte of it: all there was when the copy was asked for. */
  until?: number;
  /** What the copy was made for, from its first turn on until that has opened (`claude-handler.ts`). */
  opening?: string;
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
const UNFINISHED = '첫 답이 아직 나오지 않아 복제할 수 없습니다. 잠시 뒤에 다시 시도해 주세요';
const PASSED = '그 뒤로 대화가 압축되었거나 새로 시작되어 이 시점에서 복제할 수 없습니다';

/** Up to `anchor` (a rollback point), else up to where the last whole step of the task ended. */
export function forkOf(source: Source, anchor?: string): TaskFork | { why: string } {
  const { sessionId, contextAnchor } = source;
  if (source.nodePlacement || source.incidentRequest) return { why: ELSEWHERE };
  const transcript = sessionId && findTranscriptPath(sessionId);
  if (!sessionId || !transcript) return { why: NOTHING };
  if (anchor !== undefined && anchorRefusal(source, anchor)) return { why: PASSED };
  const at = anchor ?? (anchorRefusal(source, contextAnchor) ? undefined : contextAnchor);
  const uuid = decodeContextAnchor(at)?.uuid;
  // After a rollback the steps it dropped are in the file still, and nothing goes on from one of them.
  if (anchor !== undefined && uuid && !transcriptOnActiveChain({ sessionId, contextAnchor }, uuid))
    return { why: PASSED };
  if (uuid) return { sessionId, uuid };
  const until = wholeUntil(transcript);
  return until ? { sessionId, until } : { why: UNFINISHED };
}

/**
 * Up to where a transcript can be gone on from: the end of the last line that has all before it finished. A task that is
 * in the middle of a tool's call is copied as it was before that. 0: it has come to nothing yet.
 */
function wholeUntil(transcript: string): number {
  const all = fs.readFileSync(transcript);
  const open = new Set<string>();
  let until = 0;
  let said = false;
  for (let from = 0, end = all.indexOf(0x0a) + 1; end > 0; from = end, end = all.indexOf(0x0a, from) + 1) {
    let line: { type?: string; isSidechain?: boolean; message?: { content?: unknown } };
    try {
      line = JSON.parse(all.toString('utf8', from, end));
    } catch {
      continue;
    }
    if (line.isSidechain) continue;
    if (line.type === 'assistant') said = true;
    const parts = Array.isArray(line.message?.content) ? line.message.content : [];
    // A call that was cut off, by the bot's end say, gets no result: with the next words it is over.
    if (line.type === 'user' && !parts.some((part) => part?.type === 'tool_result')) open.clear();
    for (const part of parts) {
      if (part?.type === 'tool_use') open.add(part.id);
      if (part?.type === 'tool_result') open.delete(part.tool_use_id);
    }
    if (said && !open.size) until = end;
  }
  return until;
}

export function isTaskFork(raw: unknown): raw is TaskFork {
  const { sessionId, uuid, until, opening } = (typeof raw === 'object' && raw ? raw : {}) as Record<string, unknown>;
  const text = (value: unknown) => value === undefined || typeof value === 'string';
  return (
    typeof sessionId === 'string' &&
    !!sessionId &&
    text(uuid) &&
    text(opening) &&
    (until === undefined || Number.isInteger(until))
  );
}

/**
 * Put the copy where the CLI looks for a session of `cwd`. Whole lines only: the task may be writing. It is dated long
 * ago, so whoever looks for the task's own transcript by its session finds that one (`findTranscriptPath`: the newest). It
 * ends with the step it goes up to: what the task did or took back after that, also while the copy waited for its turn, is
 * none of it.
 */
export async function stageFork({ sessionId, uuid, until: whole }: TaskFork, cwd: string): Promise<void> {
  const from = findTranscriptPath(sessionId);
  if (!from) throw new Error(NOTHING);
  const folder = path.join(resolveClaudeConfigDir(), 'projects', fs.realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, '-'));
  const to = path.join(folder, `${sessionId}.jsonl`);
  if (path.resolve(to) === path.resolve(from)) return;
  const all = await fs.promises.readFile(from);
  const until = uuid ? endOfStep(all, uuid) : Math.min(whole ?? all.lastIndexOf(0x0a) + 1, all.length);
  if (!until) throw new Error(PASSED);
  await fs.promises.mkdir(folder, { recursive: true, mode: 0o700 });
  // Under its name only once it is old: nobody takes it for the task's own for a moment.
  const made = `${to}.${process.pid}.part`;
  await fs.promises.writeFile(made, all.subarray(0, until), { mode: 0o600 });
  await fs.promises.utimes(made, 1, 1);
  await fs.promises.rename(made, to);
}

/** Where the line of this step ends; 0: it is not there. */
function endOfStep(all: Buffer, uuid: string): number {
  for (let at = all.indexOf(`"uuid":"${uuid}"`); at >= 0; at = all.indexOf(`"uuid":"${uuid}"`, at + 1)) {
    const end = all.indexOf(0x0a, at) + 1;
    if (!end) return 0;
    try {
      const line = JSON.parse(all.toString('utf8', all.lastIndexOf(0x0a, at) + 1, end));
      // A step may quote another one.
      if (line.uuid === uuid) return end;
    } catch {
      // Not a whole line.
    }
  }
  return 0;
}
