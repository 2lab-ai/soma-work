/**
 * RN-9 (#1540, D6 · A51) — the main side's judgment, at choose time, of an allowed root (`node root add`) and of a
 * card's checkout (`node folder`), on facts the node answers now (`path-facts` on the control connection) — never this
 * host's disk. The node here is an in-memory file system under `/node` (`memoryNode`), a path this host does not have:
 * whatever is decided can only come from it.
 *
 * - a root: a folder whose real path is the path given (no link in it), not `/`, not the home or above it, not the agent
 *   home (above, at or inside it), not overlapping the work root; the stored value is that real path;
 * - a checkout: inside one of the node's allowed roots, a folder whose real path is itself (no link on its way from the
 *   root), the top of a git checkout whose git folder is inside it; the root itself still its own real path;
 * - an offline node, or one whose agent is older than 0.4.0, is not asked at all (update the agent); a node that does not
 *   answer, or answers incompletely, is a refusal.
 */

import type { CheckoutGitSetup } from '@soma/remote-node/checkout-git';
import type { GitFact } from '@soma/remote-node/path-facts';
import { describe, expect, it, vi } from 'vitest';
import { type MemoryEntry, memoryNode, plainGitSetup } from '../__fixtures__/memory-node';
import { judgeAllowedRoot, judgeCheckout, type NodeFactsSource } from '../node-checkouts';

const HOME = '/node/home';
const WORK = `${HOME}/soma-work`;
const SRC = `${HOME}/src`;
const REPO = `${SRC}/repo`;

const BASE: Record<string, MemoryEntry> = {
  '/node': { kind: 'directory' },
  [HOME]: { kind: 'directory' },
  [`${HOME}/.soma-agent`]: { kind: 'directory' },
  [`${HOME}/.soma-agent/plugins`]: { kind: 'directory' },
  [WORK]: { kind: 'directory' },
  [`${WORK}/card`]: { kind: 'directory' },
  [SRC]: { kind: 'directory' },
  [REPO]: { kind: 'directory' },
  [`${REPO}/sub`]: { kind: 'directory' },
  [`${SRC}/plain`]: { kind: 'directory' },
  [`${SRC}/tree`]: { kind: 'directory' },
  [`${SRC}/file`]: { kind: 'file' },
  [`${SRC}/via`]: { kind: 'symlink', target: REPO },
  [`${HOME}/elsewhere`]: { kind: 'directory' },
  [`${HOME}/elsewhere/r`]: { kind: 'directory' },
  [`${SRC}/out`]: { kind: 'symlink', target: `${HOME}/elsewhere/r` },
  [`${HOME}/alias`]: { kind: 'symlink', target: SRC },
  [`${HOME}/.ssh`]: { kind: 'directory' },
  [`${HOME}/.config`]: { kind: 'directory' },
  [`${HOME}/.config/gh`]: { kind: 'directory' },
  [`${HOME}/Library`]: { kind: 'directory' },
  [`${HOME}/Library/LaunchAgents`]: { kind: 'directory' },
  [`${HOME}/Library/LaunchAgents/x`]: { kind: 'directory' },
};

const GIT: Record<string, GitFact> = {
  [REPO]: { repository: 'yes', top: REPO, common: `${REPO}/.git` },
  [`${REPO}/sub`]: { repository: 'yes', top: REPO, common: `${REPO}/.git` },
  [`${SRC}/tree`]: { repository: 'yes', top: `${SRC}/tree`, common: `${REPO}/.git` },
  [`${HOME}/elsewhere/r`]: { repository: 'yes', top: `${HOME}/elsewhere/r`, common: `${HOME}/elsewhere/r/.git` },
};

