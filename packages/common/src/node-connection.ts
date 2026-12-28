/**
 * How a node turn's error opens when its connection to the node was lost — not ended on purpose, not refused. The error
 * crosses the Agent SDK, which keeps only its message ("Failed to spawn Claude Code process: …"), so the main side
 * writes these words (`remote-claude-process.ts`) and the turn's retry reads them (`stream-executor.ts`).
 */
export const NODE_CONNECTION_LOST_TEXT = 'the connection to the node was lost before the CLI exited';

/** Whether an error's text says the turn ended on a lost node connection: run again, it may well go through. */
export function isNodeConnectionLost(text: string): boolean {
  return text.toLowerCase().includes(NODE_CONNECTION_LOST_TEXT.toLowerCase());
}
