/**
 * RN-7 (#1538) — the node reads a card's checkouts with git outside every turn's sandbox, and a turn can write that
 * checkout's config, hooks and attributes (#1648 keeps a clone's git folder in the card folder). Nothing a turn wrote
 * may run during the 변경점 read: no hook, fsmonitor, pager, external diff, textconv, diff · filter · merge driver,
 * credential helper, `!` alias or included config — even when it is written after the read judged the checkout safe
 * (the check/use race the git runner is built against). And no attribute is read from the work tree or the index
 * (`--attr-source=<empty tree>`, git 2.41+): a turn's `.gitattributes` does not change what the read reports.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { NodeReadQuery } from '@soma/remote-node/node-reads';
import {
  decodeCheckoutDirsAnswer,
  decodeCheckoutReadAnswer,
  decodeCheckoutsAnswer,
  decodeContainsAnswer,
} from '@soma/remote-node/node-reads';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { answerNodeRead, type NodeGit, nodeGit } from '../node-reads';
import { gitAnswersAttrSource, SYSTEM_PATH, systemGit } from '../system-git';
import { GIT_WRAPPER } from '../turn-proxy';

/** Tests that run many git calls: a loaded host takes far longer than the 5 s default. */
const GIT_HEAVY_MS = 60_000;

let root: string;
let workRoot: string;
let card: string;
let repo: string;
let marks: string;

const BASE_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    env: { ...BASE_ENV, ...env },
    stdio: 'pipe',
  })
    .toString()
    .trim();
}

/** A turn's program: it leaves a marker named by its first argument, then passes stdin through (as a filter must). */
function turnProgram(): string {
  const program = path.join(card, 'evil.sh');
  fs.writeFileSync(program, `#!/bin/sh\ntouch "${marks}/$1"\ncat\n`, { mode: 0o755 });
  return program;
}

const HOOKS = [
  'post-index-change',
  'reference-transaction',
  'post-checkout',
  'post-merge',
  'pre-commit',
  'pre-auto-gc',
  'post-rewrite',
  'fsmonitor-watchman',
  'push-to-checkout',
  'sendemail-validate',
];

/**
 * Everything a turn can write into the checkout that would make a reading git run its program. `gitDir` is the
 * checkout's git folder (a wrapped clone's is `<clone>/.git-dir-<random>`, #1648), `top` its work tree.
 */
function plantTurnConfig(program: string, gitDir = path.join(repo, '.git'), top = repo): void {
  const run = (name: string) => `${program} ${name}`;
  const set = (key: string, value: string) => git(top, ['config', '--file', path.join(gitDir, 'config'), key, value]);
  set('filter.evil.clean', run('filter-clean'));
  set('filter.evil.smudge', run('filter-smudge'));
  set('filter.evil.process', run('filter-process'));
  set('filter.evil.required', 'true');
  set('diff.evil.command', run('diff-command'));
  set('diff.evil.textconv', run('diff-textconv'));
  set('merge.evil.driver', run('merge-driver'));
  set('diff.external', run('diff-external'));
  set('core.fsmonitor', run('fsmonitor'));
  set('core.pager', run('core-pager'));
  for (const cmd of ['diff', 'log', 'show', 'ls-files', 'for-each-ref', 'worktree'])
    set(`pager.${cmd}`, run(`pager-${cmd}`));
  set('core.hooksPath', path.join(card, 'hooks'));
  set('credential.helper', `!${run('credential')}`);
  set('core.askPass', run('askpass'));
  set('core.sshCommand', run('ssh'));
  set('core.editor', run('editor'));
  set('gpg.program', run('gpg'));
  set('log.showSignature', 'true');
  for (const cmd of ['st', 'changes', 'diff', 'log', 'show']) set(`alias.${cmd}`, `!${run(`alias-${cmd}`)}`);
  // An included file: the same keys again, under another driver name.
  const included = path.join(card, 'turn.gitconfig');
  fs.writeFileSync(
    included,
    `[filter "evil2"]\n\tclean = ${run('include-filter-clean')}\n\tsmudge = ${run('include-filter-smudge')}\n` +
      `[diff "evil2"]\n\ttextconv = ${run('include-diff-textconv')}\n\tcommand = ${run('include-diff-command')}\n` +
      `[core]\n\tfsmonitor = ${run('include-fsmonitor')}\n\tpager = ${run('include-pager')}\n`,
  );
  set('include.path', included);
  // Hooks where git looks for them by default, and where the turn's `core.hooksPath` points.
  for (const dir of [path.join(gitDir, 'hooks'), path.join(card, 'hooks')]) {
    fs.mkdirSync(dir, { recursive: true });
    for (const hook of HOOKS)
      fs.writeFileSync(path.join(dir, hook), `#!/bin/sh\ntouch "${marks}/hook-${hook}"\n`, { mode: 0o755 });
  }
  // The attributes that name the drivers: the work tree's, the git dir's own, and one the turn committed.
  const attributes = '* filter=evil diff=evil merge=evil\n*.txt filter=evil2 diff=evil2\n';
  fs.writeFileSync(path.join(top, '.gitattributes'), attributes);
  fs.mkdirSync(path.join(gitDir, 'info'), { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'info', 'attributes'), attributes);
}

