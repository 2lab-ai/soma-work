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
 * No step needs administrator rights. A failed run removes only what it made and puts back what it set aside: the
 * agent home if it did not exist before (else every entry that was not in it when the run began, with the earlier
 * agent file and `node/` back as they were), the work root if it made it and it is still empty, and — once
 * `install-service` ran — the service it may have loaded (booted out) and its plist (an earlier one put back). It never
 * runs `soma-agent uninstall`, which removes the agent's files whoever put them there. The node's row at the main
 * host stays (offline); its owner deletes it from the list.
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
made_home=''    # the agent home did not exist before this run: a failed run removes it whole
made_root=''    # the work root did not exist before this run
staged=''       # this run's copy beside its place, before the rename
kept_agent=''   # the agent file that was there before this run, set aside until the run ends
placed_agent='' # this run put an agent file in place
kept_node=''    # the node/ that was there before this run, set aside until the run ends
placed_node=''  # this run put a node/ in place
fresh_node=''   # Node.js was downloaded by this run (in the temporary folder)
service_tried='' # install-service ran: it may have written the plist and loaded the service
finished=''
node_bin=''     # the Node.js that runs the agent now
agent_run=''    # the agent file run now: the checked download, then the one in place

put_back() { mv -f "$1" "$2" || printf 'soma-agent install: could not put %s back; it is at %s\n' "$2" "$1" >&2; }

# A failed run takes back only what it made — never 'soma-agent uninstall', which removes the agent's files whoever
# put them there (an existing home's config.json, its CLI cache).
roll_back() {
  if [ -n "$service_tried" ]; then
    launchctl bootout "gui/$(id -u)/$SERVICE_LABEL" >/dev/null 2>&1 || true
    if [ -f "$work/plist-before" ]; then
      cp -p "$work/plist-before" "$plist" || printf 'soma-agent install: could not put %s back\n' "$plist" >&2
    else
      rm -f "$plist"
    fi
  fi
  if [ -n "$made_home" ]; then
    rm -rf "$agent_home"
  else
    # What this run put in goes; what was there before comes back as it was.
    if [ -n "$staged" ]; then
      rm -rf "$staged"
    fi
    if [ -n "$placed_agent" ]; then
      rm -f "$agent_js"
    fi
    if [ -n "$kept_agent" ]; then
      put_back "$kept_agent" "$agent_js"
    fi
    if [ -n "$placed_node" ]; then
      rm -rf "$agent_home/node"
    fi
    if [ -n "$kept_node" ]; then
      put_back "$kept_node" "$agent_home/node"
    fi
    # Anything in the home that was not there when the run began (credentials, the marker, logs, bin/) goes.
    if [ -f "$work/home-before" ]; then
      for entry in "$agent_home"/* "$agent_home"/.[!.]* "$agent_home"/..?*; do
        if [ -e "$entry" ] || [ -L "$entry" ]; then
          if ! grep -qxF -- "$\{entry##*/}" "$work/home-before"; then
            rm -rf "$entry"
          fi
        fi
      done
    fi
  fi
  if [ -n "$made_root" ]; then
    rmdir "$work_root" 2>/dev/null || true
  fi
}

cleanup() {
  if [ -z "$finished" ]; then
    roll_back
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
if [ ! -e "$work_root" ] && [ ! -L "$work_root" ]; then
  made_root='yes'
fi
work="$(mktemp -d "$\{TMPDIR:-/tmp}/soma-agent-install.XXXXXX")"
# What the home held when this run began: a failed run removes only what is not on this list.
if [ -z "$made_home" ]; then
  ls -A "$agent_home" > "$work/home-before"
fi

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
  "$node_bin" "$agent_run" register --url "$MAIN_URL" --token "$token" --name "$name" || die 'registration failed'
else
  "$node_bin" "$agent_run" register --url "$MAIN_URL" --token "$token" || die 'registration failed'
fi

# 6. Into place: a copy beside its place, then one rename. What was there is set aside until the run ends.
if [ ! -d "$agent_home" ]; then
  mkdir -p "$agent_home"
fi
if [ -n "$made_home" ]; then
  chmod 700 "$agent_home"
fi
if [ -n "$fresh_node" ]; then
  staged="$agent_home/.node.new-$$"
  mv "$work/node" "$staged"
  if [ -e "$agent_home/node" ] || [ -L "$agent_home/node" ]; then
    mv "$agent_home/node" "$agent_home/.node.kept-$$"
    kept_node="$agent_home/.node.kept-$$"
  fi
  mv "$staged" "$agent_home/node"
  placed_node='yes'
  staged=''
  node_bin="$agent_home/node/bin/node"
fi
if [ ! -d "$agent_home/bin" ]; then
  mkdir -p "$agent_home/bin"
fi
staged="$agent_home/bin/.soma-agent.mjs.new-$$"
cp "$work/soma-agent.mjs" "$staged"
if [ -e "$agent_js" ] || [ -L "$agent_js" ]; then
  mv "$agent_js" "$agent_home/bin/.soma-agent.mjs.kept-$$"
  kept_agent="$agent_home/bin/.soma-agent.mjs.kept-$$"
fi
mv "$staged" "$agent_js"
placed_agent='yes'
staged=''
agent_run="$agent_js"

# 7. Start the agent under launchd.
if [ -f "$plist" ]; then
  cp -p "$plist" "$work/plist-before"
fi
service_tried='yes'
"$node_bin" "$agent_run" install-service || die 'could not start the agent service'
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
