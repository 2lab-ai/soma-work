/**
 * RN-7 (#1538) — the sizes of a node card's reads on the control connection (the first agent that answers them is
 * `NODE_READS_AGENT_VERSION`, `control-frames.ts`). A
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
