/**
 * #1534 (RN-5, D7 · V5.2) — the main side judges a node card's file writes with facts the node answers
 * (`workspace-host.ts`, the remote WorkspaceHost): the write boundary (`native-write-boundary.ts`) and the secret paths
 * (`devops-secret-guard.ts`) run their own code on the node's facts — none of this host's file system. A node that does
 * not answer in time, or answers incompletely, gets its write refused.
 *
 * The node here is an in-memory file system under `/node` — a path this host does not have — answered in the wire
 * shape (`encodePathFactsAnswer`): what the checks decide can only come from it.
 */
import * as path from 'node:path';
import {
  decodePathFactsQuery,
  encodePathFactsAnswer,
  type PathFact,
  type PathFactsQuery,
} from '@soma/remote-node/path-facts';
import { describe, expect, it } from 'vitest';
import { checkDevopsSecretPath } from '../../agent-runtime/policy/devops-secret-guard';
import { createNativeWriteCheck } from '../../agent-runtime/policy/native-write-boundary';
import { localPathFacts, PathFactsUnknown } from '../../agent-runtime/policy/path-facts';
import { SECRETS_DIR } from '../../env-paths';
import { createNodeWorkspace, MAX_PATH_FACTS_ROUNDS } from '../workspace-host';

type Entry = { kind: 'directory' } | { kind: 'file'; nlink?: number } | { kind: 'symlink'; target: string };

/** A node's file system in memory: absolute path → entry (parents must be listed). */
function nodeFs(entries: Record<string, Entry>, home = '/node/home') {
  const table = new Map<string, Entry>([['/', { kind: 'directory' }], ...Object.entries(entries)]);
  const resolve = (p: string, depth = 0): string | { error: string } => {
    if (depth > 40) return { error: 'ELOOP' };
    let current = '/';
    const names = p.split('/').filter(Boolean);
    for (let i = 0; i < names.length; i += 1) {
      const next = path.posix.join(current, names[i]);
      const entry = table.get(next);
      if (!entry) return { error: 'ENOENT' };
      if (entry.kind === 'symlink') {
        const target = path.posix.resolve(current, entry.target);
        const rest = names.slice(i + 1);
        return resolve(rest.length ? path.posix.join(target, ...rest) : target, depth + 1);
      }
      if (entry.kind === 'file' && i < names.length - 1) return { error: 'ENOTDIR' };
      current = next;
    }
    return current;
  };
  const kindOf = (e: Entry) => ({ kind: e.kind, nlink: e.kind === 'file' ? (e.nlink ?? 1) : 1 });
  const factOf = (p: string): PathFact => {
    const own = table.get(p);
    const real = resolve(p);
    const followed = typeof real === 'string' ? table.get(real) : undefined;
    return {
      lstat: own ? kindOf(own) : { error: 'ENOENT' },
      stat: followed ? kindOf(followed) : { error: typeof real === 'string' ? 'ENOENT' : real.error },
      ...(own?.kind === 'symlink' ? { link: own.target } : {}),
      real,
      realLoose: real,
    };
  };
  const calls: PathFactsQuery[] = [];
  const answer = async (params: Readonly<Record<string, string>>) => {
    const query = decodePathFactsQuery(params);
    calls.push(query);
    return encodePathFactsAnswer(query, {
      paths: query.paths.map(factOf),
      ...(query.git !== undefined ? { git: { repository: 'no' as const } } : {}),
      ...(query.home ? { home } : {}),
    });
  };
  return { answer, calls };
}

const CARD = '/node/home/soma-work/card';
const node = () =>
  nodeFs({
    '/node': { kind: 'directory' },
    '/node/home': { kind: 'directory' },
    '/node/home/soma-work': { kind: 'directory' },
    [CARD]: { kind: 'directory' },
    [`${CARD}/notes.txt`]: { kind: 'file' },
    [`${CARD}/shared.txt`]: { kind: 'file', nlink: 2 },
    '/node/home/outside': { kind: 'directory' },
    [`${CARD}/out-link`]: { kind: 'symlink', target: '/node/home/outside' },
    [`${CARD}/dangling`]: { kind: 'symlink', target: '/node/home/nowhere' },
    [`${CARD}/store-link`]: { kind: 'symlink', target: SECRETS_DIR },
  });

