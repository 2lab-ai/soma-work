/**
 * #1534 (RN-5, D7) — the wire shape of `rpc` `path-facts`: the main side asks a node for facts about paths on the node
 * (lstat, stat, the link's target, realpath, the git repository of a folder, the home directory); the node answers
 * facts only — the judgment stays on the main side. Strict both ways: a query the node cannot read is refused, and an
 * answer that leaves any asked fact out, or carries one of the wrong shape, is incomplete (the main side refuses the
 * write it was asked for, V5.2).
 */
import { describe, expect, it } from 'vitest';
import { decodeFrame, RPC_METHODS } from '../frames';
import {
  decodePathFactsAnswer,
  decodePathFactsQuery,
  encodePathFactsAnswer,
  encodePathFactsQuery,
  PATH_FACTS_MAX_PATH,
  PATH_FACTS_MAX_PATHS,
  type PathFact,
  PathFactsError,
} from '../path-facts';

const fact = (over: Partial<PathFact> = {}): PathFact => ({
  lstat: { kind: 'directory', nlink: 3 },
  stat: { kind: 'directory', nlink: 3 },
  real: '/Users/owner/soma-work/card',
  realLoose: '/Users/owner/soma-work/card',
  ...over,
});

describe('path-facts on the wire (#1534)', () => {
  it('is an rpc method both sides know', () => {
    expect(RPC_METHODS).toContain('path-facts');
    const frame = decodeFrame(
      JSON.stringify({
        ch: 'rpc',
        type: 'call',
        id: 7,
        method: 'path-facts',
        token: 'x'.repeat(32),
        params: encodePathFactsQuery({ paths: ['/a', '/a/b'], git: '/a', home: true }),
      }),
    );
    expect(frame).toMatchObject({ ch: 'rpc', type: 'call', method: 'path-facts' });
  });

  it('a query round-trips: the paths in order, the git folder, the home', () => {
    const query = { paths: ['/', '/Users', '/Users/owner/soma-work/card/x.txt'], git: '/Users/owner', home: true };
    expect(decodePathFactsQuery(encodePathFactsQuery(query))).toEqual(query);
    expect(decodePathFactsQuery(encodePathFactsQuery({ paths: ['/x'] }))).toEqual({ paths: ['/x'] });
  });

  it('a query is refused when it is not absolute paths within the bounds', () => {
    expect(() => encodePathFactsQuery({ paths: ['relative/x'] })).toThrow(PathFactsError);
    expect(() => encodePathFactsQuery({ paths: [`/${'a'.repeat(PATH_FACTS_MAX_PATH)}`] })).toThrow(PathFactsError);
    expect(() => encodePathFactsQuery({ paths: ['/a\0b'] })).toThrow(PathFactsError);
    const many = Array.from({ length: PATH_FACTS_MAX_PATHS + 1 }, (_, i) => `/p${i}`);
    expect(() => encodePathFactsQuery({ paths: many })).toThrow(PathFactsError);
    expect(() => decodePathFactsQuery({ p0: 'x' })).toThrow(PathFactsError);
    expect(() => decodePathFactsQuery({ q0: '/x' })).toThrow(PathFactsError);
    expect(() => decodePathFactsQuery({})).toThrow(PathFactsError);
  });

  it('an answer round-trips: every fact of every path, the link target, git, home', () => {
    const query = { paths: ['/a', '/a/link'], git: '/a', home: true };
    const facts: PathFact[] = [
      fact(),
      fact({
        lstat: { kind: 'symlink', nlink: 1 },
        link: '/elsewhere',
        stat: { error: 'ENOENT' },
        real: { error: 'ENOENT' },
        realLoose: { error: 'ENOENT' },
      }),
    ];
    const answer = encodePathFactsAnswer(query, {
      paths: facts,
      git: { repository: 'yes', top: '/a', common: '/a/.git' },
      home: '/Users/owner',
    });
    const decoded = decodePathFactsAnswer(answer, query);
    expect(decoded.paths.get('/a')).toEqual(facts[0]);
    expect(decoded.paths.get('/a/link')).toEqual(facts[1]);
    expect(decoded.git).toEqual({ repository: 'yes', top: '/a', common: '/a/.git' });
    expect(decoded.home).toBe('/Users/owner');
  });

  it('an answer that leaves an asked fact out, or carries a malformed one, is incomplete (V5.2)', () => {
    const query = { paths: ['/a', '/b'], git: '/a', home: true };
    const full = encodePathFactsAnswer(query, {
      paths: [fact(), fact()],
      git: { repository: 'no' },
      home: '/Users/owner',
    });
    const without = (key: string) => Object.fromEntries(Object.entries(full).filter(([k]) => k !== key));
    expect(() => decodePathFactsAnswer(without('p1'), query)).toThrow(PathFactsError);
    expect(() => decodePathFactsAnswer(without('git'), query)).toThrow(PathFactsError);
    expect(() => decodePathFactsAnswer(without('home'), query)).toThrow(PathFactsError);
    expect(() => decodePathFactsAnswer({ ...full, p0: '{"lstat":1}' }, query)).toThrow(PathFactsError);
    expect(() => decodePathFactsAnswer({ ...full, p0: 'not json' }, query)).toThrow(PathFactsError);
    expect(() => decodePathFactsAnswer({ ...full, home: 'relative' }, query)).toThrow(PathFactsError);
    // A symbolic link without its target, a real path that is not absolute: incomplete too.
    const linkNoTarget = JSON.stringify({ ...fact(), lstat: { kind: 'symlink', nlink: 1 } });
    expect(() => decodePathFactsAnswer({ ...full, p0: linkNoTarget }, query)).toThrow(PathFactsError);
    // Review of #1564 (bot P2): each mandatory fact checked on its own — a bad link count, a missing or relative
    // loose real path — in an answer otherwise well formed.
    for (const bad of [
      { ...fact(), stat: { kind: 'file', nlink: -1 } },
      { ...fact(), stat: { kind: 'file', nlink: 1.5 } },
      { lstat: fact().lstat, stat: fact().stat, real: fact().real },
      { ...fact(), realLoose: 'relative/path' },
    ]) {
      expect(() => decodePathFactsAnswer({ ...full, p0: JSON.stringify(bad) }, query), JSON.stringify(bad)).toThrow(
        PathFactsError,
      );
    }
    // …and a link target on an entry that is not a link (a node making a folder look like a link to somewhere).
    const targetNoLink = JSON.stringify({ ...fact(), link: '/elsewhere' });
    expect(() => decodePathFactsAnswer({ ...full, p0: targetNoLink }, query)).toThrow(PathFactsError);
    const relativeReal = JSON.stringify({ ...fact(), real: 'x/y' });
    expect(() => decodePathFactsAnswer({ ...full, p0: relativeReal }, query)).toThrow(PathFactsError);
    // An answer about a path it was not asked: refused rather than taken.
    expect(() => decodePathFactsAnswer({ ...full, p2: JSON.stringify(fact()) }, query)).toThrow(PathFactsError);
  });

  // Review round 1 of #1564 (P1): the node's own home (its key) — where the main side keeps every node turn out of —
  // and the folders in it a turn must still reach (the node's layout is its own).
  it('the agent home: asked with `agent`, answered as its spellings and the folders a turn reaches in it, strictly', () => {
    const query = { paths: ['/a'], agent: true };
    expect(decodePathFactsQuery(encodePathFactsQuery(query))).toEqual(query);
    const agent = {
      home: ['/Users/owner/.soma-agent', '/private/Users/owner/.soma-agent'],
      reachable: ['/Users/owner/.soma-agent/plugins', '/private/Users/owner/.soma-agent/run/proxy-bin'],
    };
    const full = encodePathFactsAnswer(query, { paths: [fact()], agent });
    expect(decodePathFactsAnswer(full, query).agent).toEqual(agent);
    // Asked and not answered, answered and not asked, or not that shape: incomplete.
    const { agent: _, ...withoutAgent } = full;
    expect(() => decodePathFactsAnswer(withoutAgent, query)).toThrow(PathFactsError);
    expect(() => decodePathFactsAnswer(full, { paths: ['/a'] })).toThrow(PathFactsError);
    for (const bad of [
      { home: [], reachable: [] },
      { home: ['relative'], reachable: [] },
      { home: ['/a', '/b', '/c'], reachable: [] },
      { home: ['/h'], reachable: ['/elsewhere/plugins'] },
      { home: ['/h'], reachable: ['/h'] },
      { home: ['/h'], reachable: ['/hx/plugins'] },
      { home: ['/h'] },
      { home: ['/h'], reachable: [], extra: 1 },
      ['/h'],
    ]) {
      expect(() => decodePathFactsAnswer({ ...full, agent: JSON.stringify(bad) }, query), JSON.stringify(bad)).toThrow(
        PathFactsError,
      );
    }
    expect(() => decodePathFactsAnswer({ ...full, agent: 'not json' }, query)).toThrow(PathFactsError);
    expect(() => decodePathFactsQuery({ agent: '2' })).toThrow(PathFactsError);
  });
});
