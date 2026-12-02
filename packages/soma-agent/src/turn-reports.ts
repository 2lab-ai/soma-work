/**
 * The turn-end results the main side has not acknowledged yet, on disk (#1528, review round 3): one file per turn,
 * `run/ended-<digest of sessionKey and turnId>.json` — `{sessionKey, turnId, cleared, marker?, turnStartedAt?}`,
 * written atomically (0600).
 *
 * - A result is written before the CLI's record (`cli-<pid>.json`) goes: whatever happens to the agent after that
 *   (a crash, a stop before control is back), the next agent still has the result to send.
 * - A later result for the same turn replaces the file (`cleared: false` → `true`, never back).
 * - A file goes only on the main side's `turn-ended-ack` with the same `cleared` (the agent checks it).
 * - At startup the agent loads every file and sends them all after the next accepted auth.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readJsonFile, writeFileAtomic } from './fs-util';

export interface TurnReport {
  readonly sessionKey: string;
  readonly turnId: string;
  /** Nothing of the turn runs any more (its processes confirmed gone). */
  readonly cleared: boolean;
  /** The turn marker and when the turn's CLI started — absent for a turn whose CLI never ran. */
  readonly marker?: string;
  readonly turnStartedAt?: number;
}

export interface TurnReportStore {
  /** Write the result (atomically). Throws when it cannot — the caller then keeps the CLI's record. */
  save(report: TurnReport): void;
  /** The main side acknowledged the turn's current result (the caller checked `cleared`): remove its file. */
  acknowledge(ref: { readonly sessionKey: string; readonly turnId: string }): void;
  list(): TurnReport[];
}

const FILE = /^ended-[0-9a-f]{32}\.json$/;

function parse(value: unknown): TurnReport | undefined {
  const r = value as Record<string, unknown> | undefined;
  if (
    typeof r !== 'object' ||
    r === null ||
    typeof r.sessionKey !== 'string' ||
    r.sessionKey === '' ||
    typeof r.turnId !== 'string' ||
    r.turnId === '' ||
    typeof r.cleared !== 'boolean'
  ) {
    return undefined;
  }
  return {
    sessionKey: r.sessionKey,
    turnId: r.turnId,
    cleared: r.cleared,
    ...(typeof r.marker === 'string' ? { marker: r.marker } : {}),
    ...(typeof r.turnStartedAt === 'number' ? { turnStartedAt: r.turnStartedAt } : {}),
  };
}

/** The names of every turn result kept in `runDir` and not acknowledged yet — readable or not. */
export function unacknowledgedResults(runDir: string): string[] {
  try {
    return fs
      .readdirSync(runDir)
      .filter((name) => FILE.test(name))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function createTurnReportStore(runDir: string): TurnReportStore {
  const file = (ref: { sessionKey: string; turnId: string }) =>
    path.join(
      runDir,
      `ended-${createHash('sha256').update(`${ref.sessionKey}\0${ref.turnId}`).digest('hex').slice(0, 32)}.json`,
    );
  const read = (full: string): TurnReport | undefined => {
    try {
      return parse(readJsonFile(full));
    } catch {
      return undefined;
    }
  };
  return {
    save(report) {
      writeFileAtomic(file(report), JSON.stringify(report), 0o600);
    },
    acknowledge(ref) {
      fs.rmSync(file(ref), { force: true });
    },
    list() {
      if (!fs.existsSync(runDir)) return [];
      return fs
        .readdirSync(runDir)
        .filter((name) => FILE.test(name))
        .sort()
        .flatMap((name) => {
          const report = read(path.join(runDir, name));
          return report ? [report] : [];
        });
    },
  };
}