describe('the node workspace: the main side’s write boundary on the node’s facts (#1534, V5.1 unit)', () => {
  it('a write inside the card’s folder passes; outside it, through a link out, a dangling link, a hard link — refused', async () => {
    const { answer } = node();
    const workspace = createNodeWorkspace(answer);
    const write = (file_path: string) =>
      workspace.judge((facts) => createNativeWriteCheck([CARD], CARD, facts)('Write', { file_path }));
    expect(await write(`${CARD}/new.txt`)).toBeNull();
    expect(await write('relative/inside.txt')).toBeNull();
    expect(await write(`${CARD}/notes.txt`)).toBeNull();
    expect(await write('/node/home/outside/x.txt')).toMatch(/lands outside/);
    expect(await write(`${CARD}/out-link/x.txt`)).toMatch(/lands outside/);
    expect(await write(`${CARD}/dangling`)).toMatch(/symbolic link to a missing target/);
    expect(await write(`${CARD}/shared.txt`)).toMatch(/hard links/);
    expect(await write('~/x.txt')).toMatch(/lands outside/);
  });

  it('this host’s own file system plays no part: the node’s paths do not exist here', async () => {
    // Judged on this host's file system, where none of the node's paths exist, the link is not seen and the write
    // through it passes — only the node's facts show it leaves the folder.
    expect(
      createNativeWriteCheck([CARD], CARD, localPathFacts)('Write', { file_path: `${CARD}/out-link/x` }),
    ).toBeNull();
    expect(
      await createNodeWorkspace(node().answer).judge((facts) =>
        createNativeWriteCheck([CARD], CARD, facts)('Write', { file_path: `${CARD}/out-link/x` }),
      ),
    ).toMatch(/lands outside/);
    const { answer, calls } = node();
    expect(
      await createNodeWorkspace(answer).judge((facts) =>
        createNativeWriteCheck([CARD], CARD, facts)('Write', { file_path: `${CARD}/new.txt` }),
      ),
    ).toBeNull();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.length).toBeLessThanOrEqual(MAX_PATH_FACTS_ROUNDS);
  });

  it('the secret paths are judged on the node’s facts too: a link in the folder that lands in the secret store', async () => {
    const { answer } = node();
    const workspace = createNodeWorkspace(answer);
    expect(await workspace.judge((facts) => checkDevopsSecretPath(`${CARD}/store-link/token`, facts))).toBe(
      'secret store path',
    );
    expect(await workspace.judge((facts) => checkDevopsSecretPath(`${CARD}/notes.txt`, facts))).toBeNull();
    // On this host the same spelling is an ordinary missing path.
    expect(checkDevopsSecretPath(`${CARD}/store-link/token`, localPathFacts)).toBeNull();
  });
});

describe('V5.2 — a path-facts answer that is late or incomplete refuses the write', () => {
  const judgeWrite = (call: (params: Readonly<Record<string, string>>) => Promise<Readonly<Record<string, string>>>) =>
    createNodeWorkspace(call, { timeoutMs: 200 }).judge((facts) =>
      createNativeWriteCheck([CARD], CARD, facts)('Write', { file_path: `${CARD}/new.txt` }),
    );

  it('no answer in time', async () => {
    const started = Date.now();
    const verdict = await judgeWrite(() => new Promise(() => undefined));
    expect(verdict).toMatch(/did not answer|in time/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('an answer that leaves a path out', async () => {
    const { answer } = node();
    const verdict = await judgeWrite(async (params) => {
      const full = await answer(params);
      const keys = Object.keys(full).filter((k) => k.startsWith('p'));
      return Object.fromEntries(Object.entries(full).filter(([k]) => k !== keys[keys.length - 1]));
    });
    expect(verdict).not.toBeNull();
    expect(verdict).toMatch(/incomplete|missing/);
  });

  it('an answer of the wrong shape, a failed call', async () => {
    expect(await judgeWrite(async () => ({ p0: '{}' }))).not.toBeNull();
    expect(await judgeWrite(() => Promise.reject(new Error('the turn’s connection is closed')))).toMatch(/closed/);
  });

  it('a node that keeps naming new paths runs out of rounds and is refused', async () => {
    let n = 0;
    const endless = nodeFs({});
    const verdict = await createNodeWorkspace(async (params) => {
      n += 1;
      return endless.answer(params);
    }).judge((facts) => {
      // A judge that asks a new path every round (a link chain that never ends); a fact it cannot have refuses.
      try {
        for (let i = 0; i <= n; i += 1) facts.lstat(`/chain/${i}`);
      } catch (error) {
        if (error instanceof PathFactsUnknown) return 'refused';
        throw error;
      }
      return 'judged';
    });
    expect(verdict).toBe('refused');
    expect(n).toBeLessThanOrEqual(MAX_PATH_FACTS_ROUNDS);
  });
});
