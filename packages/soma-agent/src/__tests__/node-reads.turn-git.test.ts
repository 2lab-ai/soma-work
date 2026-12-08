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

/** Everything a turn can write into the checkout that would make a reading git run its program. */
function plantTurnConfig(program: string): void {
  const run = (name: string) => `${program} ${name}`;
  const gitDir = path.join(repo, '.git');
  const set = (key: string, value: string) => git(repo, ['config', '--file', path.join(gitDir, 'config'), key, value]);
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
  fs.writeFileSync(path.join(repo, '.gitattributes'), attributes);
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
