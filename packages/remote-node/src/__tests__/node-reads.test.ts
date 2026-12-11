/**
 * RN-7 (#1538, .prd/42 §3, R9 · R21): the main side reads a node card's code changes, its PR heads and a file of its
 * folder from the node — with no turn alive, over the control connection (`read` · `read-next` → `read-piece` ·
 * `read-failed`). The query names a folder relative to the node's work root and paths relative to that folder only (no
 * main path ever crosses); the node's answer is a fact the main side decodes strictly — a field it did not expect, a
 * value off its shape or past its cap, refuses the whole answer.
 */
import { describe, expect, it } from 'vitest';
import {
  agentAtLeast,
  decodeControlFrame,
  encodeControlFrame,
  MAX_CONTROL_FRAME_BYTES,
  NODE_READS_AGENT_VERSION,
} from '../control-frames';
import {
  decodeCheckoutDirsAnswer,
  decodeCheckoutReadAnswer,
  decodeCheckoutsAnswer,
  decodeContainsAnswer,
  decodeNodeReadQuery,
  encodeNodeReadQuery,
  MAX_NODE_FILE_BYTES,
  MAX_NODE_READ_PIECE_BYTES,
  MAX_NODE_READ_QUERY_BYTES,
  MAX_SKIP_COMMITS,
  type NodeReadQuery,
  NodeReadShapeError,
} from '../node-reads';

const SHA = 'a'.repeat(40);
const json = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8');

describe('review R1 of #1611 (F1) — which agents answer reads', () => {
  it('from NODE_READS_AGENT_VERSION on (`agentAtLeast`, as RN-6); before it, its prereleases or unreadable do not', () => {
    expect(NODE_READS_AGENT_VERSION).toBe('0.2.0');
    for (const v of ['0.2.0', '0.2.1', '0.3.0', '1.0.0', '0.10.0', '0.2.1-beta.1'])
      expect(agentAtLeast(v, NODE_READS_AGENT_VERSION), v).toBe(true);
    for (const v of ['0.1.0', '0.1.1', '0.1.9', '0.0.9', '0.2.0-beta.1', '', 'x'])
      expect(agentAtLeast(v, NODE_READS_AGENT_VERSION), v).toBe(false);
  });
});

describe('the read frames on the control connection', () => {
  it('main → node: read {id, query} and read-next {id, offset}; node → main: read-piece and read-failed', () => {
    const query = encodeNodeReadQuery({ kind: 'checkout-dirs', folder: 'card-1' });
    for (const [frame, sender] of [
      [{ type: 'read', id: 1, query }, 'main'],
      [{ type: 'read-next', id: 1, offset: 65_536 }, 'main'],
      [{ type: 'read-piece', id: 1, size: 3, offset: 0, data: 'YWJj' }, 'node'],
      [{ type: 'read-piece', id: 2, size: 0, offset: 0, data: '' }, 'node'],
      [{ type: 'read-failed', id: 1, reason: 'the path leaves the card folder' }, 'node'],
    ] as const) {
      expect(decodeControlFrame(encodeControlFrame(frame), sender)).toEqual(frame);
    }
  });

  it('each side sends only its own: a node never sends read, the main side never sends read-piece', () => {
    const query = encodeNodeReadQuery({ kind: 'checkouts', folder: 'card-1' });
    expect(() => decodeControlFrame(JSON.stringify({ type: 'read', id: 1, query }), 'node')).toThrow(/does not send/);
    expect(() =>
      decodeControlFrame(JSON.stringify({ type: 'read-piece', id: 1, size: 0, offset: 0, data: '' }), 'main'),
    ).toThrow(/does not send/);
  });

  it('refuses a frame off its shape: an extra field, an id that is no whole number, a piece past one frame', () => {
    const query = encodeNodeReadQuery({ kind: 'checkouts', folder: 'card-1' });
    const bad = [
      { type: 'read', id: 1, query, path: '/etc/passwd' },
      { type: 'read', id: 0, query },
      { type: 'read', id: 1.5, query },
      { type: 'read', id: 1, query: '' },
      { type: 'read-next', id: 1, offset: -1 },
      { type: 'read-piece', id: 1, size: 3, offset: 0, data: 'not base64!' },
      {
        type: 'read-piece',
        id: 1,
        size: 3,
        offset: 0,
        data: 'A'.repeat(Math.ceil(MAX_NODE_READ_PIECE_BYTES / 3) * 4 + 4),
      },
      { type: 'read-failed', id: 1, reason: '' },
    ];
    for (const frame of bad) {
      const sender = frame.type === 'read' || frame.type === 'read-next' ? 'main' : 'node';
      expect(() => decodeControlFrame(JSON.stringify(frame), sender), JSON.stringify(frame)).toThrow();
    }
  });

  it('a whole piece fits one control frame', () => {
    const data = Buffer.alloc(MAX_NODE_READ_PIECE_BYTES, 7).toString('base64');
    const text = encodeControlFrame({ type: 'read-piece', id: 9, size: MAX_NODE_READ_PIECE_BYTES, offset: 0, data });
    expect(text.length).toBeLessThan(MAX_CONTROL_FRAME_BYTES);
    expect(decodeControlFrame(text, 'node')).toMatchObject({ type: 'read-piece', id: 9 });
  });
});

