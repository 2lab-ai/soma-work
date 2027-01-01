import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

/** `index.ts` gives the scheduler the Slack handler's answer: without it every queued fire is dropped at a held slot. */
const source = fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');

describe('the cron scheduler and the thread’s slot', () => {
  it('the scheduler asks the Slack handler whether a host turn would start now', () => {
    const start = source.indexOf('new CronScheduler({');
    expect(start).toBeGreaterThan(-1);
    const made = source.slice(start, source.indexOf('cronScheduler.start()', start));
    expect(made).toContain('isHostTurnFree: (channel, threadTs) => slackHandler.isHostTurnFree(channel, threadTs)');
  });
});
