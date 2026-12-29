/**
 * The live turn (`src/live-turn`) on its way to the pages that show it (.prd/49 D22).
 *
 * A page says over the board's socket which session's chat it shows and how wide that is; it gets the turn at once, then
 * whatever moves. So a turn nobody looks at costs nothing, and a page that opened, came back or reconnected in the
 * middle of a turn has it right away. Times go as "how long ago": the page's clock is not this host's.
 *
 * Who may see is asked at every push. The calls name files and commands and quote a failure: they are for those who may
 * read the work log, the owner and admins. Whoever else sees the card gets the turn without them.
 */

import { type LiveTurnView, liveTurnOf } from '../live-turn/live-turn';

/** `calls`: the whole turn. `turn`: without its calls. */
export type LiveSight = 'calls' | 'turn';

export interface LiveClient {
  send(data: string): void;
  live?: { wireKey: string; cols: number; sent?: string };
}

export interface LiveTurnPushDeps<C extends LiveClient> {
  clients(): Iterable<C>;
  /** A session's key as the pages know it, and back (undefined: not a session of this instance). */
  wireKeyOf(sessionKey: string): string;
  sessionKeyOf(wireKey: string): string | undefined;
  sightOf(client: C, sessionKey: string): LiveSight | undefined;
  drop(client: C): void;
}

const COLS = { min: 30, max: 240, unknown: 80 };
/** On a phone the chat keeps most of the screen. */
const NARROW = { cols: 60, rows: 4 };

export interface LiveTurnPush<C> {
  /** Reads a page's message; whether it was one of these. */
  heard(client: C, data: string): boolean;
  /** Somebody looks at the session's chat. */
  watched(sessionKey: string): boolean;
  /** Tells the pages that show the session's chat what is new to them. */
  send(sessionKey: string): void;
}

export function createLiveTurnPush<C extends LiveClient>(deps: LiveTurnPushDeps<C>): LiveTurnPush<C> {
  const tell = (client: C, sessionKey: string): void => {
    const sight = client.live && deps.sightOf(client, sessionKey);
    if (!client.live || !sight) return;
    const { cols, wireKey } = client.live;
    const turn = liveTurnOf(sessionKey)?.view(cols, cols < NARROW.cols ? NARROW.rows : undefined);
    if (turn && sight === 'turn') delete turn.activity;
    const known = JSON.stringify(turn ?? null);
    if (client.live.sent === known) return;
    client.live.sent = known;
    try {
      client.send(JSON.stringify({ type: 'live_turn', key: wireKey, turn: turn ? onTheWire(turn, Date.now()) : null }));
    } catch {
      deps.drop(client);
    }
  };
  return {
    heard(client, data) {
      const asked = readAsked(data);
      if (!asked) return false;
      client.live = asked.wireKey === '' ? undefined : asked;
      const sessionKey = client.live && deps.sessionKeyOf(asked.wireKey);
      if (sessionKey === undefined) client.live = undefined;
      else tell(client, sessionKey);
      return true;
    },
    watched(sessionKey) {
      const wireKey = deps.wireKeyOf(sessionKey);
      for (const { live } of deps.clients()) if (live?.wireKey === wireKey) return true;
      return false;
    },
    send(sessionKey) {
      const wireKey = deps.wireKeyOf(sessionKey);
      for (const client of deps.clients()) if (client.live?.wireKey === wireKey) tell(client, sessionKey);
    },
  };
}

/** `{"type":"live","key":"<session>","cols":96}`: the page shows this chat; an empty key: none. */
function readAsked(data: string): { wireKey: string; cols: number } | undefined {
  if (data.length > 1_000) return undefined;
  let asked: { type?: unknown; key?: unknown; cols?: unknown } | null;
  try {
    asked = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (asked?.type !== 'live' || typeof asked.key !== 'string') return undefined;
  const cols = Number.isFinite(asked.cols) ? Math.floor(asked.cols as number) : COLS.unknown;
  return { wireKey: asked.key, cols: Math.min(COLS.max, Math.max(COLS.min, cols)) };
}

/** `id`: the moment the turn's clock began, which the card carries too. */
function onTheWire({ startedAt, since, ...turn }: LiveTurnView, now: number): object {
  return { id: startedAt, ...turn, ms: Math.max(0, now - startedAt), phaseMs: Math.max(0, now - since) };
}