describe('a read query names the card folder relative to the work root, and paths relative to the folder', () => {
  const queries: NodeReadQuery[] = [
    { kind: 'checkout-dirs', folder: 'card-1' },
    { kind: 'checkouts', folder: 'nested/card-2' },
    { kind: 'contains', folder: 'card-1', dir: 'repo', sha: SHA },
    { kind: 'contains', folder: 'card-1', dir: '.', sha: SHA },
    { kind: 'file', folder: 'card-1', path: 'repo/src/a.ts', max: 1024 },
    {
      kind: 'checkout-read',
      folder: 'card-1',
      dir: 'repo',
      startedAt: 1_796_000_000_000,
      commits: { since: 1_796_000_000_000, skip: [SHA] },
      prHeads: [{ repo: 'owner/repo', headSha: SHA }],
      pulls: [{ id: 'owner/repo#7', url: 'https://github.com/owner/repo/pull/7', repo: 'owner/repo', number: 7 }],
    },
  ];

  it.each(queries.map((q) => [q.kind, q] as const))('%s round-trips', (_kind, query) => {
    expect(decodeNodeReadQuery(encodeNodeReadQuery(query))).toEqual(query);
  });

  it('refuses an absolute path, a step up, an unknown kind or field — on either side', () => {
    const bad: unknown[] = [
      { kind: 'checkout-dirs', folder: '/Users/someone/soma-work/card-1' },
      { kind: 'checkout-dirs', folder: '../other' },
      { kind: 'checkout-dirs', folder: 'card-1/../card-2' },
      { kind: 'checkout-dirs', folder: '.' },
      { kind: 'file', folder: 'card-1', path: '../card-2/secret', max: 10 },
      { kind: 'file', folder: 'card-1', path: '/etc/passwd', max: 10 },
      { kind: 'file', folder: 'card-1', path: 'a', max: MAX_NODE_FILE_BYTES + 1 },
      { kind: 'contains', folder: 'card-1', dir: 'repo', sha: 'HEAD' },
      {
        kind: 'checkout-read',
        folder: 'card-1',
        dir: 'repo',
        commits: { since: 0, skip: Array(MAX_SKIP_COMMITS + 1).fill(SHA) },
      },
      { kind: 'run', folder: 'card-1', command: 'id' },
      { kind: 'checkouts', folder: 'card-1', extra: 1 },
    ];
    for (const query of bad) {
      expect(() => encodeNodeReadQuery(query as NodeReadQuery), JSON.stringify(query)).toThrow(NodeReadShapeError);
      expect(() => decodeNodeReadQuery(JSON.stringify(query)), JSON.stringify(query)).toThrow(NodeReadShapeError);
    }
    expect(() => decodeNodeReadQuery('x'.repeat(MAX_NODE_READ_QUERY_BYTES + 1))).toThrow(NodeReadShapeError);
  });
});

describe('RN-9 (#1540) — a query may name the card’s chosen checkout: the folder read is then it', () => {
  const checkout = { root: '/Users/o/src', path: '/Users/o/src/repo' };
  const queries: NodeReadQuery[] = [
    { kind: 'checkout-dirs', folder: 'card-1', checkout },
    { kind: 'checkouts', folder: 'card-1', checkout },
    { kind: 'contains', folder: 'card-1', dir: '.', sha: SHA, checkout },
    {
      kind: 'file',
      folder: 'card-1',
      path: 'src/a.ts',
      max: 1024,
      checkout: { root: '/Users/o/src', path: '/Users/o/src' },
    },
    { kind: 'checkout-read', folder: 'card-1', dir: '.', startedAt: 5, checkout },
  ];

  it.each(queries.map((q) => [q.kind, q] as const))('%s with a checkout round-trips', (_kind, query) => {
    expect(decodeNodeReadQuery(encodeNodeReadQuery(query))).toEqual(query);
  });

  it('refuses a checkout off its shape: not canonical, outside its root, the root `/`, a field more or missing', () => {
    const bad: unknown[] = [
      { root: '/Users/o/src', path: '/Users/o/other' },
      { root: '/Users/o/src', path: '/Users/o/src/../other' },
      { root: '/Users/o/src/', path: '/Users/o/src/repo' },
      { root: 'Users/o/src', path: 'Users/o/src/repo' },
      { root: '/', path: '/repo' },
      { root: '/Users/o/src', path: '/Users/o/src/repo', extra: 1 },
      { root: '/Users/o/src' },
      '/Users/o/src/repo',
      null,
    ];
    for (const value of bad) {
      const query = { kind: 'checkout-dirs', folder: 'card-1', checkout: value };
      expect(() => encodeNodeReadQuery(query as NodeReadQuery), JSON.stringify(value)).toThrow(NodeReadShapeError);
      expect(() => decodeNodeReadQuery(JSON.stringify(query)), JSON.stringify(value)).toThrow(NodeReadShapeError);
    }
  });
});

