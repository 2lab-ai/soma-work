/**
 * #1647 — what a node card does with git in its own folder (M1 A42): a bare remote, a clone of it, a commit and a push,
 * all inside the card's folder — then what the remote holds, where the clone's git folder is, and (review round 1 of
 * #1648, M1) a second clone into an empty folder with `.` as its destination; (round 2, X1) git's cleaning, stashing and
 * `add -f` in that clone, and a clone whose checkout failed. The real-CLI tests run it as one
 * sandboxed Bash in the card's folder.
 */
export const CARD_GIT_SCRIPT = [
  'set -e',
  'git init -q --bare origin.git',
  'git clone -q origin.git m1 2>&1',
  'cd m1',
  'git -c user.name=node-card -c user.email=node-card@example.com commit -q --allow-empty -m m1',
  'git push -q -u origin HEAD:refs/heads/m1 2>&1',
  'echo "pushed=$(git -C ../origin.git rev-parse --verify -q refs/heads/m1)"',
  'echo "gitdir=$(git rev-parse --absolute-git-dir)"',
  'echo "status=[$(git status --porcelain)]"',
  'cd .. && mkdir dot && cd dot',
  'git clone -q -b m1 ../origin.git .',
  'echo "dot=$(git rev-parse HEAD) dotgitdir=$(git rev-parse --absolute-git-dir)"',
  // Review round 2 of #1648 (X1) — the git folder is a repository of its own to the clone: git's cleaning and stashing
  // leave it, `add -f .` stages none of its files.
  'echo junk > junk && git clean -q -fdx && git clean -q -fdX',
  'echo kept > untracked && git stash push -q --all 2>/dev/null && git stash pop -q',
  'git add -f . 2>/dev/null',
  'echo "kept=$(git log --format=%s -1) staged=[$(git diff --cached --name-only | tr "\\n" " ")]"',
  // … and a clone whose checkout failed (git keeps it: every file needs a smudge filter that fails).
  'cd .. && git init -q --bare boom.git && cd m1 && echo "* filter=boom" > .gitattributes && git add .gitattributes',
  'git -c user.name=node-card -c user.email=node-card@example.com commit -q -m boom',
  'git push -q ../boom.git HEAD:refs/heads/main 2>&1 && git -C ../boom.git symbolic-ref HEAD refs/heads/main && cd ..',
  'if git -c filter.boom.smudge=false -c filter.boom.required=true clone -q boom.git fc 2>/dev/null; then echo fc=ok; else echo fc=failed; fi',
  'cd fc && git clean -q -fdx',
  'echo "fclog=$(git log --format=%s -1) fcuntracked=[$(git status --porcelain --untracked-files=all | grep "^??" || true)]"',
].join('\n');

/**
 * The noise macOS's `/usr/bin/git` prints on a fresh machine under CLI 2.1.354's sandbox: `/usr/bin/git` is Apple's
 * xcrun shim, which writes its lookup cache (`xcrun_db-*`) in the Darwin per-user temp folder (from `confstr`, not
 * `TMPDIR`), and the 2.1.354 sandbox no longer lets a sandboxed command write there. git itself still runs. The sandbox
 * is not widened for it — an xcrun cache a turn could write would redirect tool lookups of unsandboxed processes.
 */
const XCRUN_CACHE_NOISE =
  /^git: error: couldn't create cache file '[^']*\/xcrun_db-[^']*' \(errno=Operation not permitted\)$/;

/**
 * `text` without the xcrun cache lines above — only those; every other line (a real git denial such as `could not
 * lock config file …: Operation not permitted`) stays, in order. The real-CLI git tests read the turn's output through
 * this before asserting no denial.
 */
export function withoutXcrunCacheNoise(text: string): string;
export function withoutXcrunCacheNoise(text: string | undefined): string | undefined;
export function withoutXcrunCacheNoise(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  return text
    .split('\n')
    .filter((line) => !XCRUN_CACHE_NOISE.test(line))
    .join('\n');
}
