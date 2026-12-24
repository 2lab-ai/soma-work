/** A Slack request that fails must not leave the bot's token in a log. */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { inspect } from 'node:util';
import { WebClient } from '@slack/web-api';
import { SLACK_CLIENT_OPTIONS } from '@soma/common/slack-client-options';
import { StderrLogger } from 'somalib/stderr-logger';
import { afterEach, describe, expect, it, vi } from 'vitest';

const TOKEN = 'xoxb-000000-not-a-real-token';

/** The error of a call to a Slack that is not there. */
async function failedCall(options: object): Promise<Error> {
  const client = new WebClient(TOKEN, {
    slackApiUrl: 'http://127.0.0.1:9/api/',
    retryConfig: { retries: 0 },
    logLevel: 'error' as never,
    ...options,
  });
  return client.auth.test().then(
    () => Promise.reject(new Error('it answered')),
    (error: Error) => error,
  );
}

describe('a Slack request that did not get through', () => {
  afterEach(() => vi.restoreAllMocks());

  it('its error says what failed and holds no token, however it is printed', async () => {
    const error = await failedCall(SLACK_CLIENT_OPTIONS);
    expect(error.message).toContain('ECONNREFUSED');
    for (const printed of [inspect(error, { depth: 10 }), JSON.stringify(error)]) expect(printed).not.toContain(TOKEN);
  });

  it('nor does the log of the shared libraries, given an error that carries the request', async () => {
    const error = await failedCall({});
    expect(inspect(error, { depth: 10 })).toContain(TOKEN);
    let written = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((line) => {
      written += String(line);
      return true;
    });
    const logger = new StderrLogger('test');
    logger.error('failed', error);
    logger.warn('failed', error);
    logger.warn('failed', { requestId: 'r1', error });
    vi.restoreAllMocks();
    expect(written.match(/ECONNREFUSED/g)?.length).toBeGreaterThanOrEqual(3);
    expect(written).toContain('r1');
    expect(written).not.toContain(TOKEN);
  });

  it('every client is made that way', () => {
    const root = path.resolve(__dirname, '../..');
    const files = execFileSync('git', ['ls-files', 'src', 'packages', 'somalib'], { cwd: root, encoding: 'utf-8' })
      .split('\n')
      .filter((file) => /\.ts$/.test(file) && !/\.d\.ts$|\.test\.ts$|__tests__|__fixtures__/.test(file));
    const made = files.flatMap((file) =>
      [
        ...fs
          .readFileSync(path.join(root, file), 'utf-8')
          .matchAll(/new (?:WebClient|App|SocketModeReceiver)\([^;]*;/g),
      ].map(([text]) => ({ file, safe: text.includes('SLACK_CLIENT_OPTIONS') })),
    );
    expect(made.length).toBeGreaterThanOrEqual(9);
    expect(made.filter(({ safe }) => !safe)).toEqual([]);
  });
});