function source(
  entries: Record<string, MemoryEntry> = BASE,
  state: {
    online?: boolean;
    works?: boolean;
    programs?: readonly string[];
    gitSetup?: Readonly<Record<string, CheckoutGitSetup>>;
    programLinks?: readonly string[];
    protectedLinks?: readonly string[];
    protectedUnseen?: readonly string[];
    protectedLeft?: readonly string[];
  } = {},
): NodeFactsSource & { readonly asked: () => number } {
  const node = memoryNode(entries, {
    home: HOME,
    git: GIT,
    ...(state.programs ? { programs: state.programs } : {}),
    ...(state.gitSetup ? { gitSetup: state.gitSetup } : {}),
    ...(state.programLinks ? { programLinks: state.programLinks } : {}),
    ...(state.protectedLinks ? { protectedLinks: state.protectedLinks } : {}),
    ...(state.protectedUnseen ? { protectedUnseen: state.protectedUnseen } : {}),
    ...(state.protectedLeft ? { protectedLeft: state.protectedLeft } : {}),
  });
  const pathFacts = vi.fn((_id: string, params: Record<string, string>) => node.answer(params));
  return {
    isOnline: () => state.online ?? true,
    worksInCheckouts: () => state.works ?? true,
    pathFacts,
    asked: () => pathFacts.mock.calls.length,
  };
}

const NODE = { id: 'node_0123456789abcdef', workRoot: WORK, os: 'darwin' };
const WITH_ROOT = { ...NODE, allowedRoots: [SRC] };

describe('RN-9 — allowing a root, on the node’s facts', () => {
  it('a folder whose real path is the path given: allowed, as its real path (a trailing slash dropped)', async () => {
    expect(await judgeAllowedRoot(source(), NODE, SRC)).toEqual({ ok: true, root: SRC });
    expect(await judgeAllowedRoot(source(), NODE, `${SRC}/`)).toEqual({ ok: true, root: SRC });
  });

  it('a link — or a path a link leads through — is refused, naming the real path', async () => {
    const linked = await judgeAllowedRoot(source(), NODE, `${HOME}/alias`);
    expect(linked).toMatchObject({ ok: false, reason: expect.stringContaining(SRC) });
    const through = await judgeAllowedRoot(source(), NODE, `${HOME}/alias/repo`);
    expect(through).toMatchObject({ ok: false, reason: expect.stringContaining(REPO) });
  });

  it.each([
    ['a missing folder', `${HOME}/nope`],
    ['a file', `${SRC}/file`],
    ['the home', HOME],
    ['above the home', '/node'],
    ['the agent home', `${HOME}/.soma-agent`],
    ['inside the agent home', `${HOME}/.soma-agent/plugins`],
    ['the work root', WORK],
    ['inside the work root', `${WORK}/card`],
  ])('%s is refused', async (_what, root) => {
    expect(await judgeAllowedRoot(source(), NODE, root)).toMatchObject({ ok: false, reason: expect.any(String) });
  });

  it.each([
    ['the login keys folder', `${HOME}/.ssh`],
    ['a folder holding the gh login', `${HOME}/.config`],
    ['a folder holding LaunchAgents', `${HOME}/Library`],
    ['a folder inside LaunchAgents', `${HOME}/Library/LaunchAgents/x`],
  ])('review K7: %s of the node’s home is refused (a place it runs or trusts outside the sandbox)', async (_what, root) => {
    expect(await judgeAllowedRoot(source(), NODE, root)).toMatchObject({ ok: false, reason: /시작|자격|보호/ });
  });

  it('a root that holds the work root is refused', async () => {
    const entries = { ...BASE, [`${SRC}/work`]: { kind: 'directory' as const } };
    expect(await judgeAllowedRoot(source(entries), { ...NODE, workRoot: `${SRC}/work` }, SRC)).toMatchObject({
      ok: false,
    });
  });

  it.each([
    ['relative', 'src'],
    ['the file system root', '/'],
    ['a home shorthand', '~/src'],
    ['a `..` step', `${SRC}/../src`],
    ['an empty step', `${HOME}//src`],
  ])('%s is refused before the node is asked', async (_what, root) => {
    const s = source();
    expect(await judgeAllowedRoot(s, NODE, root)).toMatchObject({ ok: false });
    expect(s.asked()).toBe(0);
  });

  it('an offline node, or an agent older than 0.4.0, is not asked: update the agent', async () => {
    const offline = source(BASE, { online: false });
    expect(await judgeAllowedRoot(offline, NODE, SRC)).toMatchObject({ ok: false, reason: /오프라인/ });
    const old = source(BASE, { works: false });
    expect(await judgeAllowedRoot(old, NODE, SRC)).toMatchObject({ ok: false, reason: /설치 줄|업데이트/ });
    expect(offline.asked() + old.asked()).toBe(0);
  });

  it('a node that does not answer, or answers incompletely, is a refusal', async () => {
    const silent: NodeFactsSource = {
      isOnline: () => true,
      worksInCheckouts: () => true,
      pathFacts: () => Promise.reject(new Error('timed out')),
    };
    expect(await judgeAllowedRoot(silent, NODE, SRC)).toMatchObject({ ok: false, reason: /답하지/ });
    const partial: NodeFactsSource = { ...silent, pathFacts: async () => ({ home: HOME }) };
    expect(await judgeAllowedRoot(partial, NODE, SRC)).toMatchObject({ ok: false });
  });
});

