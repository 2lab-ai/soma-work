/**
 * What a collect of a conversation's code changes is doing (.prd/49 §2, D2 · D3): the step it is at, for how long, what
 * each finished one took and found — so a person who waits sees why. In memory, the newest conversations only: a
 * restart ends every run, and the stored document stands without it.
 */

/** `queue`: other sessions' collects first. `scan`: looking for checkouts. `pr`: GitHub. `checkout`: git and files. */
export type CollectStepKind = 'queue' | 'scan' | 'pr' | 'checkout';

export interface CollectStep {
  kind: CollectStepKind;
  /** `#12`, a folder's name; nothing for the steps there is one of. */
  target?: string;
  startedAt: number;
  endedAt?: number;
  /** Changed files found by a finished step. */
  files?: number;
  /** It ended without an answer (GitHub did not give the PR, the checkout could not be read). */
  failed?: true;
}

export interface CollectProgress {
  state: 'queued' | 'running' | 'done' | 'failed';
  startedAt: number;
  endedAt?: number;
  steps: CollectStep[];
  /** `done`, and yet not everything: the checkouts (by folder) and PRs (`#12`) that could not be read this time. */
  missed?: string[];
  /** `failed`: why, when it is known — the card's node went offline. Else the step that failed says where. */
  reason?: 'node-offline';
}

/** Ends a step. */
export type StepEnd = (found?: { files?: number; failed?: boolean }) => void;
/** Opens a step of a run. */
export type StepOpen = (kind: CollectStepKind, target?: string) => StepEnd;

const MAX_CONVERSATIONS = 200;

export class CollectProgressBook {
  private readonly runs = new Map<string, CollectProgress>();

  constructor(private readonly now: () => number = Date.now) {}

  of(conversationId: string): CollectProgress | undefined {
    return this.runs.get(conversationId);
  }

  /** A run was asked for and waits. One that already waits or runs goes on as it is. */
  queued(conversationId: string): void {
    const state = this.runs.get(conversationId)?.state;
    if (state === 'running' || state === 'queued') return;
    const at = this.now();
    this.put(conversationId, { state: 'queued', startedAt: at, steps: [{ kind: 'queue', startedAt: at }] });
  }

  /** The run starts: how to report its steps, and its end. A wait before it is its first step. */
  begin(conversationId: string): {
    step: StepOpen;
    end: (ok: boolean, more?: Pick<CollectProgress, 'reason' | 'missed'>) => void;
  } {
    const at = this.now();
    const waited = this.runs.get(conversationId);
    const run: CollectProgress =
      waited?.state === 'queued'
        ? { state: 'running', startedAt: waited.startedAt, steps: waited.steps.map((s) => ({ ...s, endedAt: at })) }
        : { state: 'running', startedAt: at, steps: [] };
    this.put(conversationId, run);
    return {
      step: (kind, target) => {
        const step: CollectStep = { kind, ...(target ? { target } : {}), startedAt: this.now() };
        run.steps.push(step);
        return (found = {}) => {
          step.endedAt ??= this.now();
          if (found.files !== undefined) step.files = found.files;
          if (found.failed) step.failed = true;
        };
      },
      end: (ok, more = {}) => {
        run.endedAt = this.now();
        run.state = ok ? 'done' : 'failed';
        if (more.reason) run.reason = more.reason;
        if (more.missed?.length) run.missed = more.missed;
        // What was still open when the run failed is where it failed.
        for (const s of run.steps) {
          if (s.endedAt !== undefined) continue;
          s.endedAt = run.endedAt;
          if (!ok) s.failed = true;
        }
      },
    };
  }

  /** Nothing ran after all: what was said to wait is taken back — or ends as failed, when there is a reason to tell. */
  drop(conversationId: string, reason?: CollectProgress['reason']): void {
    if (this.runs.get(conversationId)?.state !== 'queued') return;
    if (reason) this.begin(conversationId).end(false, { reason });
    else this.runs.delete(conversationId);
  }

  private put(conversationId: string, run: CollectProgress): void {
    this.runs.delete(conversationId);
    this.runs.set(conversationId, run);
    for (const old of this.runs.keys()) {
      if (this.runs.size <= MAX_CONVERSATIONS) break;
      const state = this.runs.get(old)?.state;
      if (state === 'done' || state === 'failed') this.runs.delete(old);
    }
  }
}
