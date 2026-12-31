/**
 * Where an instruction sent from the dashboard really is (Z 2026-11-26, #1466).
 *
 * The chat used to show nothing under a sent instruction until the session turned working, then a guess. This keeps,
 * per instruction — by the ref the panel gave it (#785) — the stage the server itself has passed for it, so the chat
 * can say what happened to it:
 *
 *   received       the dashboard route took it
 *   approval       someone else's task: it waits for the owner's approval (#767)
 *   same-work      not started: everything it names already runs or waits in another thread (.prd/36 D11)
 *   queued         the person's task queue holds it (another task of theirs runs; also after 그래도 시작)
 *   starting       its turn was dispatched: the session is being set up
 *   delivered      that run's first SDK event — the prompt is in the model's hands
 *   not-delivered  that run ended before the model had it (an error, a stop)
 *   done           that run ended after the model had it (answered, stopped or failed): no stage left to show
 *   answered       a command took it whole and answered in the thread: there is no turn, and none to come
 *   refused        nothing kept it: the follow-up queue was full, or could not be written
 *   followup       sent into a running turn: the follow-up queue owns it from here (its rows carry their own states —
 *                  대기 중 · 처리 중 · 반영됨); the chat shows no stage of this record for it (review on #1468)
 *
 * `starting` names its run (turn epoch); only that run's first event or its end moves it on — a late event of another
 * run never does. A stage never goes back. The card carries the session's few latest records; a Slack message has no
 * ref and is not recorded. In memory only: a restart forgets them, and the chat then shows no stage.
 */

import { isClientRef } from './client-ref';

export type InstructionStage =
  | 'received'
  | 'approval'
  | 'same-work'
  | 'queued'
  | 'starting'
  | 'delivered'
  | 'not-delivered'
  | 'done'
  | 'answered'
  | 'followup'
  | 'refused';

export interface InstructionProgress {
  /** The panel's ref of the instruction (its optimistic turn id, recorded on the user turn it becomes). */
  ref: string;
  stage: InstructionStage;
  /** When the server reached this stage (epoch ms). */
  at: number;
}

/** A later stage never goes back to an earlier one: a slow write after the dispatch does not undo it. */
const RANK: Record<InstructionStage, number> = {
  received: 0,
  approval: 1,
  'same-work': 2,
  // 그래도 시작 sends a refused request through the gate again: the queue may hold it now.
  queued: 3,
  starting: 4,
  delivered: 5,
  'not-delivered': 6,
  done: 6,
  answered: 6,
  // The follow-up queue owns it: nothing of this record moves it on.
  followup: 7,
  refused: 8,
};

/** Records kept by this process in all (oldest dropped first), and per session on its card. */
const MAX_RECORDS = 2000;
const PER_SESSION = 5;

interface Rec extends InstructionProgress {
  sessionKey: string;
  /** From `starting`: the run (turn epoch) it waits on. */
  epoch?: number;
}

/** By session + ref: a ref is the panel's, so the same ref sent to another session is another record. */
const byRef = new Map<string, Rec>();
const keyOf = (sessionKey: string, ref: string) => `${sessionKey}\u0000${ref}`;
/** Each session's refs, newest first (at most PER_SESSION). */
const bySession = new Map<string, string[]>();
let listener: ((sessionKey: string) => void) | undefined;

/** The session whose records changed (the dashboard pushes its card). One listener; a throw is swallowed. */
export function setInstructionProgressListener(fn: ((sessionKey: string) => void) | undefined): void {
  listener = fn;
}

function changed(sessionKey: string): void {
  try {
    listener?.(sessionKey);
  } catch {
    // The card push is best effort — never the turn's problem.
  }
}

/** The records of the instructions somebody waits for, kept also when a session's few records have no room for them. */
const followed = new Map<string, { rec?: Rec; by: number }>();
/** Those whose run goes on, by the same key: newer ones on the card do not make its end unheard. */
const running = new Map<string, Rec>();
const recordOf = (key: string): Rec | undefined => byRef.get(key) ?? running.get(key) ?? followed.get(key)?.rec;

/** Follow `ref` until `end`: where it is, whatever else is sent to the session meanwhile. */
export function followInstruction(
  sessionKey: string,
  ref: string,
): { stage(): InstructionStage | undefined; end(): void } {
  const key = keyOf(sessionKey, ref);
  const entry = followed.get(key) ?? { by: 0 };
  entry.by += 1;
  followed.set(key, entry);
  return {
    stage: () => entry.rec?.stage,
    end() {
      entry.by -= 1;
      if (entry.by === 0) followed.delete(key);
    },
  };
}

/** The instructions whose run is under way, a command's too, which has no stage until it has answered. */
const underWay = new Map<string, number>();

export function instructionUnderWay(sessionKey: string, ref: string): boolean {
  return underWay.has(keyOf(sessionKey, ref));
}

/** While `run` goes on, the instruction is under way. No ref, nothing to know it by. */
export async function whileUnderWay<T>(sessionKey: string, ref: unknown, run: () => Promise<T>): Promise<T> {
  if (!isClientRef(ref)) return run();
  const key = keyOf(sessionKey, ref);
  underWay.set(key, (underWay.get(key) ?? 0) + 1);
  try {
    return await run();
  } finally {
    const left = (underWay.get(key) ?? 1) - 1;
    if (left > 0) underWay.set(key, left);
    else underWay.delete(key);
  }
}

