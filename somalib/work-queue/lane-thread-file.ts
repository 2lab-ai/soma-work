/**
 * Where the host keeps its lane threads: `DATA_DIR/work-queue-threads.json`, written only by the host
 * (`src/work-queue/lane-threads.ts`, atomic). The work-queue MCP reads it to tell a run where its channel thread is,
 * so a producer that can post to that channel (an environment skill with the bot token) replies there instead of
 * opening a second root.
 */
import * as fs from 'node:fs';

export const LANE_THREADS_FILE = 'work-queue-threads.json';

export interface LaneThreadRef {
  channel: string;
  ts: string;
}

/**
 * What tells one run from another, the same in the ledger and in the thread map: when the entry lined up (ms) and the
 * thread it runs in. An entry id is not one — a ledger made anew counts from wq-1 again.
 */
export function laneRunKey(e: { enteredAt: number; holder: { channel: string; threadTs: string } }): string {
  return `${e.enteredAt}:${e.holder.channel}:${e.holder.threadTs}`;
}

/**
 * The channel thread the host keeps for `entry` when it is this very `run` ({@link laneRunKey}); undefined when there
 * is none (yet), it belongs to another run, or the file cannot be read.
 */
export function readLaneThreadRef(file: string, entry: string, run: string): LaneThreadRef | undefined {
  try {
    type Stored = { channel?: unknown; ts?: unknown; run?: unknown };
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { threads?: Record<string, Stored> };
    const threads = raw?.threads;
    // Its own record only: an entry named like an Object member finds nothing inherited.
    const t = threads ? (Object.getOwnPropertyDescriptor(threads, entry)?.value as Stored | undefined) : undefined;
    if (t && t.run === run && typeof t.channel === 'string' && typeof t.ts === 'string') {
      return { channel: t.channel, ts: t.ts };
    }
  } catch {
    // No file yet, or the host is writing it: no thread to name.
  }
  return undefined;
}
