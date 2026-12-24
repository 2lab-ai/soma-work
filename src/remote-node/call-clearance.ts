/**
 * A node turn's clearance records (#1532, .prd/42 §4.1, R4 · R5): which MCP calls of the turn may run at a main-side
 * endpoint (an MCP relay, an in-process SDK MCP server), each once.
 *
 * - The turn's PreToolUse hook makes a **clearance** when the policy allowed the call (or the guardian did) — only for
 *   a call that can reach an endpoint (`mcp__*`): a native tool runs on the node alone — and a **pending** record
 *   whenever it asks the person, whatever the tool (the permission prompt asks about nothing else).
 * - The permission prompt asks the person only about a pending record of exactly that call, and takes it (one prompt
 *   per record); an approval turns it into a clearance of the call as approved, a refusal drops it.
 * - An endpoint looks a clearance up for the policy (`evaluateToolPolicy`'s node-card case decides; this store holds
 *   no opinion) and consumes the one the decision names — atomically: of two replays only one finds it.
 * - The turn's end drops every record, and nothing is recorded or consumed after it.
 *
 * A call is (tool name, input digest): the SHA-256 of the input's canonical JSON — keys sorted, no white space — so the
 * hook's view of a call and the endpoint's match exactly or not at all (fail closed).
 */
import { createHash, randomBytes } from 'node:crypto';
import type { NodeTurnClearances, NodeTurnPolicy } from '../agent-runtime/node-placement';

/** The most records (clearances and pending together) one turn keeps; past it the hook records nothing more. */
export const MAX_CLEARANCE_RECORDS = 512;

/** `value` as JSON with every object's keys sorted and no white space (what JSON.stringify drops, dropped). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const text = JSON.stringify(value);
    return text === undefined ? 'null' : text;
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item ?? null)).join(',')}]`;
  const entries = Object.keys(value)
    .sort()
    .filter((key) => {
      const item = (value as Record<string, unknown>)[key];
      return item !== undefined && typeof item !== 'function' && typeof item !== 'symbol';
    })
    .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(',')}}`;
}

/** A call's input digest: SHA-256 (hex) of its canonical JSON; no input is `{}`. */
export function inputDigest(input: Record<string, unknown> | undefined): string {
  return createHash('sha256')
    .update(canonicalJson(input ?? {}))
    .digest('hex');
}

interface ClearanceRecord {
  readonly id: string;
  readonly tool: string;
  readonly digest: string;
  readonly kind: 'cleared' | 'pending';
}

/** A pending record the permission prompt took: what the person is asked about. */
export interface PendingApproval {
  readonly tool: string;
}

export class CallClearance implements NodeTurnClearances {
  /** In insertion order: a lookup finds the oldest record of a call first. */
  private readonly records = new Map<string, ClearanceRecord>();
  private readonly onEnded = new Set<() => void>();
  private live = true;

  /** The turn has not ended. */
  get alive(): boolean {
    return this.live;
  }

  /** How many records the turn holds now (tests, logs). */
  get size(): number {
    return this.records.size;
  }

  clear(toolName: string, toolInput: Record<string, unknown> | undefined): void {
    this.add('cleared', toolName, toolInput);
  }

  pend(toolName: string, toolInput: Record<string, unknown> | undefined): void {
    this.add('pending', toolName, toolInput);
  }

  /** The id of the oldest unconsumed clearance of exactly this call, or null (what the policy's lookup returns). */
  find(toolName: string, toolInput: Record<string, unknown> | undefined): string | null {
    if (!this.live) return null;
    const digest = inputDigest(toolInput);
    for (const record of this.records.values()) {
      if (record.kind === 'cleared' && record.tool === toolName && record.digest === digest) return record.id;
    }
    return null;
  }

  /** Consume the clearance `id` names. False — run nothing — when it is gone (consumed, the turn over) or is not one. */
  consume(id: string): boolean {
    const record = this.records.get(id);
    if (!this.live || !record || record.kind !== 'cleared') return false;
    this.records.delete(id);
    return true;
  }

  /**
   * The permission prompt's check: take the oldest pending record of exactly this call (so the person is asked once
   * per record), or undefined — then nobody is asked.
   */
  takePending(toolName: string, toolInput: Record<string, unknown> | undefined): PendingApproval | undefined {
    if (!this.live) return undefined;
    const digest = inputDigest(toolInput);
    for (const record of this.records.values()) {
      if (record.kind === 'pending' && record.tool === toolName && record.digest === digest) {
        this.records.delete(record.id);
        return { tool: record.tool };
      }
    }
    return undefined;
  }

  /** The person approved `pending`: a clearance of the call as approved (the prompt's answer may change the input). */
  approve(pending: PendingApproval, approvedInput: Record<string, unknown> | undefined): void {
    this.add('cleared', pending.tool, approvedInput);
  }

  /** `listener` runs once, when the turn ends — at once if it has. */
  whenEnded(listener: () => void): void {
    if (this.live) this.onEnded.add(listener);
    else listener();
  }

  /** The turn is over: every record goes, and none comes any more. */
  end(): void {
    this.live = false;
    this.records.clear();
    const listeners = [...this.onEnded];
    this.onEnded.clear();
    for (const listener of listeners) listener();
  }

  private add(kind: ClearanceRecord['kind'], tool: string, input: Record<string, unknown> | undefined): void {
    if (!this.live || this.records.size >= MAX_CLEARANCE_RECORDS) return;
    // Only a call that can reach a main-side endpoint is ever cleared; a native tool runs on the node alone.
    if (kind === 'cleared' && !tool.startsWith('mcp__')) return;
    const id = randomBytes(9).toString('base64url');
    this.records.set(id, { id, tool, digest: inputDigest(input), kind });
  }
}

/** What an endpoint does with one call: run it once, or answer `message` (a tool error) and run nothing. */
export interface EndpointVerdict {
  readonly runs: boolean;
  /** For the log: the policy's reason, or why its allow could not be carried out. */
  readonly reason: string;
  /** For the model, when the call does not run. */
  readonly message?: string;
}

/** Surfaced when a decision named a clearance that a concurrent replay consumed first. */
export const CLEARANCE_USED_MESSAGE =
  'Blocked: the clearance of this call was already used — a call runs once per clearance. Do not retry it the same way.';

/** What a call whose turn ended while it waited answers (it ran nothing). */
export const TURN_ENDED_MESSAGE = 'Blocked: the turn ended before the call could run — it ran nothing.';

/**
 * A node endpoint's part (#1532, .prd/42 §4.1): ask the policy at the endpoint stage, and carry its decision out — an
 * allow that names a clearance runs only if that record is consumed now (atomically: of two replays, one); an allow
 * that names none runs; anything else does not. The decision is the policy's; this makes none.
 */
export function judgeAtEndpoint(
  policy: NodeTurnPolicy,
  clearance: CallClearance,
  toolName: string,
  args: Record<string, unknown>,
  turnAlive: boolean,
): EndpointVerdict {
  const result = policy(toolName, args, {
    at: 'endpoint',
    turnAlive: turnAlive && clearance.alive,
    cleared: (tool, input) => clearance.find(tool, input),
  });
  if (result.decision !== 'allow') {
    return {
      runs: false,
      reason: result.reason,
      message: result.denyMessage ?? `Blocked by the main host's policy: ${result.reason}`,
    };
  }
  if (result.clearance !== undefined && !clearance.consume(result.clearance)) {
    return { runs: false, reason: `clearance ${result.clearance} already consumed`, message: CLEARANCE_USED_MESSAGE };
  }
  return { runs: true, reason: result.reason };
}
