/**
 * The remote-node audit ledger (#1529): one JSON line per registration token handed out, node registered, node
 * deleted, and refusal (a registration, a node login, or a control connection that broke the protocol) — and (#1534)
 * per card placed on a node and per node turn started (who spoke, on whose node) — and (#1646) per card bound to its
 * channel's repository — and (RN-10a #1675) per step of a node's agent update.
 * `DATA_DIR/remote-node-audit.jsonl`, 0600, opened with O_APPEND and O_NOFOLLOW, synced. No model writes it (`approvalRecordPaths`).
 *
 * Never a value: no token, no key, no signature. The record type has no field for one, and the writer copies only
 * the fields it knows, so a caller's mistake cannot put one on disk.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export const REMOTE_NODE_AUDIT_FILE = 'remote-node-audit.jsonl';

export type RemoteNodeAuditAction =
  /** `agent install`: a registration token for `actor`. */
  | 'token.issue'
  /** `POST /api/agent/register` accepted: `nodeId` for `actor` (the token's owner). */
  | 'node.register'
  /** `POST /api/agent/register` refused: `reason` (unknown · used · expired · rate-limited). */
  | 'register.refused'
  /** A node deleted from the list by `actor`: its key gone, its connections ended. */
  | 'node.revoke'
  /** A control login refused: `reason` (unknown-node · revoked · bad-signature · stale · …). */
  | 'auth.refused'
  /** A control connection closed for breaking the protocol: `reason` is the decoder's words (field names, never values). */
  | 'control.refused'
  /** #1534 — `agent place`: `actor` (an admin) placed the card `session` on their node `nodeId`. */
  | 'card.place'
  /**
   * #1534 — a node turn about to start: `actor` spoke, on `owner`'s node `nodeId`, in `session`; `reason` is
   * `owner-turn` or `admin-turn` (someone other than the owner — the owner is told before it runs, V5.6).
   */
  | 'turn.start'
  /**
   * #1546 (carried into #1535) — `agent release`: `actor` (an admin) released `session`, held by the node turns `turns`
   * whose exits the node never confirmed.
   */
  | 'session.release'
  /** RN-9 (#1540) — `actor` (the node's owner) allowed the root `reason` on their node `nodeId`. */
  | 'node.root-add'
  /** RN-9 — `actor` (the node's owner) took the root `reason` back from their node `nodeId`. */
  | 'node.root-remove'
  /** RN-9 — `actor` (the card's owner) chose the checkout `reason` on `nodeId` for the card `session` (or reset it). */
  | 'card.checkout'
  /**
   * #1646 (review round 1 of #1648, D1) — the card `session` its owner `actor` placed on their node `nodeId` is bound to
   * the repository `repo` its channel `channel` is mapped to: the one the node turn's git token opens.
   */
  | 'card.repo'
  /**
   * RN-10a (#1675) — a step of node `nodeId`'s agent update to `version`: `outcome` offered (`reason` names the version it
   * runs) · deferred (a turn was live) · updating (checked and in place, restarting) · done (its hello names `version`)
   * · failed (`reason` is the fixed code — the node's `UPDATE_FAILURE_REASONS`, or the main side's `no-answer` ·
   * `not-updated`).
   */
  | 'node.update'
  /** RN-10b (#1676) — node `nodeId` re-attached its turn in `session` after a connection drop (a new connection in). */
  | 'turn.resume'
  /**
   * RN-10b — node `nodeId` asked to re-attach a turn in `session` and was refused: `reason` is the fixed code
   * (unknown-turn · bad-secret · busy). Never the secret.
   */
  | 'turn.resume-refused';

export interface RemoteNodeAuditRecord {
  action: RemoteNodeAuditAction;
  /** The Slack id of the person behind it, when there is one. */
  actor?: string;
  nodeId?: string;
  /** The node's owner, when the actor may be someone else (an admin's delete). */
  owner?: string;
  /** The node's name. */
  name?: string;
  reason?: string;
  /** The peer address a refused request came from. */
  remote?: string;
  /** #1534 — the session (card) a placement or a turn belongs to. */
  session?: string;
  /** #1646 — the Slack channel a card's repository was read from. */
  channel?: string;
  /** #1646 — `owner/name`: the repository a card is bound to (a name, never a token). */
  repo?: string;
  /** #1546 — the turns a release let go of: every id, whole (a node says 256 at most, of 128 characters at most). */
  turns?: readonly string[];
  /** RN-10a — the agent version an update goes to. */
  version?: string;
  /** RN-10a — the step of an update (`node.update`). */
  outcome?: 'offered' | 'deferred' | 'updating' | 'done' | 'failed';
}

const FIELDS = [
  'action',
  'actor',
  'nodeId',
  'owner',
  'name',
  'reason',
  'remote',
  'session',
  'channel',
  'repo',
  'version',
  'outcome',
] as const;
const MAX_FIELD = 256;

/** Append one record. Throws when it cannot be written and synced — the caller decides what that means. */
export function appendRemoteNodeAudit(record: RemoteNodeAuditRecord, dataDir: string, now: Date = new Date()): void {
  const line: Record<string, string | readonly string[]> = { at: now.toISOString() };
  for (const key of FIELDS) {
    const value = record[key];
    if (typeof value === 'string') line[key] = value.slice(0, MAX_FIELD);
  }
  if (record.turns) line.turns = record.turns;
  let buf = Buffer.from(`${JSON.stringify(line)}\n`);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(
    path.join(dataDir, REMOTE_NODE_AUDIT_FILE),
    fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const size = fs.fstatSync(fd).size;
    if (size > 0) {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) buf = Buffer.concat([Buffer.from('\n'), buf]);
    }
    for (let off = 0; off < buf.length; ) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
