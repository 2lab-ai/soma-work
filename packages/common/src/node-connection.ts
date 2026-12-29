/**
 * How a node turn's error opens when its connection to the node was lost — not ended on purpose, not refused. The error
 * crosses the Agent SDK, which keeps only its message ("Failed to spawn Claude Code process: …"), so the main side
 * writes these words (`remote-claude-process.ts`) and the turn's retry reads them (`stream-executor.ts`).
 */
export const NODE_CONNECTION_LOST_TEXT = 'the connection to the node was lost before the CLI exited';

/**
 * Whether an error's message says the turn ended on a lost node connection: run again, it may well go through. Only the
 * main side's own words count: the close reason follows them in parentheses and can be the node's text.
 */
export function isNodeConnectionLost(message: string): boolean {
  return message.split('(', 1)[0].includes(NODE_CONNECTION_LOST_TEXT);
}

/**
 * `code` of a turn's error when its card's node was offline, so nothing was sent: `NODE_AWAY` — refused before the turn
 * began (it can wait for the node), `NODE_LEFT` — the node was gone when the turn asked for its channel (it left just
 * then, or is restarting into a new agent). Set only on errors the main host made itself; the words never left it.
 */
export const NODE_AWAY_CODE = 'NODE_AWAY';
export const NODE_LEFT_CODE = 'NODE_LEFT';
/** … and of one refused because its owner deleted the node: it never comes back, nothing waits for it. */
export const NODE_DELETED_CODE = 'NODE_DELETED';

/** How long a card waits for a node that is away, from the last person's message it could not run (ms). */
export const NODE_AWAY_WAIT_MS = 24 * 60 * 60_000;

const GONE = { [NODE_AWAY_CODE]: 'away', [NODE_LEFT_CODE]: 'left', [NODE_DELETED_CODE]: 'deleted' } as const;

/** Why nothing was sent to the card's node ({@link NODE_AWAY_CODE}), when that is what the error says, else undefined. */
export function nodeGoneOf(error: unknown): 'away' | 'left' | 'deleted' | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && code in GONE ? GONE[code as keyof typeof GONE] : undefined;
}