function put(rec: Rec): void {
  const key = keyOf(rec.sessionKey, rec.ref);
  const entry = followed.get(key);
  if (entry) entry.rec = rec;
  const goesOn = rec.epoch !== undefined && (rec.stage === 'starting' || rec.stage === 'delivered');
  const left = running.has(key) && !byRef.has(key);
  if (goesOn) running.set(key, rec);
  else running.delete(key);
  // It has left the card, and all is well with it: nobody has to look at it again.
  if (left && rec.stage !== 'not-delivered') return;
  byRef.delete(key); // re-insert: the newest write is last in line for eviction
  byRef.set(key, rec);
  const refs = (bySession.get(rec.sessionKey) ?? []).filter((r) => r !== rec.ref);
  refs.unshift(rec.ref);
  for (const gone of refs.splice(PER_SESSION)) byRef.delete(keyOf(rec.sessionKey, gone));
  bySession.set(rec.sessionKey, refs);
  while (byRef.size > MAX_RECORDS) {
    const oldest = byRef.keys().next().value as string;
    const rec0 = byRef.get(oldest);
    byRef.delete(oldest);
    if (rec0) {
      const left = (bySession.get(rec0.sessionKey) ?? []).filter((r) => r !== rec0.ref);
      if (left.length) bySession.set(rec0.sessionKey, left);
      else bySession.delete(rec0.sessionKey);
    }
  }
  changed(rec.sessionKey);
}

/**
 * The instruction `ref` reached `stage` in session `sessionKey` — `epoch`: the run `starting` dispatched. No ref (a
 * Slack message), no record.
 */
export function noteInstructionStage(
  sessionKey: string | undefined,
  ref: unknown,
  stage: InstructionStage,
  now: number = Date.now(),
  epoch?: number,
): void {
  if (!sessionKey || !isClientRef(ref)) return;
  const cur = recordOf(keyOf(sessionKey, ref));
  if (cur && RANK[stage] <= RANK[cur.stage]) return;
  put({ ref, sessionKey, stage, at: now, ...(stage === 'starting' && epoch !== undefined ? { epoch } : {}) });
}

/** The instruction `ref` is on its way again: what became of its last try is no answer to this one. */
export function forgetInstructionRefusal(sessionKey: string, ref: string): void {
  const key = keyOf(sessionKey, ref);
  const stage = recordOf(key)?.stage;
  if (stage !== 'refused' && stage !== 'not-delivered') return;
  byRef.delete(key);
  const entry = followed.get(key);
  if (entry) entry.rec = undefined;
  bySession.set(
    sessionKey,
    (bySession.get(sessionKey) ?? []).filter((each) => each !== ref),
  );
}

/**
 * A run of `sessionKey` reached the model (its first SDK event): `turnEpoch` names it, or — a post-compact replay
 * inside a run's slot — `replayEpoch` names the run it runs in. It marks the instruction whose `starting` dispatched
 * that run, if one did.
 */
export function noteInstructionReachedModel(
  sessionKey: string | undefined,
  run: { turnEpoch?: number; replayEpoch?: number },
  now: number = Date.now(),
): void {
  if (!sessionKey) return;
  const shown = (bySession.get(sessionKey) ?? []).map((ref) => byRef.get(keyOf(sessionKey, ref)));
  for (const cur of [...shown, ...running.values()]) {
    if (cur?.sessionKey !== sessionKey || cur.stage !== 'starting' || cur.epoch === undefined) continue;
    if (run.turnEpoch !== cur.epoch && run.replayEpoch !== cur.epoch) continue;
    put({ ...cur, stage: 'delivered', at: now });
    return;
  }
}

/**
 * The run `epoch` dispatched for `ref` settled: still starting — the model never had it (not delivered); the model had
 * it — whatever came of it (an answer, a stop, an error), it is over (done).
 */
export function noteInstructionRunEnded(
  sessionKey: string | undefined,
  ref: unknown,
  epoch: number,
  now: number = Date.now(),
): void {
  if (!sessionKey || !isClientRef(ref)) return;
  const cur = recordOf(keyOf(sessionKey, ref));
  if (!cur || cur.epoch !== epoch) return;
  if (cur.stage === 'starting') put({ ...cur, stage: 'not-delivered', at: now });
  else if (cur.stage === 'delivered') put({ ...cur, stage: 'done', at: now });
}

/** Where this one is, also when newer ones have taken its place on the card and its run goes on. */
export const instructionStageOf = (sessionKey: string, ref: string): InstructionStage | undefined =>
  recordOf(keyOf(sessionKey, ref))?.stage;

/** The session's latest dashboard instructions with their stages, newest first (what its card carries). */
export function instructionStagesOf(sessionKey: string): InstructionProgress[] {
  const out: InstructionProgress[] = [];
  for (const ref of bySession.get(sessionKey) ?? []) {
    const cur = byRef.get(keyOf(sessionKey, ref));
    if (cur) out.push({ ref: cur.ref, stage: cur.stage, at: cur.at });
  }
  return out;
}

/** The numbers of the instructions whose turn ended before the model had them. */
export function undeliveredRefs(sessionKey: string): ReadonlySet<string> {
  return new Set(instructionStagesOf(sessionKey).flatMap(({ ref, stage }) => (stage === 'not-delivered' ? [ref] : [])));
}

/** The session's most recently moved instruction, if this process recorded one. */
export function instructionProgressOf(sessionKey: string): InstructionProgress | undefined {
  return instructionStagesOf(sessionKey)[0];
}

export function resetInstructionProgressForTests(): void {
  byRef.clear();
  bySession.clear();
  followed.clear();
  underWay.clear();
  running.clear();
  listener = undefined;
}
