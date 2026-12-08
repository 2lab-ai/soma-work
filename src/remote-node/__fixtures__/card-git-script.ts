/**
 * #1647 — what a node card does with git in its own folder (M1 A42): a bare remote, a clone of it, a commit and a push,
 * all inside the card's folder — then what the remote holds and where the clone's git folder is. The real-CLI tests run
 * it as one sandboxed Bash in the card's folder.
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
].join('\n');
