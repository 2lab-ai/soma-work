import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

/** What `index.ts` must have in place before the first turn of a node card can start (`ClaudeHandler.awaitCardNode`). */
const source = fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');
const at = (text: string) => {
  const found = source.indexOf(text);
  expect(found, text).toBeGreaterThan(-1);
  expect(source.indexOf(text, found + 1), `${text} — once`).toBe(-1);
  return found;
};

describe('a node card’s turn finds its node directory from the first message on', () => {
  it('the directory is there before a node can connect, a message comes in or a cron job fires', () => {
    const directory = at('setUserNodeDirectory(getRemoteNodeServices().userNodes)');
    expect(directory).toBeLessThan(at('await startWebServer()'));
    expect(directory).toBeLessThan(at('await app.start()'));
    expect(directory).toBeLessThan(at('cronScheduler.start()'));
    expect(source).not.toContain('setUserNodeDirectory(undefined)'); // nor does a failed queue planner take it away
  });

  it('the wait counts from when nodes can connect', () => {
    expect(at('noteNodesCanConnect()')).toBeGreaterThan(at('await startWebServer()'));
    expect(at('noteNodesCanConnect()')).toBeLessThan(at('await app.start()'));
  });

  it('the cron scheduler asks the Slack handler whether the thread’s slot is free', () => {
    const made = source.slice(at('new CronScheduler({'), at('cronScheduler.start()'));
    expect(made).toContain('isHostTurnFree: (channel, threadTs) => slackHandler.isHostTurnFree(channel, threadTs)');
  });
});