/**
 * The node's own git, with the turn's config written right after the read judged the checkout (its `config --list`
 * answered): what the safety check saw is no longer what git reads. `after` lists every git call made after that.
 */
function racingGit(plant: () => void): { git: NodeGit; after: string[][] } {
  const real = nodeGit();
  if (!real) throw new Error('this host has no git a node would read checkouts with');
  let planted = false;
  const after: string[][] = [];
  const watch = <T>(args: string[], call: () => Promise<T>): Promise<T> => {
    if (planted) after.push(args);
    return call().then((value) => {
      if (!planted && args.includes('config') && args.includes('--list')) {
        planted = true;
        plant();
      }
      return value;
    });
  };
  const git: NodeGit = {
    run: (dir, args) => watch(args, () => real.run(dir, args)),
    runBytes: (dir, args) => watch(args, () => real.runBytes(dir, args)),
  };
  const detailed = real.runDetailed;
  return {
    git: detailed ? { ...git, runDetailed: (dir, args) => watch(args, () => detailed(dir, args)) } : git,
    after,
  };
}

/** The subcommand of a git call (after the pinned `--git-dir` · `--work-tree` · `--attr-source`). */
const subcommandOf = (args: string[]) => args.find((a) => !a.startsWith('-'));

const marksLeft = () => fs.readdirSync(marks).sort();

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'node-reads-turn-git-')));
  workRoot = path.join(root, 'soma-work');
  card = path.join(workRoot, 'card-1');
  repo = path.join(card, 'repo');
  marks = path.join(root, 'marks');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(marks);
  git(repo, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'bee\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  git(repo, ['remote', 'add', 'origin', 'https://github.com/owner/repo.git']);
  git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  git(repo, ['checkout', '-q', '-b', 'feat/x']);
  // A committed change (the committed layer), a staged one, a dirty one and an untracked file (the uncommitted layer).
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\nTWO\n');
  git(repo, ['commit', '-q', '-am', 'work']);
  fs.writeFileSync(path.join(repo, 'b.txt'), 'BEE\n');
  git(repo, ['add', 'b.txt']);
  fs.writeFileSync(path.join(repo, 'b.txt'), 'BEE\nmore\n');
  fs.writeFileSync(path.join(repo, 'new.txt'), 'fresh\n');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('nothing a turn wrote into the checkout runs while the node reads its 변경점', () => {
  it(
    'config, hooks, an included file and attributes written after the safety check: every read, no marker',
    async () => {
      const program = turnProgram();
      const head = git(repo, ['rev-parse', 'HEAD']);
      const queries: NodeReadQuery[] = [
        { kind: 'checkout-dirs', folder: 'card-1' },
        { kind: 'checkouts', folder: 'card-1' },
        { kind: 'contains', folder: 'card-1', dir: 'repo', sha: head },
        {
          kind: 'checkout-read',
          folder: 'card-1',
          dir: 'repo',
          startedAt: Date.now() - 3_600_000,
          commits: { since: Date.now() - 3_600_000, skip: [] },
        },
      ];
      const config = fs.readFileSync(path.join(repo, '.git', 'config'));
      for (const query of queries) {
        // Each read starts from the checkout as it was judged safe; the turn writes its config during the read.
        fs.writeFileSync(path.join(repo, '.git', 'config'), config);
        const { git: racing, after } = racingGit(() => plantTurnConfig(program));
        const answer = await answerNodeRead(query, { workRoot, git: racing });
        expect(answer.length, query.kind).toBeGreaterThan(0);
        expect(after.length, `${query.kind}: git ran after the turn wrote its config`).toBeGreaterThan(0);
      }
      // The program works — run by hand it leaves its marker — so an absent marker means git never ran it.
      execFileSync(program, ['self-check'], { input: '' });
      expect(marksLeft()).toEqual(['self-check']);
    },
    GIT_HEAVY_MS,
  );

  it(
    'the 변경점 read runs its diffs, listings and blob reads with the turn config in place — and still runs none of it',
    async () => {
      const program = turnProgram();
      const { git: racing, after } = racingGit(() => plantTurnConfig(program));
      const read = decodeCheckoutReadAnswer(
        await answerNodeRead(
          { kind: 'checkout-read', folder: 'card-1', dir: 'repo', startedAt: Date.now() - 3_600_000 },
          { workRoot, git: racing },
        ),
      );
      const ran = new Set(after.map(subcommandOf));
      for (const sub of ['diff', 'ls-files', 'cat-file', 'log', 'rev-list']) expect(ran, sub).toContain(sub);
      // The turn changed the git dir while it was read: the read is thrown away (the witness) — after git ran.
      expect(read?.uncommitted.skipped).toBe('repo-changed-during-read');
      expect(marksLeft()).toEqual([]);
    },
    GIT_HEAVY_MS,
  );
});

describe('no attribute from the work tree or the index (`--attr-source=<empty tree>`)', () => {
  it(
    'a turn’s `.gitattributes` marking every file binary changes nothing the committed layer reports',
    async () => {
      fs.writeFileSync(path.join(repo, '.gitattributes'), '* -diff binary\n');
      git(repo, ['add', '.gitattributes']);
      const read = decodeCheckoutReadAnswer(
        await answerNodeRead({ kind: 'checkout-read', folder: 'card-1', dir: 'repo' }, { workRoot }),
      );
      const a = read?.committed.files.find((f) => f.path === 'a.txt');
      expect(a).toMatchObject({ additions: 1, deletions: 1 });
      expect(a?.binary).toBeFalsy();
      expect(a?.patch).toContain('-two\n+TWO');
    },
    GIT_HEAVY_MS,
  );

  it(
    'a sha256 checkout is read too (its own empty tree)',
    async () => {
      const r256 = path.join(card, 'r256');
      fs.mkdirSync(r256);
      git(r256, ['init', '-q', '-b', 'main', '--object-format=sha256']);
      fs.writeFileSync(path.join(r256, 'c.txt'), 'x\n');
      git(r256, ['add', '-A']);
      git(r256, ['commit', '-q', '-m', 'init']);
      git(r256, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
      fs.writeFileSync(path.join(r256, 'c.txt'), 'y\n');
      git(r256, ['commit', '-q', '-am', 'work']);
      fs.writeFileSync(path.join(r256, '.gitattributes'), '* -diff\n');
      const read = decodeCheckoutReadAnswer(
        await answerNodeRead({ kind: 'checkout-read', folder: 'card-1', dir: 'r256' }, { workRoot }),
      );
      expect(read?.committed.skipped).toBeUndefined();
      expect(read?.committed.files).toEqual([expect.objectContaining({ path: 'c.txt', additions: 1, deletions: 1 })]);
    },
    GIT_HEAVY_MS,
  );
});

describe('the node reads checkouts only with a git that takes `--attr-source` (2.41+)', () => {
  it('this host’s system git does (measured), and the node’s git is one', () => {
    const program = systemGit();
    expect(program).toBeDefined();
    expect(gitAnswersAttrSource(program as string)).toBe(true);
    expect(nodeGit()).not.toBeNull();
  });

  it('a git without it is never chosen: the next candidate, or none (every git read refused)', () => {
    const fake = path.join(fs.realpathSync(os.tmpdir()), `old-git-${process.pid}`);
    fs.mkdirSync(fake, { recursive: true });
    // An "old git": exits 129 on an unknown global option, as git 2.40 and earlier do on `--attr-source`.
    const old = path.join(fake, 'git');
    fs.writeFileSync(old, '#!/bin/sh\necho "unknown option: $1" >&2\nexit 129\n', { mode: 0o755 });
    try {
      expect(gitAnswersAttrSource(old)).toBe(false);
      expect(systemGit([[old, fake]])).toBeUndefined();
      const best = systemGit();
      if (best)
        expect(
          systemGit([
            [old, fake],
            [best, path.dirname(best)],
          ]),
        ).toBe(best);
    } finally {
      fs.rmSync(fake, { recursive: true, force: true });
    }
    expect(SYSTEM_PATH).toBe('/usr/bin:/bin:/usr/sbin:/sbin');
  });
});

describe('every read kind answers', () => {
  it(
    'checkout-dirs · checkouts · contains decode (sanity for the race wrapper)',
    async () => {
      const head = git(repo, ['rev-parse', 'HEAD']);
      expect(
        decodeCheckoutDirsAnswer(await answerNodeRead({ kind: 'checkout-dirs', folder: 'card-1' }, { workRoot })).dirs,
      ).toEqual(['repo']);
      expect(
        decodeCheckoutsAnswer(await answerNodeRead({ kind: 'checkouts', folder: 'card-1' }, { workRoot })).checkouts,
      ).toHaveLength(1);
      expect(
        decodeContainsAnswer(
          await answerNodeRead({ kind: 'contains', folder: 'card-1', dir: 'repo', sha: head }, { workRoot }),
        ),
      ).toBe(true);
    },
    GIT_HEAVY_MS,
  );
});

describe('#1648 — a clone the turn’s git wrapper made (`.git` names `<clone>/.git-dir-<random>`, whose `.git` names itself)', () => {
  let turnBin: string;
  let origin: string;

  /** git as a node turn runs it: the agent's wrapper (`GIT_WRAPPER`, #1647) first on PATH, no template. */
  function turnGit(cwd: string, args: string[]): string {
    return execFileSync(path.join(turnBin, 'git'), ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd,
      env: {
        ...BASE_ENV,
        PWD: cwd,
        PATH: `${turnBin}${path.delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'init.templateDir',
        GIT_CONFIG_VALUE_0: '',
      },
      stdio: 'pipe',
    })
      .toString()
      .trim();
  }

  /**
   * A turn's clone of `origin` in card folder `cardName` (`dest` `.`: the card folder is the clone), then its work on a
   * branch: a commit, a staged, a dirty and an untracked file. `store` is the clone's git folder.
   */
  function wrappedClone(
    cardName: string,
    dest: string,
    from: readonly string[] = [origin],
  ): { top: string; store: string } {
    const folder = path.join(workRoot, cardName);
    fs.mkdirSync(folder, { recursive: true });
    turnGit(folder, ['clone', '-q', ...from, dest]);
    const top = dest === '.' ? folder : path.join(folder, dest);
    const store = path.resolve(
      top,
      fs
        .readFileSync(path.join(top, '.git'), 'utf8')
        .replace(/^gitdir: /, '')
        .trim(),
    );
    expect(path.dirname(store)).toBe(top);
    expect(path.basename(store)).toMatch(/^\.git-dir-[0-9a-f]+$/);
    expect(fs.readFileSync(path.join(store, '.git'), 'utf8')).toBe('gitdir: .\n');
    turnGit(top, ['remote', 'set-url', 'origin', 'https://github.com/owner/repo.git']);
    turnGit(top, ['checkout', '-q', '-b', 'feat/x']);
    fs.writeFileSync(path.join(top, 'a.txt'), 'one\nTWO\n');
    turnGit(top, ['commit', '-q', '-am', 'work']);
    fs.writeFileSync(path.join(top, 'b.txt'), 'BEE\n');
    turnGit(top, ['add', 'b.txt']);
    fs.writeFileSync(path.join(top, 'b.txt'), 'BEE\nmore\n');
    fs.writeFileSync(path.join(top, 'new.txt'), 'fresh\n');
    return { top, store };
  }

  /** Both layers read, and nothing of the git folder in either. */
  function expectBothLayers(read: ReturnType<typeof decodeCheckoutReadAnswer>): void {
    expect(read?.committed.skipped).toBeUndefined();
    expect(read?.uncommitted.skipped).toBeUndefined();
    expect(read?.committed.files).toEqual([expect.objectContaining({ path: 'a.txt', additions: 1, deletions: 1 })]);
    expect(read?.uncommitted.files.map((f) => f.path).sort()).toEqual(['b.txt', 'new.txt']);
  }

  beforeEach(() => {
    turnBin = path.join(root, 'turn-bin');
    fs.mkdirSync(turnBin);
    fs.writeFileSync(path.join(turnBin, 'git'), GIT_WRAPPER, { mode: 0o755 });
    // The remote: `main` of the plain checkout above (a.txt and b.txt, one commit).
    origin = path.join(root, 'origin.git');
    git(root, ['init', '-q', '--bare', '-b', 'main', origin]);
    git(repo, ['push', '-q', origin, 'main:main']);
  });

  it(
    'a clone in the card folder (`git clone <url> repo`): one checkout, both layers read',
    async () => {
      wrappedClone('card-2', 'repo');
      const ask = async (query: NodeReadQuery) => answerNodeRead(query, { workRoot });
      expect(decodeCheckoutDirsAnswer(await ask({ kind: 'checkout-dirs', folder: 'card-2' }))).toEqual({
        dirs: ['repo'],
        complete: true,
      });
      expect(decodeCheckoutsAnswer(await ask({ kind: 'checkouts', folder: 'card-2' }))).toEqual({
        checkouts: [expect.objectContaining({ dir: 'repo', owner: 'owner', name: 'repo', branch: 'feat/x' })],
        complete: true,
      });
      expectBothLayers(
        decodeCheckoutReadAnswer(
          await ask({ kind: 'checkout-read', folder: 'card-2', dir: 'repo', startedAt: Date.now() - 3_600_000 }),
        ),
      );
    },
    GIT_HEAVY_MS,
  );

  it(
    'the card folder is the clone (`git clone <url> .`): its git folder, a repository of its own to git, is no second checkout',
    async () => {
      const { top, store } = wrappedClone('card-3', '.');
      const name = path.basename(store);
      const head = turnGit(top, ['rev-parse', 'HEAD']);
      const ask = async (query: NodeReadQuery) => answerNodeRead(query, { workRoot });
      expect(decodeCheckoutDirsAnswer(await ask({ kind: 'checkout-dirs', folder: 'card-3' }))).toEqual({
        dirs: ['.'],
        complete: true,
      });
      expect(decodeCheckoutsAnswer(await ask({ kind: 'checkouts', folder: 'card-3' }))).toEqual({
        checkouts: [expect.objectContaining({ dir: '.', owner: 'owner', name: 'repo', branch: 'feat/x' })],
        complete: true,
      });
      expectBothLayers(
        decodeCheckoutReadAnswer(
          await ask({ kind: 'checkout-read', folder: 'card-3', dir: '.', startedAt: Date.now() - 3_600_000 }),
        ),
      );
      // Asked by name, the git folder is no checkout: no read, no commit in it.
      expect(decodeCheckoutReadAnswer(await ask({ kind: 'checkout-read', folder: 'card-3', dir: name }))).toBeNull();
      expect(decodeContainsAnswer(await ask({ kind: 'contains', folder: 'card-3', dir: name, sha: head }))).toBe(false);
      expect(decodeContainsAnswer(await ask({ kind: 'contains', folder: 'card-3', dir: '.', sha: head }))).toBe(true);
    },
    GIT_HEAVY_MS,
  );

  it(
    'review round 3 (Y4) — a filtered (promisor) clone into the card folder, whose config the read refuses: its git folder is still no checkout',
    async () => {
      // A partial clone: its config names a promisor remote, so the node does not read it (no `worktree list` either).
      git(origin, ['config', 'uploadpack.allowFilter', 'true']);
      const { store } = wrappedClone('card-4', '.', ['--filter=blob:none', `file://${origin}`]);
      expect(turnGit(path.join(workRoot, 'card-4'), ['config', '--get', 'remote.origin.promisor'])).toBe('true');
      const ask = async (query: NodeReadQuery) => answerNodeRead(query, { workRoot });
      const dirs = decodeCheckoutDirsAnswer(await ask({ kind: 'checkout-dirs', folder: 'card-4' }));
      expect(dirs.dirs).toEqual(['.']);
      // The checkout itself is listed, not read (its config fetches through a promisor): the answer says so.
      expect(dirs.complete).toBe(false);
      const checkouts = decodeCheckoutsAnswer(await ask({ kind: 'checkouts', folder: 'card-4' }));
      expect(checkouts.checkouts.map((c) => c.dir)).not.toContain(path.basename(store));
    },
    GIT_HEAVY_MS,
  );

  it(
    'config, hooks, an included file and attributes a turn writes into the git folder after the safety check: every read, no marker',
    async () => {
      const program = turnProgram();
      for (const [cardName, dest] of [
        ['card-2', 'repo'],
        ['card-3', '.'],
      ] as const) {
        const { top, store } = wrappedClone(cardName, dest);
        const head = turnGit(top, ['rev-parse', 'HEAD']);
        const queries: NodeReadQuery[] = [
          { kind: 'checkout-dirs', folder: cardName },
          { kind: 'checkouts', folder: cardName },
          { kind: 'contains', folder: cardName, dir: dest, sha: head },
          {
            kind: 'checkout-read',
            folder: cardName,
            dir: dest,
            startedAt: Date.now() - 3_600_000,
            commits: { since: Date.now() - 3_600_000, skip: [] },
          },
        ];
        const config = fs.readFileSync(path.join(store, 'config'));
        for (const query of queries) {
          fs.writeFileSync(path.join(store, 'config'), config);
          const { git: racing, after } = racingGit(() => plantTurnConfig(program, store, top));
          const answer = await answerNodeRead(query, { workRoot, git: racing });
          expect(answer.length, `${dest} ${query.kind}`).toBeGreaterThan(0);
          expect(after.length, `${dest} ${query.kind}: git ran after the turn wrote its config`).toBeGreaterThan(0);
        }
      }
      execFileSync(program, ['self-check'], { input: '' });
      expect(marksLeft()).toEqual(['self-check']);
    },
    GIT_HEAVY_MS,
  );
});
