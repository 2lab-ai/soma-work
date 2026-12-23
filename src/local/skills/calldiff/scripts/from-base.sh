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
if [ -z "$base" ] && command -v gh >/dev/null; then
  # "No PR" leads on to the default branch. Any other failure does not: the PR may well have another base.
  if answer=$(gh pr view --json baseRefName -q .baseRefName 2>&1); then
    base=$answer
  elif ! printf '%s' "$answer" | grep -qiE 'no pull requests found|no git remotes|known GitHub host'; then
    unavailable 'the base of the PR could not be read; name it with --base'
  fi
fi
# Checked for being empty: a failed command in a pipe still ends the pipe with success.
[ -n "$base" ] || base=$(git ls-remote --symref origin HEAD 2>/dev/null | awk '$1 == "ref:" { sub("refs/heads/", "", $2); print $2 }')
[ -n "$base" ] || base=main

# The refspec in full: in a clone of one branch `git fetch origin <base>` moves FETCH_HEAD only and makes no origin/<base>.
fetch_base() { git fetch -q "$@" origin "+refs/heads/${base}:refs/remotes/origin/${base}"; }
fork_point() { git merge-base "refs/remotes/origin/${base}" HEAD; }

if [ "$(git rev-parse --is-shallow-repository)" = true ]; then
  fetch_base --depth=50 || unavailable "the base branch ${base} could not be fetched"
  # The fork point has to come into the history of both sides: go back in growing steps until it is there.
  for more in 50 500 5000; do
    from=$(fork_point) && break
    git fetch -q --deepen="$more" origin && fetch_base --deepen="$more" || break
  done
else
  fetch_base || unavailable "the base branch ${base} could not be fetched"
fi
from=$(fork_point) || unavailable "no commit in common with ${base} in the fetched history"

exec npx calldiff@0.5.0 diff "$from" "$@"
