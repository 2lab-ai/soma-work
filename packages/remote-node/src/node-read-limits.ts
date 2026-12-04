/**
 * RN-7 (#1538) — the sizes of a node card's reads on the control connection, and the first agent that answers them. A
 * module of constants only: the control frames' decoder and the main side's hub read these, so a host with the
 * registration switch alone (no node card reads) loads nothing of the reads' shapes (`node-reads.ts`) — review R1 of
 * #1611 (F7).
 */
import { MAX_FRAME_DATA_BYTES } from './frames';

/** The longest query (JSON text) one `read` carries. */
export const MAX_NODE_READ_QUERY_BYTES = 64 * 1024;
/** The most bytes one `read-piece` carries (before base64): a whole one fits a control frame. */
export const MAX_NODE_READ_PIECE_BYTES = MAX_FRAME_DATA_BYTES;
/** The largest file a `file` read may ask for (an artifact's bytes; the file view asks for far less). */
export const MAX_NODE_FILE_BYTES = 64 * 1024 * 1024;
/** The largest answer any read gives: a file at its cap. */
export const MAX_NODE_READ_ANSWER_BYTES = MAX_NODE_FILE_BYTES;

/**
 * The first node agent that answers `read` (review R1 of #1611, F1): an agent before it decodes `read` as a protocol
 * error and ends its control connection — and with it every turn of the node. The main side sends a `read` only to a
 * node whose `hello.agentVersion` is at least this.
 */
export const NODE_READS_AGENT_VERSION = '0.2.0';

const TRIPLE = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})/;

/** Whether an agent of `agentVersion` (its `hello`) answers `read` — compared by major, minor, patch. */
export function agentAnswersReads(agentVersion: string | undefined): boolean {
  const have = TRIPLE.exec(agentVersion ?? '');
  const need = TRIPLE.exec(NODE_READS_AGENT_VERSION);
  if (!have || !need) return false;
  for (let i = 1; i <= 3; i += 1) {
    const a = Number(have[i]);
    const b = Number(need[i]);
    if (a !== b) return a > b;
  }
  return true;
}
