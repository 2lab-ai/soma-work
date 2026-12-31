/**
 * How a node turn's error opens when its connection to the node was lost — not ended on purpose, not refused. The error
 * crosses the Agent SDK, which keeps only its message ("Failed to spawn Claude Code process: …"), so the main side
 * writes these words (`remote-claude-process.ts`) and the turn's retry reads them (`stream-executor.ts`).
 */
export const NODE_CONNECTION_LOST_TEXT = 'the connection to the node was lost before the CLI exited';
/** …and what follows when not even the turn's request went out: the retry then has to bring it again. */
export const NODE_TURN_UNDELIVERED_TEXT = `${NODE_CONNECTION_LOST_TEXT}, and before the turn reached the node`;

/**
 * Whether an error's message says the turn ended on a lost node connection: run again, it may well go through. Only the
 * main side's own words count: the close reason follows them in parentheses and can be the node's text.
 */
export function isNodeConnectionLost(message: string): boolean {
  return message.split('(', 1)[0].includes(NODE_CONNECTION_LOST_TEXT);
}

/** Whether it says so of a turn of which nothing reached the node ({@link NODE_TURN_UNDELIVERED_TEXT}). */
export function isNodeTurnUndelivered(message: string): boolean {
  return message.split('(', 1)[0].includes(NODE_TURN_UNDELIVERED_TEXT);
}
