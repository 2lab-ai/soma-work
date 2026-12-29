/**
 * The live turn (`src/live-turn`) on its way to the pages that show it (.prd/49 D22).
 *
 * A page says over the board's socket which session's chat it shows and how wide that is; it gets the turn at once, then
 * whatever moves. So a turn nobody looks at costs nothing, and a page that opened, came back or reconnected in the
 * middle of a turn has it right away. Times go as "how long ago": the page's clock is not this host's.
 *
 * Who may see is asked at every push. The calls name files and commands: they are for those who may read the work log,
 * the owner and admins. Whoever else sees the card gets the turn without them. A key is a thread's,
 * and a closed task's turn can still run when another task has its thread: only the turn of the session that is asked
 * about is shown, and with it goes the conversation it is of, which the page compares with the one it shows.
 */

import { endedLegOf, type LiveTurnView, liveTurnOf } from '../live-turn/live-turn';
import { ROWS_MAX } from '../live-turn/tool-group';

/** What a client may see of a session. `calls`: the turn's calls too. */
export interface LiveSight {
  session: { conversationId?: string };
  calls: boolean;
}

export interface LiveClient {
  send(data: string): void;
  live?: { wireKey: string; sessionKey: string; cols: number; rows: number; sent?: string };
  /** How many bytes wait for the page to read them. */
  backlog?(): number;
  /** When its own question was last answered, and the answer that is due. */
  answeredAt?: number;
  answering?: ReturnType<typeof setTimeout>;
}

export interface LiveTurnPushDeps<C extends LiveClient> {
  clients(): Iterable<C>;
  /** The session a page means by a key; undefined: none of this instance. */
  sessionKeyOf(wireKey: string): string | undefined;
  sightOf(client: C, sessionKey: string): LiveSight | undefined;
  drop(client: C): void;
}

const COLS = { min: 30, max: 240, unknown: 80 };
/** A page that opens a chat is answered at once; one that asks more often than this, for what it asked last. */
const ANSWER_EVERY_MS = 250;
/** A page that does not read gets nothing more on top of this, and the state of then once it does. */
const BACKLOG_MAX = 4 * 1024 * 1024;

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
    const { live } = client;
    const sight = live && deps.sightOf(client, sessionKey);
    // A client that may see nothing hears nothing, but for what it was told before: that is taken back.
    if (!live || (!sight && live.sent === undefined)) return;
    const running = liveTurnOf(sessionKey);
    const view =
      sight && running?.session === sight.session ? running.view(sight.calls ? live.cols : undefined, live.rows) : null;
    const over = !sight || view ? undefined : endedLegOf(sight.session);
    const conv = sight?.session.conversationId;
    const known = JSON.stringify([view, over, conv]);
    if (live.sent === known) return;
    if ((client.backlog?.() ?? 0) > BACKLOG_MAX) {
      later(client, ANSWER_EVERY_MS);
      return;
    }
    live.sent = known;
    const turn = view && onTheWire(view, Date.now());
    try {
      // `ended`: the leg that is over, which the card may still call running.
      client.send(JSON.stringify({ type: 'live_turn', key: live.wireKey, conv, turn, ended: over }));
    } catch {
      deps.drop(client);
    }
  };
  const answer = (client: C): void => {
    client.answering = undefined;
    client.answeredAt = Date.now();
    if (client.live) tell(client, client.live.sessionKey);
  };
  const later = (client: C, ms: number): void => {
    if (client.answering || ![...deps.clients()].includes(client)) return;
    client.answering = setTimeout(() => answer(client), ms);
    client.answering.unref?.();
  };
  return {
    heard(client, data) {
      const asked = readAsked(data);
      if (!asked) return false;
      const sessionKey = asked.wireKey === '' ? undefined : deps.sessionKeyOf(asked.wireKey);
      const before = client.live?.wireKey === asked.wireKey ? client.live : undefined;
      if (sessionKey === undefined) client.live = undefined;
      else if (before?.cols !== asked.cols || before.rows !== asked.rows) {
        client.live = { ...asked, sessionKey, sent: before?.sent };
        if (client.answering) return true;
        // The host's clock can be set back: never longer than that.
        const wait = Math.min(ANSWER_EVERY_MS, (client.answeredAt ?? 0) + ANSWER_EVERY_MS - Date.now());
        if (wait <= 0) answer(client);
        else later(client, wait);
      }
      return true;
    },
    watched(sessionKey) {
      for (const { live } of deps.clients()) if (live?.sessionKey === sessionKey) return true;
      return false;
    },
    send(sessionKey) {
      for (const client of deps.clients()) if (client.live?.sessionKey === sessionKey) tell(client, sessionKey);
    },
  };
}

/**
 * `{"type":"live","key":"<session>","cols":96,"rows":8}`: the page shows this chat and has room for that much of the
 * calls; an empty key: none.
 */
function readAsked(data: string): { wireKey: string; cols: number; rows: number } | undefined {
  if (data.length > 1_000) return undefined;
  let asked: { type?: unknown; key?: unknown; cols?: unknown; rows?: unknown } | null;
  try {
    asked = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (asked?.type !== 'live' || typeof asked.key !== 'string') return undefined;
  const within = (value: unknown, min: number, max: number, unknown: number) =>
    Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value as number))) : unknown;
  return {
    wireKey: asked.key,
    cols: within(asked.cols, COLS.min, COLS.max, COLS.unknown),
    rows: within(asked.rows, 0, ROWS_MAX, ROWS_MAX),
  };
}

/** `id`: the moment the turn's clock began, which the card carries too. */
function onTheWire({ startedAt, since, ...turn }: LiveTurnView, now: number): object {
  return { id: startedAt, ...turn, ms: Math.max(0, now - startedAt), phaseMs: Math.max(0, now - since) };
}
