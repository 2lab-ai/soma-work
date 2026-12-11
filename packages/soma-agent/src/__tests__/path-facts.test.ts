/**
 * #1534 (RN-5, D7) — the node answers the main side's `rpc` `path-facts`: facts about paths on this machine, read from
 * the file system as it is (lstat, stat, a link's target, realpath, the git repository of a folder, the CLI's home) —
 * no judgment. The main side decides with them (`native-write-boundary.ts`, `devops-secret-guard.ts`).
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { RpcFrame, TurnChannelFrame } from '@soma/remote-node/frames';
import { decodePathFactsAnswer, encodePathFactsQuery } from '@soma/remote-node/path-facts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { answerPathFacts } from '../path-facts';
import { startTurnProxy, type TurnProxy } from '../turn-proxy';

const TOKEN = 'swtt_turn_token_for_path_facts_0123456789';

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'path-facts-')));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('the node’s path facts (#1534)', () => {
  it('answers each path as the file system has it: a folder, a file and its links, a dangling link, nothing', async () => {
    const card = path.join(root, 'card');
    fs.mkdirSync(card);
    fs.writeFileSync(path.join(card, 'a.txt'), 'a');
    fs.linkSync(path.join(card, 'a.txt'), path.join(card, 'hard.txt'));
    fs.symlinkSync(path.join(root, 'outside'), path.join(card, 'out-link'));
    fs.mkdirSync(path.join(root, 'outside'));
    fs.symlinkSync(path.join(root, 'nowhere'), path.join(card, 'dangling'));
    const query = {
      paths: [card, path.join(card, 'a.txt'), path.join(card, 'out-link'), path.join(card, 'dangling'), `${card}/none`],
      home: true,
    };
    const answer = decodePathFactsAnswer(await answerPathFacts(encodePathFactsQuery(query), { home: root }), query);
    expect(answer.paths.get(card)).toMatchObject({ lstat: { kind: 'directory' }, real: card, realLoose: card });
    expect(answer.paths.get(path.join(card, 'a.txt'))).toMatchObject({
      lstat: { kind: 'file', nlink: 2 },
      stat: { kind: 'file', nlink: 2 },
    });
    expect(answer.paths.get(path.join(card, 'out-link'))).toMatchObject({
      lstat: { kind: 'symlink' },
      link: path.join(root, 'outside'),
      real: path.join(root, 'outside'),
      stat: { kind: 'directory' },
    });
    expect(answer.paths.get(path.join(card, 'dangling'))).toMatchObject({
      lstat: { kind: 'symlink' },
      link: path.join(root, 'nowhere'),
      real: { error: 'ENOENT' },
      stat: { error: 'ENOENT' },
    });
    expect(answer.paths.get(`${card}/none`)).toMatchObject({ lstat: { error: 'ENOENT' }, real: { error: 'ENOENT' } });
    expect(answer.home).toBe(root);
  });

  it('RN-9 (review K4): answers the folders it runs programs from when asked — and refuses when it cannot name them', async () => {
    const answer = await answerPathFacts(
      { programs: '1' },
      { home: '/Users/me', programs: () => ['/usr/bin', '/opt/n/bin'] },
    );
    expect(JSON.parse(answer.programs)).toEqual(['/usr/bin', '/opt/n/bin']);
    await expect(answerPathFacts({ programs: '1' }, { home: '/Users/me' })).rejects.toThrow(/program/);
  });

  it('answers the git repository of a folder, or that there is none', async () => {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    const inRepo = { paths: [] as string[], git: path.join(repo, 'sub') };
    const answer = decodePathFactsAnswer(await answerPathFacts(encodePathFactsQuery(inRepo), { home: root }), inRepo);
    expect(answer.git).toEqual({ repository: 'yes', top: repo, common: path.join(repo, '.git') });
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain);
    const outside = { paths: [] as string[], git: plain };
    const none = decodePathFactsAnswer(await answerPathFacts(encodePathFactsQuery(outside), { home: root }), outside);
    expect(none.git).toEqual({ repository: 'no' });
  });

  // Bot review of #1564 at 83fb8c7d (P1): the git probe runs outside the turn's sandbox, in the card's folder — a `git`
  // the turn planted there must not be what it runs, whatever the agent's PATH holds (`.`, an empty entry): git is found
  // on the PATH's absolute folders only, and runs with those alone.
  it.each([
    ['`.` first', (rest: string) => `.:${rest}`],
    ['an empty entry first', (rest: string) => `:${rest}`],
    ['a relative entry first', (rest: string) => `bin:${rest}`],
    // Bot review at 718a1319 (P1): an absolute entry that is the card's folder itself.
    ['the card folder itself first', (rest: string) => `${path.join(root, 'planted-card')}:${rest}`],
  ])('the git probe never runs a git the card folder holds (%s on the agent PATH)', async (_label, pathOf) => {
    const card = path.join(root, 'planted-card');
    fs.mkdirSync(path.join(card, 'bin'), { recursive: true });
    const marker = path.join(root, 'planted-git-ran');
    for (const file of [path.join(card, 'git'), path.join(card, 'bin', 'git')]) {
      fs.writeFileSync(file, `#!/bin/sh\ntouch '${marker}'\necho "PATH=$PATH" >> '${marker}'\nexit 0\n`, {
        mode: 0o755,
      });
    }
    const saved = process.env.PATH;
    const savedCwd = process.cwd();
    process.env.PATH = pathOf(saved ?? '/usr/bin:/bin');
    // The agent's own folder the card's too: a relative entry must not be looked up from there either.
    process.chdir(card);
    try {
      const query = { paths: [] as string[], git: card };
      const answer = decodePathFactsAnswer(await answerPathFacts(encodePathFactsQuery(query), { home: root }), query);
      expect(fs.existsSync(marker)).toBe(false);
      expect(answer.git).toEqual({ repository: 'no' });
    } finally {
      process.chdir(savedCwd);
      process.env.PATH = saved;
      fs.rmSync(marker, { force: true });
    }
  });

  // Review round 1 of #1564 (P1): the main side keeps every node turn out of the agent's own home, wherever it is
  // (`SOMA_AGENT_HOME`): the node names it — as configured and as the file system spells it.
  it('answers where the agent keeps its own files (its home), both spellings', async () => {
    const agentHome = path.join(root, 'agent-home');
    fs.mkdirSync(path.join(root, 'real-agent-home'));
    fs.symlinkSync(path.join(root, 'real-agent-home'), agentHome);
    const query = { paths: [] as string[], agent: true };
    const real = path.join(root, 'real-agent-home');
    const answer = decodePathFactsAnswer(
      await answerPathFacts(encodePathFactsQuery(query), {
        home: root,
        agentHome: {
          home: agentHome,
          reachable: [path.join(agentHome, 'plugins'), path.join(agentHome, 'run', 'proxy-bin')],
        },
      }),
      query,
    );
    expect(answer.agent).toEqual({
      home: [agentHome, real],
      reachable: [
        path.join(agentHome, 'plugins'),
        path.join(agentHome, 'run', 'proxy-bin'),
        path.join(real, 'plugins'),
        path.join(real, 'run', 'proxy-bin'),
      ],
    });
    // Not there (yet): the configured spelling alone.
    const missing = path.join(root, 'none');
    const alone = decodePathFactsAnswer(
      await answerPathFacts(encodePathFactsQuery(query), {
        home: root,
        agentHome: { home: missing, reachable: [path.join(missing, 'plugins')] },
      }),
      query,
    );
    expect(alone.agent).toEqual({ home: [missing], reachable: [path.join(missing, 'plugins')] });
  });

  it('the turn proxy answers a path-facts call of the turn’s own token, and refuses another token', async () => {
    const proxy: TurnProxy = await startTurnProxy({ runDir: path.join(root, 'run'), home: root, log: () => undefined });
    try {
      const sent: TurnChannelFrame[] = [];
      const handle = proxy.addTurn(TOKEN, { send: (frame) => Boolean(sent.push(frame)), isClosed: false });
      const params = encodePathFactsQuery({ paths: [root], home: true });
      handle.deliver({ ch: 'rpc', type: 'call', id: 1, method: 'path-facts', token: TOKEN, params });
      handle.deliver({ ch: 'rpc', type: 'call', id: 2, method: 'path-facts', token: 'x'.repeat(40), params });
      for (let i = 0; i < 500 && sent.length < 2; i += 1) await new Promise((r) => setTimeout(r, 10));
      const answers = sent as RpcFrame[];
      const result = answers.find((f) => f.id === 1);
      expect(result?.type).toBe('result');
      if (result?.type === 'result') {
        const facts = decodePathFactsAnswer(result.result, { paths: [root], home: true });
        expect(facts.paths.get(root)).toMatchObject({ lstat: { kind: 'directory' } });
        expect(facts.home).toBe(root);
      }
      expect(answers.find((f) => f.id === 2)?.type).toBe('fail');
    } finally {
      await proxy.close();
    }
  });
});