describe('RN-9 — choosing a card’s checkout, on the node’s facts', () => {
  it('the top of a git checkout inside an allowed root, its git folder its own: chosen, with its root', async () => {
    expect(await judgeCheckout(source(), WITH_ROOT, REPO)).toEqual({ ok: true, checkout: { root: SRC, path: REPO } });
  });

  it.each([
    ['a folder inside it', `${REPO}/node_modules/.bin`],
    ['a folder holding it', SRC],
  ])('review K4: the node runs programs from %s — refused, naming the folder', async (_what, folder) => {
    const verdict = await judgeCheckout(source(BASE, { programs: ['/usr/bin', folder] }), WITH_ROOT, REPO);
    expect(verdict).toMatchObject({ ok: false, reason: expect.stringContaining(folder) });
  });

  it.each<[string, Partial<Extract<CheckoutGitSetup, { state: 'read' }>>, RegExp]>([
    [
      'a commondir to a git folder inside .git (its own config and hooks)',
      { common: `${REPO}/.git/alt`, pointers: ['commondir'] },
      /common folder/,
    ],
    ['a gitdir pointer in .git', { pointers: ['gitdir'] }, /gitdir/],
    ['a .git file', { dotGit: 'file', gitDir: `${HOME}/elsewhere/r/.git` }, /\.git is a file/],
    ['core.hooksPath to a tracked folder', { hooks: `${REPO}/.githooks` }, /hooks/],
    ['core.hooksPath into another checkout of an allowed root', { hooks: `${SRC}/plain/hooks` }, /hooks/],
    ['core.hooksPath into the work root', { hooks: `${WORK}/card/hooks` }, /hooks/],
    ['core.fsmonitor naming a program', { fsmonitor: './watch.sh' }, /fsmonitor/],
    [
      'a configuration file included from the checkout',
      { configFiles: [`${REPO}/.git/config`, `${REPO}/shared.gitconfig`] },
      /configuration/,
    ],
  ])("review K8': %s — refused at choose time, naming why", async (_what, change, why) => {
    const gitSetup = { [REPO]: { ...plainGitSetup(REPO), ...change } as CheckoutGitSetup };
    const verdict = await judgeCheckout(source(BASE, { gitSetup }), WITH_ROOT, REPO);
    expect(verdict).toMatchObject({ ok: false, reason: expect.stringMatching(why) });
  });

  it("review K8': a git setup the node cannot read is a refusal", async () => {
    const gitSetup = { [REPO]: { state: 'unknown', reason: 'timed out' } as const };
    const verdict = await judgeCheckout(source(BASE, { gitSetup }), WITH_ROOT, REPO);
    expect(verdict).toMatchObject({ ok: false, reason: expect.stringMatching(/timed out/) });
  });

  it("review K8': hooks and configuration outside every place a turn writes, and a boolean fsmonitor, are taken", async () => {
    const gitSetup = {
      [REPO]: {
        ...plainGitSetup(REPO),
        hooks: `${HOME}/.git-hooks`,
        fsmonitor: 'true',
        configFiles: [`${REPO}/.git/config`, `${HOME}/.gitconfig`],
      } as CheckoutGitSetup,
    };
    expect(await judgeCheckout(source(BASE, { gitSetup }), WITH_ROOT, REPO)).toMatchObject({ ok: true });
  });

  it("review K4': a PATH program that is a link into the checkout — refused at choose time, naming its folder", async () => {
    const links = [`${REPO}/tools/bin`, '/opt/tools/Cellar/x/bin'];
    const verdict = await judgeCheckout(source(BASE, { programLinks: links }), WITH_ROOT, REPO);
    expect(verdict).toMatchObject({ ok: false, reason: expect.stringContaining(`${REPO}/tools/bin`) });
  });

  it("review K7': an rc file linked into a dotfiles checkout — that checkout is refused, naming where it leads", async () => {
    const zshrc = `${REPO}/zsh/zshrc`;
    const verdict = await judgeCheckout(source(BASE, { protectedLinks: [zshrc] }), WITH_ROOT, REPO);
    expect(verdict).toMatchObject({ ok: false, reason: expect.stringContaining(zshrc) });
  });

  it("review K7': a root inside where a login folder leads is refused; a root merely holding a target is allowed", async () => {
    const keys = `${SRC}/plain`;
    expect(await judgeAllowedRoot(source(BASE, { protectedLinks: [SRC] }), NODE, keys)).toMatchObject({
      ok: false,
      reason: expect.stringContaining(SRC),
    });
    expect(await judgeAllowedRoot(source(BASE, { protectedLinks: [`${REPO}/zsh/zshrc`] }), NODE, SRC)).toEqual({
      ok: true,
      root: SRC,
    });
  });

  // Review R6 N2 — a folder a `..` on a protected place's way leaves refuses only a root or checkout it is strictly inside
  // (a turn there swaps it for a link); one at or beneath it cannot replace it and is taken.
  it('review R6 N2: a folder a `..` leaves refuses the root and checkout it lies strictly inside, naming it', async () => {
    const sub = `${REPO}/sub`;
    const s = source(BASE, { protectedLeft: [sub] });
    expect(await judgeCheckout(s, WITH_ROOT, REPO)).toMatchObject({ ok: false, reason: expect.stringContaining(sub) });
    expect(await judgeAllowedRoot(s, NODE, SRC)).toMatchObject({ ok: false, reason: expect.stringContaining(sub) });
  });

  // Review R7 P1 — the root is judged on the folders a `..` leaves across all of it, not only near the checkout chosen.
  it('review R7 P1: a folder a `..` leaves in a sibling of the checkout refuses the root at choose time, naming it', async () => {
    const other = `${SRC}/other`;
    const verdict = await judgeCheckout(source(BASE, { protectedLeft: [other] }), WITH_ROOT, REPO);
    expect(verdict).toMatchObject({ ok: false, reason: expect.stringContaining(other) });
  });

  it('review R6 N2: `.zshrc -> ~/src/../dotfiles/zshrc` — the root ~/src and a checkout under it are taken', async () => {
    const s = source(BASE, { protectedLeft: [SRC], protectedLinks: [`${HOME}/dotfiles/zshrc`] });
    expect(await judgeAllowedRoot(s, NODE, SRC)).toEqual({ ok: true, root: SRC });
    expect(await judgeCheckout(s, WITH_ROOT, REPO)).toMatchObject({ ok: true });
  });

  it("review K4': PATH links that lead elsewhere do not touch the choice", async () => {
    const verdict = await judgeCheckout(source(BASE, { programLinks: ['/opt/tools/Cellar/x/bin'] }), WITH_ROOT, REPO);
    expect(verdict).toMatchObject({ ok: true });
  });

  // Review R3 R5 — a protected place the node could not walk in full may hold a link to anywhere: nothing is chosen.
  it('review R3 R5: a protected place the node could not walk refuses the checkout and the root, naming it', async () => {
    const fish = `${HOME}/.config/fish`;
    const s = source(BASE, { protectedUnseen: [fish] });
    expect(await judgeCheckout(s, WITH_ROOT, REPO)).toMatchObject({ ok: false, reason: expect.stringContaining(fish) });
    expect(await judgeAllowedRoot(s, NODE, SRC)).toMatchObject({ ok: false, reason: expect.stringContaining(fish) });
  });

  it('review K4: program folders elsewhere do not touch the choice', async () => {
    const verdict = await judgeCheckout(
      source(BASE, { programs: ['/usr/bin', `${HOME}/.local/bin`] }),
      WITH_ROOT,
      REPO,
    );
    expect(verdict).toMatchObject({ ok: true });
  });

  it('a path outside every allowed root is refused before the node is asked', async () => {
    const s = source();
    expect(await judgeCheckout(s, WITH_ROOT, `${HOME}/elsewhere/r`)).toMatchObject({ ok: false, reason: /허용 루트/ });
    expect(await judgeCheckout(s, NODE, REPO)).toMatchObject({ ok: false, reason: /허용 루트/ });
    expect(s.asked()).toBe(0);
  });

  // Review R3 R6 — replacing `.git` is measured as refused by the macOS sandbox only: a node that is not a Mac (or names
  // no platform) gets no checkout until a Linux measurement exists. Nothing is asked of it.
  it('review R3 R6: a node that is not a Mac is refused before it is asked — checkouts work on macOS nodes for now', async () => {
    const s = source();
    for (const os of ['linux', 'win32', undefined]) {
      const node = { ...WITH_ROOT, os };
      expect(await judgeCheckout(s, node, REPO)).toMatchObject({ ok: false, reason: expect.stringMatching(/macOS/) });
    }
    expect(s.asked()).toBe(0);
    expect(await judgeCheckout(s, WITH_ROOT, REPO)).toMatchObject({ ok: true });
  });

  it('a link out of the root is refused (A51)', async () => {
    expect(await judgeCheckout(source(), WITH_ROOT, `${SRC}/out`)).toMatchObject({ ok: false, reason: /링크/ });
  });

  it('a link inside the root (to a checkout there) is refused too: the real path is named', async () => {
    expect(await judgeCheckout(source(), WITH_ROOT, `${SRC}/via`)).toMatchObject({
      ok: false,
      reason: expect.stringContaining(REPO),
    });
  });

  it('no git checkout, a folder below a checkout’s top, a linked worktree: refused', async () => {
    expect(await judgeCheckout(source(), WITH_ROOT, `${SRC}/plain`)).toMatchObject({ ok: false, reason: /git/ });
    expect(await judgeCheckout(source(), WITH_ROOT, `${REPO}/sub`)).toMatchObject({
      ok: false,
      reason: expect.stringContaining(REPO),
    });
    expect(await judgeCheckout(source(), WITH_ROOT, `${SRC}/tree`)).toMatchObject({ ok: false, reason: /worktree/ });
  });

  it('an allowed root that became a link since it was allowed refuses every checkout in it', async () => {
    const entries = { ...BASE, [SRC]: { kind: 'symlink' as const, target: `${HOME}/elsewhere` } };
    expect(await judgeCheckout(source(entries), WITH_ROOT, `${SRC}/r`)).toMatchObject({ ok: false });
  });

  it('a stored root that now overlaps the work root refuses (the work root moved under it)', async () => {
    const entries = { ...BASE, [`${SRC}/w`]: { kind: 'directory' as const } };
    expect(await judgeCheckout(source(entries), { ...WITH_ROOT, workRoot: `${SRC}/w` }, REPO)).toMatchObject({
      ok: false,
      reason: /작업 루트/,
    });
  });

  it('an offline node, or an agent older than 0.4.0, is not asked', async () => {
    const offline = source(BASE, { online: false });
    expect(await judgeCheckout(offline, WITH_ROOT, REPO)).toMatchObject({ ok: false, reason: /오프라인/ });
    const old = source(BASE, { works: false });
    expect(await judgeCheckout(old, WITH_ROOT, REPO)).toMatchObject({ ok: false, reason: /설치 줄|업데이트/ });
    expect(offline.asked() + old.asked()).toBe(0);
  });
});