describe('the node’s answers, decoded strictly', () => {
  const checkout = {
    id: '0123456789',
    repo: 'owner/repo',
    dir: 'repo',
    branch: 'feat/x',
    head: SHA,
    uncommitted: {
      files: [{ path: 'a.txt', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b\n' }],
      additions: 1,
      deletions: 1,
    },
    committed: { files: [], additions: 0, deletions: 0, commits: [{ sha: SHA, subject: 'one', at: 1 }], base: SHA },
    sessionCommits: [{ sha: SHA, at: 1_796_000_000_000, additions: 2, deletions: 0 }],
  };

  it('checkout-read: the checkout as read, or null when the folder holds none', () => {
    expect(decodeCheckoutReadAnswer(json({ checkout }))).toEqual(checkout);
    expect(decodeCheckoutReadAnswer(json({ checkout: null }))).toBeNull();
    const pull = {
      id: 'owner/repo#7',
      url: 'https://github.com/owner/repo/pull/7',
      repo: 'owner/repo',
      number: 7,
      state: 'merged',
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      files: [{ path: 'b', status: 'added', additions: 1, deletions: 0 }],
      headSha: SHA,
      baseSha: SHA,
      headRef: 'feat/x',
      source: 'local',
      mergedAt: 5,
    };
    expect(decodeCheckoutReadAnswer(json({ checkout: { ...checkout, pulls: [pull] } }))?.pulls).toEqual([pull]);
  });

  it('checkout-read: anything off the shape refuses the whole answer', () => {
    const off = [
      { checkout: { ...checkout, extra: 1 } },
      { checkout: { ...checkout, uncommitted: { ...checkout.uncommitted, files: [{ path: 'a', status: 'eaten' }] } } },
      { checkout: { ...checkout, uncommitted: { ...checkout.uncommitted, additions: -1 } } },
      { checkout: { ...checkout, repo: 'x'.repeat(10_000) } },
      { checkout: { ...checkout, committed: { ...checkout.committed, commits: 'none' } } },
      { checkout: { ...checkout, sessionCommits: [{ sha: 'HEAD', at: 1, additions: 0, deletions: 0 }] } },
      {},
      [],
    ];
    for (const answer of off)
      expect(() => decodeCheckoutReadAnswer(json(answer)), JSON.stringify(answer)).toThrow(NodeReadShapeError);
    expect(() => decodeCheckoutReadAnswer(Buffer.from('not json'))).toThrow(NodeReadShapeError);
  });

  it('checkout-dirs, checkouts, contains', () => {
    expect(decodeCheckoutDirsAnswer(json({ dirs: ['.', 'repo', 'repo/.claude/worktrees/x'], complete: true }))).toEqual(
      {
        dirs: ['.', 'repo', 'repo/.claude/worktrees/x'],
        complete: true,
      },
    );
    expect(() => decodeCheckoutDirsAnswer(json({ dirs: ['../other'], complete: true }))).toThrow(NodeReadShapeError);
    expect(() => decodeCheckoutDirsAnswer(json({ dirs: ['/abs'], complete: true }))).toThrow(NodeReadShapeError);
    const found = { dir: 'repo', owner: 'owner', name: 'repo', branch: 'feat/x', sha: SHA };
    // Review R2 of #1611 (G1): the answer says whether the node's scan read every folder (`complete`).
    expect(decodeCheckoutsAnswer(json({ checkouts: [found], complete: true }))).toEqual({
      checkouts: [found],
      complete: true,
    });
    expect(decodeCheckoutsAnswer(json({ checkouts: [], complete: false }))).toEqual({ checkouts: [], complete: false });
    expect(() => decodeCheckoutsAnswer(json({ checkouts: [found] }))).toThrow(NodeReadShapeError);
    expect(() => decodeCheckoutsAnswer(json({ checkouts: [{ ...found, dir: '../x' }], complete: true }))).toThrow(
      NodeReadShapeError,
    );
    expect(decodeContainsAnswer(json({ contains: true }))).toBe(true);
    expect(decodeContainsAnswer(json({ contains: false }))).toBe(false);
    expect(() => decodeContainsAnswer(json({ contains: 'yes' }))).toThrow(NodeReadShapeError);
  });
});
