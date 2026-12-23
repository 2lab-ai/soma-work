#!/usr/bin/env bash
# The call-flow change of this branch: calldiff from the commit where the branch left its base.
#
#   from-base.sh [--base <branch>] [<to>] [calldiff options]      no <to>: the working tree
#
# Base: --base, else the PR's base, else the remote's default branch, else main. The fork point, not the newest commit of
# the base: other people's merged work would show up as calls this branch removed.
# When there is nothing to compare with, it prints one line, `calldiff unavailable: <reason>`, and exits 1.
set -u

unavailable() {
  echo "calldiff unavailable: $1"
  exit 1
}

base=
if [ "${1:-}" = --base ]; then
  base=${2:-}
  [ -n "$base" ] || unavailable '--base needs a branch'
  base=${base#origin/}
  shift 2
fi
# Each answer is checked for being empty: a failed command in a pipe still ends the pipe with success.
[ -n "$base" ] || base=$(gh pr view --json baseRefName -q .baseRefName 2>/dev/null)
[ -n "$base" ] || base=$(git ls-remote --symref origin HEAD 2>/dev/null | awk '$1 == "ref:" { sub("refs/heads/", "", $2); print $2 }')
[ -n "$base" ] || base=main

# In a shallow clone the fork point has to come into the history of both sides.
depth=
if [ "$(git rev-parse --is-shallow-repository)" = true ]; then
  depth=--depth=50
  git fetch -q --deepen=50 origin
fi
# The refspec in full: in a clone of one branch `git fetch origin <base>` moves FETCH_HEAD only and makes no origin/<base>.
git fetch -q ${depth:+"$depth"} origin "+refs/heads/${base}:refs/remotes/origin/${base}" ||
  unavailable "the base branch ${base} could not be fetched"
from=$(git merge-base "refs/remotes/origin/${base}" HEAD) ||
  unavailable "no commit in common with ${base} in the fetched history"

exec npx calldiff@0.5.0 diff "$from" "$@"
