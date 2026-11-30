/**
 * `GET /agent/install.sh` (#1529): the installer behind the one line `agent install` hands out —
 *
 *   curl -fsSL <publicUrl>/agent/install.sh | bash -s -- --token <registration token> [--name <name>]
 *
 * What it does, in this order, stopping at the first failure:
 *   1. macOS only (anything else: a message and exit 1, before touching the machine or the network);
 *   2. one installer at a time (a lock beside the agent home, taken over when its installer is gone); refuse a
 *      machine that is already registered (its credentials stay as they are);
 *   3. download the agent from this host and check it against the sha256 baked in below — a mismatch stops here;
 *   4. Node.js: the one on PATH when it is 20 or newer, else the current Node 22 release from nodejs.org, checked
 *      against that release's SHASUMS256.txt, unpacked into `~/.soma-agent/node`;
 *   5. `soma-agent register --url <publicUrl> --token … [--name …]`, then `soma-agent install-service` (a launchd user
 *      agent in the user's own domain).
 *
 * No step needs administrator rights. A failed run removes what it made: the agent home if it made it (else the
 * agent file and Node it put there), and — after a successful register — the registration on this machine
 * (`soma-agent uninstall`). The node's row at the main host stays (offline); its owner deletes it from the list.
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
# A failed run removes what it made.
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
work=''
locked=''
made_home=''
made_node=''
made_agent=''
registered=''
finished=''
node_bin=''

cleanup() {
  if [ -n "$work" ]; then
    rm -rf "$work"
  fi
  if [ -z "$finished" ]; then
    if [ -n "$registered" ]; then
      "$node_bin" "$agent_js" uninstall >/dev/null 2>&1 || true
    fi
    if [ -n "$made_home" ]; then
      rm -rf "$agent_home"
    else
      if [ -n "$made_agent" ]; then
        rm -f "$agent_js"
      fi
      if [ -n "$made_node" ]; then
        rm -rf "$agent_home/node"
      fi
    fi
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
work="$(mktemp -d "$\{TMPDIR:-/tmp}/soma-agent-install.XXXXXX")"

# 3. The agent, checked against the hash this script was served with.
curl -fsSL "$MAIN_URL/agent/bundle/$AGENT_SHA256.mjs" -o "$work/soma-agent.mjs" || die "cannot download the agent from $\{MAIN_URL}"
got="$(sha256_of "$work/soma-agent.mjs")"
[ "$got" = "$AGENT_SHA256" ] || die "the agent from $\{MAIN_URL} does not match its sha256 (expected $\{AGENT_SHA256}, got $\{got}); nothing was installed"

if [ ! -d "$agent_home" ]; then
  mkdir -p "$agent_home"
  made_home='yes'
fi
chmod 700 "$agent_home"

# 4. Node.js 20 or newer.
install_node() {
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
  rm -rf "$agent_home/node"
  mv "$work/node" "$agent_home/node"
  made_node='yes'
  node_bin="$agent_home/node/bin/node"
  node_ok "$node_bin" || die 'the Node.js just installed does not run'
}

if command -v node >/dev/null 2>&1 && node_ok "$(command -v node)"; then
  node_bin="$(command -v node)"
elif [ -x "$agent_home/node/bin/node" ] && node_ok "$agent_home/node/bin/node"; then
  node_bin="$agent_home/node/bin/node"
else
  install_node
fi

mkdir -p "$agent_home/bin"
mv "$work/soma-agent.mjs" "$agent_js"
made_agent='yes'

# 5. Register this Mac with the token, then start the agent under launchd.
if [ -n "$name" ]; then
  "$node_bin" "$agent_js" register --url "$MAIN_URL" --token "$token" --name "$name" || die 'registration failed'
else
  "$node_bin" "$agent_js" register --url "$MAIN_URL" --token "$token" || die 'registration failed'
fi
registered='yes'
"$node_bin" "$agent_js" install-service || die 'could not start the agent service'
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
