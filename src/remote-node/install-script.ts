/**
 * `GET /agent/install.sh` (#1529): the installer behind the one line `agent install` hands out —
 *
 *   curl -fsSL <publicUrl>/agent/install.sh | bash -s -- --token <registration token> [--name <name>]
 *
 * What it does, in this order, stopping at the first failure:
 *   1. macOS only (anything else: a message and exit 1, before touching the machine or the network);
 *   2. one installer at a time (a lock beside the agent home, taken over when its installer is gone); refuse a
 *      machine that is already registered (its credentials stay as they are);
 *   3. download the agent from this host into a temporary folder and check it against the sha256 baked in below — a
 *      mismatch stops here;
 *   4. Node.js: the one on PATH when it is 20 or newer, or the agent home's own `node/` when that is, else the current
 *      Node 22 release from nodejs.org, checked against that release's SHASUMS256.txt, unpacked in the temporary folder;
 *   5. `soma-agent register --url <publicUrl> --token … [--name …]`, run from the checked download — nothing of the
 *      installer's is in the agent home yet, so the agent judges the folder as the user left it (RN-2a: missing, empty,
 *      its own, or the default `~/.soma-agent`);
 *   6. put the agent at `bin/soma-agent.mjs` (and a Node.js just downloaded at `node/`): a copy beside its place, then
 *      one rename. What was there is set aside, not deleted, until the run ends;
 *   7. `soma-agent install-service` (a launchd user agent in the user's own domain).
 *
 * No step needs administrator rights. A failed run removes only what it made, by a ledger: each path the script makes
 * (folders it creates, copies and trees it puts in place) and each of the agent's own files that appears by an agent
 * call that succeeded (the home, marker, credentials, logs …, the work root — a failed call adds nothing: the agent
 * takes back its own, and what appeared meanwhile may be someone else's) is written down as it happens; the rollback removes those
 * — files and trees, then folders deepest first, a folder only while empty — and nothing else, so whatever another
 * process put in the agent home meanwhile stays. What it set aside (an earlier agent file or `node/`) comes back. Once
 * `install-service` ran, the service it may have loaded is booted out and its plist removed — or the earlier plist put
 * back and, when a soma-agent service was loaded before, loaded again. It never runs `soma-agent uninstall`, which
 * removes the agent's files whoever put them there. The node's row at the main host stays (offline); its owner deletes
 * it from the list.
 *
 * Written for the bash macOS ships (3.2): no arrays, no `${var,,}`; shellcheck-clean. The two values baked in are
 * checked before they are (an origin and a hex digest), and both land in single quotes. In the template every bash
 * `${` is written `$\{` (a template literal would read `${` as its own); rendering turns them back.
 */
import { normalizePublicUrl } from '../remote-nodes-config';

/** The Node.js release line the installer falls back to (nodejs.org `latest-v22.x`). */
export const INSTALLER_NODE_LINE = 'latest-v22.x';

