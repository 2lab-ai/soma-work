/**
 * Lane names and `config.json#workQueues` (.prd/36 v2 D11): lanes need no configuration; the config only pins them.
 */
import { describe, expect, it } from 'vitest';
import {
  isQueueName,
  normalizeQueueName,
  parseLaneThreadsConfig,
  parseWorkQueuesConfig,
  readLaneThreadsFromConfigFile,
} from './config';

describe('normalizeQueueName', () => {
  it('keeps a lane name as its one spelling: lower case, trimmed', () => {
    expect(normalizeQueueName(' QA-Dev2 ')).toBe('qa-dev2');
    expect(normalizeQueueName('release.train_1')).toBe('release.train_1');
  });
  it('reads the v1 `<lane>:<env>` form as `<lane>-<env>`, the environment without a deploy branch prefix', () => {
    expect(normalizeQueueName('qa:dev2')).toBe('qa-dev2');
    expect(normalizeQueueName('deploy:deploy/dev2')).toBe('deploy-dev2');
    expect(normalizeQueueName('deploy:refs/heads/deploy/DEV2')).toBe('deploy-dev2');
  });
});

describe('isQueueName', () => {
  it('a short lower-case name', () => {
    expect(isQueueName('qa-dev2')).toBe(true);
    expect(isQueueName('a')).toBe(true);
    expect(isQueueName('')).toBe(false);
    expect(isQueueName('-qa')).toBe(false);
    expect(isQueueName('qa dev2')).toBe(false);
    expect(isQueueName('QA')).toBe(false);
    expect(isQueueName('x'.repeat(49))).toBe(false);
  });
});

describe('parseWorkQueuesConfig — the lanes a host pins', () => {
  it('lane → environments pins `<lane>-<env>`, in order, each once', () => {
    expect(parseWorkQueuesConfig({ deploy: ['dev2', 'stage0'], qa: ['dev2', 'DEV2'] })).toEqual({
      queues: ['deploy-dev2', 'deploy-stage0', 'qa-dev2'],
      warnings: [],
    });
  });

  it('nothing configured pins nothing (lanes still work: they exist from their first entry)', () => {
    expect(parseWorkQueuesConfig(undefined)).toEqual({ queues: [], warnings: [] });
    expect(parseWorkQueuesConfig([])).toEqual({ queues: [], warnings: [] });
  });

  it('skips a bad name or shape with a warning', () => {
    const { queues, warnings } = parseWorkQueuesConfig({ qa: ['dev', 'bad name'], 'x y': ['dev'], deploy: 'dev' });
    expect(queues).toEqual(['qa-dev']);
    expect(warnings).toHaveLength(3);
  });

  it('reads the #726 array form with a warning', () => {
    const { queues, warnings } = parseWorkQueuesConfig([
      { id: 'deploy-dev2', workflow: 'deploy', targets: ['deploy/dev2', 'refs/heads/deploy/stage0'] },
    ]);
    expect(queues).toEqual(['deploy-dev2', 'deploy-stage0']);
    expect(warnings.join(' ')).toMatch(/old array form/);
  });

  it('anything else pins nothing, with a warning', () => {
    expect(parseWorkQueuesConfig('deploy')).toEqual({ queues: [], warnings: [expect.stringMatching(/workQueues/)] });
  });
});

describe('parseLaneThreadsConfig — config.json#workQueueThreads', () => {
  it('reads a channel per lane, the group to mention at a run start, and where Jira keys link', () => {
    expect(
      parseLaneThreadsConfig({
        'qa-staging': {
          channel: 'C0QATHRD01',
          mention: '<!subteam^S0QAGROUP1|qa-team>',
          browse: 'https://tracker.example/browse',
        },
      }),
    ).toEqual({
      threads: {
        'qa-staging': {
          channel: 'C0QATHRD01',
          mention: '<!subteam^S0QAGROUP1|qa-team>',
          browse: 'https://tracker.example/browse',
        },
      },
      warnings: [],
    });
  });

  it('a lane name is read in its one spelling; mention and browse are optional', () => {
    expect(parseLaneThreadsConfig({ 'QA:staging': { channel: 'C0QATHRD01' } }).threads).toEqual({
      'qa-staging': { channel: 'C0QATHRD01' },
    });
  });

  it('skips with a warning what is not a channel id, a mention, or an https link — never posts raw markup', () => {
    const r = parseLaneThreadsConfig({
      'qa-staging': { channel: '#qa' },
      'qa-preview': { channel: 'C0PREVIEW1', mention: '@qa-team' },
      'qa-x': { channel: 'C0X000001', browse: 'javascript:x' },
    });
    expect(r.threads).toEqual({ 'qa-preview': { channel: 'C0PREVIEW1' }, 'qa-x': { channel: 'C0X000001' } });
    expect(r.warnings).toHaveLength(3);
  });

  it('a channel-wide mention cannot notify from a thread reply: <!here>, <!channel>, <!everyone> are left out, saying why', () => {
    const r = parseLaneThreadsConfig({
      'qa-staging': { channel: 'C0QATHRD01', mention: '<!here>' },
      'qa-preview': { channel: 'C0PREVIEW1', mention: '<!channel>' },
      'qa-x': { channel: 'C0X000001', mention: '<!everyone>' },
    });
    expect(r.threads).toEqual({
      'qa-staging': { channel: 'C0QATHRD01' },
      'qa-preview': { channel: 'C0PREVIEW1' },
      'qa-x': { channel: 'C0X000001' },
    });
    expect(r.warnings).toHaveLength(3);
    for (const w of r.warnings) expect(w).toMatch(/thread reply/);
  });

  it('nothing configured = no lane posts a thread', () => {
    expect(parseLaneThreadsConfig(undefined)).toEqual({ threads: {}, warnings: [] });
    expect(parseLaneThreadsConfig([]).warnings).toHaveLength(1);
  });
});

describe('parseLaneThreadsConfig — allow', () => {
  it('keeps Slack user ids and environment users, and warns about the rest', () => {
    const r = parseLaneThreadsConfig({
      'qa-staging': { channel: 'C0QATHRD01', allow: ['U0AAAAAAA', 'env:qa-env', 'bob'] },
    });
    expect(r.threads['qa-staging'].allow).toEqual(['U0AAAAAAA', 'env:qa-env']);
    expect(r.warnings).toHaveLength(1);
  });
});

describe('readLaneThreadsFromConfigFile — a config it cannot read is not an empty one', () => {
  it('before any good read an unreadable file throws (the lane threads skip that look); after one it keeps the last', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-threads-config-'));
    const file = path.join(dir, 'config.json');
    const read = readLaneThreadsFromConfigFile(file);
    expect(read()).toEqual({});
    fs.writeFileSync(file, '{broken');
    expect(() => read()).toThrow();
    fs.writeFileSync(file, JSON.stringify({ workQueueThreads: { 'qa-staging': { channel: 'C0QATHRD01' } } }));
    expect(read()).toEqual({ 'qa-staging': { channel: 'C0QATHRD01' } });
    fs.writeFileSync(file, '{broken again');
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5_000));
    expect(read()).toEqual({ 'qa-staging': { channel: 'C0QATHRD01' } });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