const TEMPLATE = String.raw`#!/usr/bin/env bash
# soma-agent installer — soma-work remote execution node (served by __MAIN_URL__/agent/install.sh).
#
#   curl -fsSL __MAIN_URL__/agent/install.sh | bash -s -- --token <registration token> [--name <name>]
#
# macOS only. Downloads the agent from the main host and checks its SHA-256, uses Node.js 20+ from PATH or installs
# the current Node.js 22 from nodejs.org (checked against SHASUMS256.txt) into ~/.soma-agent/node, registers this
# Mac with the token and starts the agent as a launchd user agent. Nothing here needs administrator rights.
# A failed run removes only what it made, and puts back what it replaced.
set -euo pipefail

MAIN_URL='__MAIN_URL__'
AGENT_SHA256='__AGENT_SHA256__'
NODE_DIST='https://nodejs.org/dist/__NODE_LINE__'

say() { printf 'soma-agent install: %s\n' "$*"; }
die() { printf 'soma-agent install: %s\n' "$*" >&2; exit 1; }
sha256_of() { shasum -a 256 "$1" | awk '{ print $1 }'; }
node_ok() { "$1" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' >/dev/null 2>&1; }

token=''
name=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --token)
      [ "$#" -ge 2 ] || die '--token needs a value'
      token="$2"
      shift 2
      ;;
    --name)
      [ "$#" -ge 2 ] || die '--name needs a value'
      name="$2"
      shift 2
      ;;
    *) die "unknown argument: $1" ;;
  esac
done
[ -n "$token" ] || die 'usage: curl -fsSL '"$MAIN_URL"'/agent/install.sh | bash -s -- --token <registration token> [--name <name>]'

os_name="$(uname -s)"
[ "$os_name" = 'Darwin' ] || die "only macOS is supported for now; this machine runs $\{os_name}"
machine="$(uname -m)"
case "$machine" in
  arm64) node_arch='arm64' ;;
  x86_64) node_arch='x64' ;;
  *) die "unsupported processor: $\{machine}" ;;
esac

agent_home="$\{SOMA_AGENT_HOME:-$HOME/.soma-agent}"
lock="$\{agent_home}.install-lock"
agent_js="$agent_home/bin/soma-agent.mjs"
umask 077
SERVICE_LABEL='ai.2lab.soma-agent'
plist="$HOME/Library/LaunchAgents/$\{SERVICE_LABEL}.plist"
work_root="$HOME/soma-work"   # the agent's default work root (register makes it when it is missing)
work=''
locked=''
made_home=''    # the agent home did not exist when the run began (it is made 0700)
staged=''       # a copy beside its place, before the rename (in the ledger)
kept_agent=''   # the agent file that was there before this run, set aside until the run ends
kept_node=''    # the node/ that was there before this run, set aside until the run ends
fresh_node=''   # Node.js was downloaded by this run (in the temporary folder)
service_tried='' # install-service ran: it may have booted the old service out, written the plist, loaded its own
was_loaded=''   # a soma-agent service was loaded when install-service began
finished=''
node_bin=''     # the Node.js that runs the agent now
agent_run=''    # the agent file run now: the checked download, then the one in place

# The ledger: every path this run makes, one per line — "file" or "tree" (removed on failure), "dir" (removed on
# failure only while empty). A failed run removes these and nothing else: whatever someone else put in the agent home
# meanwhile stays. Never 'soma-agent uninstall', which removes the agent's files whoever put them there.
note() { printf '%s\t%s\n' "$1" "$2" >> "$work/made"; }
make_dir() {
  if [ -d "$1" ]; then
    return 0
  fi
  make_dir "$(dirname "$1")"
  mkdir "$1"
  note dir "$1"
}
# What the agent itself makes (register: the home, its marker, credentials, the work root; install-service: logs/; a
# started service: state, run records, the CLI cache) — each one the run's only when it was not there before a call
# that SUCCEEDED. A failed call adds nothing: the agent takes back its own on failure, and what appeared meanwhile may
# be someone else's (a credentials.json saved while register waited — the agent refused to overwrite it).
agent_paths() {
  printf '%s\n' "$agent_home" "$agent_home/owned.json" "$agent_home/credentials.json" "$agent_home/state.json" \
    "$agent_home/logs" "$agent_home/run" "$agent_home/cli" "$work_root"
}
run_agent() {
  local status=0 p
  agent_paths | while IFS= read -r p; do
    if [ -e "$p" ] || [ -L "$p" ]; then
      printf '%s\n' "$p"
    fi
  done > "$work/agent-before"
  "$node_bin" "$agent_run" "$@" || status=$?
  if [ "$status" -ne 0 ]; then
    return "$status"
  fi
  agent_paths | while IFS= read -r p; do
    if { [ -e "$p" ] || [ -L "$p" ]; } && ! grep -qxF -- "$p" "$work/agent-before"; then
      if [ -d "$p" ] && [ ! -L "$p" ]; then
        note dir "$p"
      else
        note file "$p"
      fi
    fi
  done
  return "$status"
}

put_back() { mv -f "$1" "$2" || printf 'soma-agent install: could not put %s back; it is at %s\n' "$2" "$1" >&2; }

roll_back() {
  local kind p uid
  uid="$(id -u)"
  if [ -n "$service_tried" ]; then
    launchctl bootout "gui/$uid/$SERVICE_LABEL" >/dev/null 2>&1 || true
    if [ -f "$work/plist-before" ]; then
      cp -p "$work/plist-before" "$plist" || printf 'soma-agent install: could not put %s back\n' "$plist" >&2
      # The service that ran before this run runs again.
      if [ -n "$was_loaded" ]; then
        launchctl bootstrap "gui/$uid" "$plist" ||
          printf 'soma-agent install: could not load the earlier soma-agent service again (%s)\n' "$plist" >&2
      fi
    else
      rm -f "$plist"
    fi
  fi
  if [ -f "$work/made" ]; then
    # Files and trees this run made, newest first; then what was set aside comes back; then its folders, deepest first.
    sed -n '1!G;h;$p' "$work/made" | while IFS="$(printf '\t')" read -r kind p; do
      if [ "$kind" = file ]; then
        rm -f "$p"
      elif [ "$kind" = tree ]; then
        rm -rf "$p"
      fi
    done || true
  fi
  if [ -n "$kept_agent" ]; then
    put_back "$kept_agent" "$agent_js"
  fi
  if [ -n "$kept_node" ]; then
    put_back "$kept_node" "$agent_home/node"
  fi
  if [ -f "$work/made" ]; then
    grep "^dir$(printf '\t')" "$work/made" | cut -f 2- | awk '{ print length($0) "\t" $0 }' | sort -rn | cut -f 2- |
      while IFS= read -r p; do
        rmdir "$p" 2>/dev/null || true
      done || true
  fi
}

cleanup() {
  if [ -z "$finished" ]; then
    if [ -n "$work" ]; then
      roll_back
    fi
  else
    if [ -n "$kept_agent" ]; then
      rm -f "$kept_agent"
    fi
    if [ -n "$kept_node" ]; then
      rm -rf "$kept_node"
    fi
  fi
  if [ -n "$work" ]; then
    rm -rf "$work"
  fi
  if [ -n "$locked" ]; then
    rm -rf "$lock"
  fi
  return 0
}
trap cleanup EXIT

# One installer at a time per agent home: a second one's cleanup must never undo the first. A lock whose
# installer is gone (its pid no longer runs) is taken over.
take_lock() { mkdir "$lock" 2>/dev/null && printf '%s\n' "$$" > "$lock/pid"; }
if ! take_lock; then
  holder="$(cat "$lock/pid" 2>/dev/null || true)"
  if [ -z "$holder" ] || kill -0 "$holder" 2>/dev/null; then
    die "another installation is running here ($\{lock}); wait for it to finish, or remove that folder if none is"
  fi
  rm -rf "$lock"
  take_lock || die 'another installation is starting here; try again'
fi
locked='yes'

if [ -e "$agent_home/credentials.json" ]; then
  die "this Mac is already registered ($\{agent_home}/credentials.json); remove it first: node $\{agent_home}/bin/soma-agent.mjs uninstall"
fi
if [ ! -e "$agent_home" ] && [ ! -L "$agent_home" ]; then
  made_home='yes'
fi
work="$(mktemp -d "$\{TMPDIR:-/tmp}/soma-agent-install.XXXXXX")"
: > "$work/made"

# 3. The agent, checked against the hash this script was served with.
curl -fsSL "$MAIN_URL/agent/bundle/$AGENT_SHA256.mjs" -o "$work/soma-agent.mjs" || die "cannot download the agent from $\{MAIN_URL}"
got="$(sha256_of "$work/soma-agent.mjs")"
[ "$got" = "$AGENT_SHA256" ] || die "the agent from $\{MAIN_URL} does not match its sha256 (expected $\{AGENT_SHA256}, got $\{got}); nothing was installed"
agent_run="$work/soma-agent.mjs"

# 4. Node.js 20 or newer.
download_node() {
  say "no Node.js 20 or newer on PATH: installing Node.js from nodejs.org into $\{agent_home}/node"
  curl -fsSL "$NODE_DIST/SHASUMS256.txt" -o "$work/SHASUMS256.txt" || die 'cannot download SHASUMS256.txt from nodejs.org'
  local line want file
  line="$(grep -E "  node-v[0-9]+[.][0-9]+[.][0-9]+-darwin-$\{node_arch}[.]tar[.]gz\$" "$work/SHASUMS256.txt" | head -n 1 || true)"
  [ -n "$line" ] || die "nodejs.org lists no darwin-$\{node_arch} release"
  want="$\{line%% *}"
  file="$\{line##* }"
  curl -fsSL "$NODE_DIST/$file" -o "$work/$file" || die "cannot download $\{file} from nodejs.org"
  [ "$(sha256_of "$work/$file")" = "$want" ] || die "$\{file} does not match its SHA-256 in SHASUMS256.txt; Node.js was not installed"
  mkdir -p "$work/node"
  tar -xzf "$work/$file" -C "$work/node" --strip-components 1
  node_bin="$work/node/bin/node"
  node_ok "$node_bin" || die 'the Node.js just downloaded does not run'
  fresh_node='yes'
}

if command -v node >/dev/null 2>&1 && node_ok "$(command -v node)"; then
  node_bin="$(command -v node)"
elif [ -x "$agent_home/node/bin/node" ] && node_ok "$agent_home/node/bin/node"; then
  node_bin="$agent_home/node/bin/node"
else
  download_node
fi

# 5. Register this Mac with the token, from the checked download: nothing of the installer's is in the agent home yet.
if [ -n "$name" ]; then
  run_agent register --url "$MAIN_URL" --token "$token" --name "$name" || die 'registration failed'
else
  run_agent register --url "$MAIN_URL" --token "$token" || die 'registration failed'
fi

# 6. Into place: a copy beside its place, then one rename. What was there is set aside until the run ends.
make_dir "$agent_home"
if [ -n "$made_home" ]; then
  chmod 700 "$agent_home"
fi
if [ -n "$fresh_node" ]; then
  staged="$agent_home/.node.new-$$"
  note tree "$staged"
  mv "$work/node" "$staged"
  if [ -e "$agent_home/node" ] || [ -L "$agent_home/node" ]; then
    mv "$agent_home/node" "$agent_home/.node.kept-$$"
    kept_node="$agent_home/.node.kept-$$"
  fi
  note tree "$agent_home/node"
  mv "$staged" "$agent_home/node"
  staged=''
  node_bin="$agent_home/node/bin/node"
fi
make_dir "$agent_home/bin"
staged="$agent_home/bin/.soma-agent.mjs.new-$$"
note file "$staged"
cp "$work/soma-agent.mjs" "$staged"
if [ -e "$agent_js" ] || [ -L "$agent_js" ]; then
  mv "$agent_js" "$agent_home/bin/.soma-agent.mjs.kept-$$"
  kept_agent="$agent_home/bin/.soma-agent.mjs.kept-$$"
fi
note file "$agent_js"
mv "$staged" "$agent_js"
staged=''
agent_run="$agent_js"

# 7. Start the agent under launchd. A service loaded before (an earlier install's) runs again if this fails.
if [ -f "$plist" ]; then
  cp -p "$plist" "$work/plist-before"
fi
if launchctl print "gui/$(id -u)/$SERVICE_LABEL" >/dev/null 2>&1; then
  was_loaded='yes'
fi
service_tried='yes'
run_agent install-service || die 'could not start the agent service'
finished='yes'
say "done: this Mac is a soma-work node; it shows as online in the dashboard settings (노드) in a few seconds"
`;

/** The install script for this host: its public origin and the sha256 of the agent bundle it serves. */
export function renderInstallScript(input: { readonly publicUrl: string; readonly bundleSha256: string }): string {
  const origin = normalizePublicUrl(input.publicUrl);
  if (!origin || origin !== input.publicUrl) throw new Error('install script: publicUrl must be a main origin');
  if (!/^[0-9a-f]{64}$/.test(input.bundleSha256)) throw new Error('install script: bundleSha256 must be a sha256 hex');
  // An origin is scheme, host and port: no quote, space or shell character survives URL parsing into one.
  if (!/^https?:\/\/[A-Za-z0-9.:[\]-]+$/.test(origin))
    throw new Error('install script: unexpected characters in publicUrl');
  const fill = (text: string, from: string, to: string) => text.split(from).join(to);
  let script = fill(TEMPLATE, '$\\{', '${');
  script = fill(script, '__MAIN_URL__', origin);
  script = fill(script, '__AGENT_SHA256__', input.bundleSha256);
  return fill(script, '__NODE_LINE__', INSTALLER_NODE_LINE);
}
