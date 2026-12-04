/**
 * `GET /agent/install.sh` (#1529, #1610): the one line `agent install` hands out —
 *
 *   curl -fsSL <publicUrl>/agent/install.sh | SOMA_AGENT_TOKEN='<registration token>' bash
 *
 * The token travels in the environment (review R1 of #1616): an argument shows in `ps` to every user of the machine,
 * who could register first while the installer waits on brew, apt or sudo; an environment variable shows to this
 * user only. The installer takes it out of its environment at once and hands it to `register` alone, the same way.
 * `--token` (older lines) still works, with a warning; `-s -- --name <name>` names the node.
 *
 * — makes a working node of a bare macOS or Linux machine, and run again it finishes what is missing and changes
 * nothing that is right. In this order, stopping at the first failure:
 *   0. macOS or Linux (anything else: a message and exit 1, before touching the machine or the network); one installer
 *      at a time (a lock beside the agent home, taken over when its installer is gone); no token and no registration:
 *      the usage, nothing done;
 *   1. prerequisites, each checked first and installed only when missing, then checked again — macOS: Homebrew (its
 *      official non-interactive installer), then git and gh with it; Linux: git, curl, ca-certificates, bubblewrap and
 *      socat (the CLI's sandbox), gh (the distro's package, else the GitHub CLI's own apt/dnf repository), ps and perl
 *      — and cron when there is no systemd user manager — from apt-get, dnf or pacman. Root rights come from root
 *      itself, a `sudo -n` that needs no password, or — when a terminal is there (`/dev/tty`; never stdin, the curl
 *      pipe) — one sudo password prompt on it, said why first, its rights kept fresh for the run; when none of these,
 *      the installer names what is missing and the exact command, installs what needs no root (Node.js) and stops
 *      before registering;
 *   2. the agent from this host into a temporary folder, checked against the sha256 baked in below;
 *   3. Node.js 20+: the one on PATH, the agent home's `node/`, the package manager's (Homebrew; Linux with root rights,
 *      when its release is 20+), else the current Node 22 from nodejs.org, checked against SHASUMS256.txt;
 *   4. registration — skipped when the agent says this machine is registered (`status --json`: no token needed, a
 *      given one is not spent); else `register` with the token, run from the checked download, before anything of the
 *      installer's is in the agent home (RN-2a judges the folder as the user left it);
 *   5. a machine already complete — registered, this very agent in place, its service loaded and the agent running —
 *      is reported as installed, and nothing is changed;
 *   6. the agent at `bin/soma-agent.mjs` (and a Node.js just downloaded at `node/`): a copy beside its place, then one
 *      rename;
 *   7. `soma-agent install-service`: a launchd user agent (gui/<uid>, else user/<uid> over a remote login) on macOS, a
 *      systemd user unit (else an @reboot crontab line) on Linux.
 *
 * A failed step takes back only what that step made, by a ledger: each path the script makes and each of the agent's
 * own files that appears by an agent call that succeeded is written down as it happens; a step that finishes clears
 * the ledger, so what it made stays — the registration (credentials, marker, home, work root) above all: a later
 * failure never spends the token for nothing again (#1610). The rollback removes only the ledger's paths — files and
 * trees, then folders deepest first, a folder only while empty — and puts back what the step set aside (an earlier
 * agent file or `node/`). A failed service step puts its definition back as it was (plist, unit, crontab) and the
 * service that ran before runs again. It never runs `soma-agent uninstall`, and never uninstalls a prerequisite.
 *
 * Written for the bash macOS ships (3.2): no arrays, no `${var,,}`; shellcheck-clean. Everything runs from one `main`
 * function, so bash has read the whole script before it runs anything (a child reading stdin cannot eat the script).
 * The two values baked in are checked before they are (an origin and a hex digest), and both land in single quotes.
 * In the template every bash `${` is written `$\{` (a template literal would read `${` as its own); rendering turns them
 * back.
 */
import { normalizePublicUrl } from '../remote-nodes-config';

/** The Node.js release line the installer falls back to (nodejs.org `latest-v22.x`). */
export const INSTALLER_NODE_LINE = 'latest-v22.x';

const TEMPLATE = String.raw`#!/usr/bin/env bash
# soma-agent installer — soma-work remote execution node (served by __MAIN_URL__/agent/install.sh).
#
#   curl -fsSL __MAIN_URL__/agent/install.sh | SOMA_AGENT_TOKEN='<registration token>' bash [-s -- --name <name>]
#
# macOS or Linux, from a bare machine. Run it again at any time: it finishes what is missing and changes nothing that
# is right. It installs what the node needs (macOS: Homebrew, git, gh, Node.js; Linux: git, curl, ca-certificates,
# bubblewrap, socat, gh, ps, perl, Node.js), downloads the agent and checks its SHA-256, registers this machine with
# the token (skipped when it is registered already — no token needed then), and starts the agent as a service of this
# user (launchd on macOS; systemd --user, else cron, on Linux). Administrator rights through root, a sudo that needs no
# password, or one password prompt on this terminal (never read from the pipe); without any it names the exact command
# to run, and stops before registering.
# A failed step takes back only what that step made; a registration that worked stays.
set -euo pipefail

MAIN_URL='__MAIN_URL__'
AGENT_SHA256='__AGENT_SHA256__'
NODE_DIST='https://nodejs.org/dist/__NODE_LINE__'
BREW_INSTALL_URL='https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh'
GH_APT_KEY_URL='https://cli.github.com/packages/githubcli-archive-keyring.gpg'
GH_APT_REPO='https://cli.github.com/packages'
GH_RPM_REPO_URL='https://cli.github.com/packages/rpm/gh-cli.repo'
SERVICE_LABEL='ai.2lab.soma-agent'
SYSTEMD_UNIT='soma-agent.service'
CRON_MARKER='# soma-agent (ai.2lab.soma-agent)'

say() { printf 'soma-agent install: %s\n' "$*"; }
warn() { printf 'soma-agent install: %s\n' "$*" >&2; }
die() { printf 'soma-agent install: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
sha256_of() {
  if have sha256sum; then sha256sum "$1"; else shasum -a 256 "$1"; fi | awk '{ print $1 }'
}
node_ok() { "$1" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' </dev/null >/dev/null 2>&1; }
add_path() {
  case ":$PATH:" in
    *":$1:"*) ;;
    *) PATH="$1:$PATH"; export PATH ;;
  esac
}

token=''
name=''
os=''           # mac | linux
here=''         # "this Mac" | "this machine"
node_os=''
node_arch=''
agent_home=''
lock=''
agent_js=''
plist=''
unit=''
work_root=''
work=''
locked=''
made_home=''    # the agent home did not exist when the run began (it is made 0700)
staged=''       # a copy beside its place, before the rename (in the ledger)
kept_agent=''   # the agent file that was there before this step, set aside until the step ends
kept_node=''    # the node/ that was there before this step, set aside until the step ends
fresh_node=''   # Node.js was downloaded by this run (in the temporary folder)
service_tried='' # install-service ran: it may have stopped the old service, written its definition, started its own
was_loaded=''   # a soma-agent service was loaded (macOS: in which domain) / active when install-service began
cron_read=''    # the crontab could be read when install-service began (its agent line kept in the work folder)
cron_was_running='' # a cron-run agent ran when install-service began
finished=''
registered=''   # this machine is registered (before this run, or by it)
node_bin=''     # the Node.js that runs the agent now
agent_run=''    # the agent file run now: the checked download, then the one in place
status_json=''  # what the agent's status said, when this machine was registered before this run
blocked=''      # what is missing that needs administrator rights, and the command — the run stops before registering
sudo_mode=''    # root | sudo (sudo -n works without a password) | tty (asked for once on the terminal) | none
sudo_asked=''   # the password was asked for (once per run)
sudo_keeper=''  # the background loop that keeps the asked-for rights fresh
tty="$\{SOMA_INSTALL_TTY-/dev/tty}"
brew=''         # the brew this run uses (macOS)
pm=''           # apt-get | dnf | pacman (Linux)
apt_updated=''

# The ledger: every path the step in progress makes, one per line — "file" or "tree" (removed on failure), "dir"
# (removed on failure only while empty). A step that finishes clears it (commit): what it made stays. A failed step
# removes these and nothing else: whatever someone else put in the agent home meanwhile stays. Never 'soma-agent
# uninstall', which removes the agent's files whoever put them there.
note() { printf '%s\t%s\n' "$1" "$2" >> "$work/made"; }
make_dir() {
  if [ -d "$1" ]; then
    return 0
  fi
  make_dir "$(dirname "$1")"
  mkdir "$1"
  note dir "$1"
}
commit() {
  : > "$work/made"
  if [ -n "$kept_agent" ]; then
    rm -f "$kept_agent"
    kept_agent=''
  fi
  if [ -n "$kept_node" ]; then
    rm -rf "$kept_node"
    kept_node=''
  fi
}
# What the agent itself makes (register: the home, its marker, credentials, the work root; install-service: logs/; a
# started service: state, run records, the CLI cache) — each one the step's only when it was not there before a call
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
  "$node_bin" "$agent_run" "$@" </dev/null || status=$?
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

put_back() { mv -f "$1" "$2" || warn "could not put $2 back; it is at $1"; }

# The service as it was before install-service: its definition back, and what ran before runs again.
roll_back_service() {
  local uid
  uid="$(id -u)"
  if [ "$os" = mac ]; then
    launchctl bootout "gui/$uid/$SERVICE_LABEL" >/dev/null 2>&1 || true
    launchctl bootout "user/$uid/$SERVICE_LABEL" >/dev/null 2>&1 || true
    # A bootout ends the job a moment later: a bootstrap before it is gone fails (review R1 of #1616).
    wait_launchd_gone "$uid"
    if [ -f "$work/plist-before" ]; then
      cp -p "$work/plist-before" "$plist" || warn "could not put $plist back"
      # The service that ran before this run runs again, in the domain it ran in.
      if [ -n "$was_loaded" ]; then
        launchctl bootstrap "$was_loaded" "$plist" >/dev/null 2>&1 ||
          launchctl bootstrap "user/$uid" "$plist" >/dev/null 2>&1 ||
          warn "could not load the earlier soma-agent service again ($plist)"
      fi
    else
      rm -f "$plist"
    fi
    return 0
  fi
  if [ -f "$work/unit-before" ]; then
    cp -p "$work/unit-before" "$unit" || warn "could not put $unit back"
  else
    rm -f "$unit"
  fi
  if [ -n "$cron_read" ]; then
    put_cron_line_back
  fi
  if have systemctl; then
    systemctl --user daemon-reload >/dev/null 2>&1 || true
    if [ -n "$was_loaded" ]; then
      systemctl --user restart "$SYSTEMD_UNIT" >/dev/null 2>&1 || warn 'could not start the earlier soma-agent service again'
      confirm_unit_running
    elif [ ! -f "$work/unit-before" ]; then
      systemctl --user disable --now "$SYSTEMD_UNIT" >/dev/null 2>&1 || true
    fi
  fi
  if [ -n "$cron_was_running" ]; then
    start_cron_agent_again
  fi
}
# Until launchd has no soma-agent job in either domain (bounded).
wait_launchd_gone() {
  local i=0
  while [ "$i" -lt 50 ]; do
    if ! launchctl print "gui/$1/$SERVICE_LABEL" >/dev/null 2>&1 && ! launchctl print "user/$1/$SERVICE_LABEL" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.2
    i=$((i + 1))
  done
  warn 'launchd still has the soma-agent job after its bootout'
}
# The user's crontab as it is now into $1 (none: empty) — false when it cannot be read.
read_crontab() {
  if crontab -l > "$1" 2>"$work/crontab-err"; then
    return 0
  fi
  if grep -qi 'no crontab' "$work/crontab-err"; then
    : > "$1"
    return 0
  fi
  return 1
}
# Review R1 of #1616 (I4): only the agent's own line comes back as it was; every other line stays as it is now (one the
# user added meanwhile included); a crontab install-service did not change is not touched; never crontab -r.
put_cron_line_back() {
  if ! read_crontab "$work/crontab-after"; then
    warn 'could not read the crontab to put the soma-agent line back'
    return 0
  fi
  grep -F -- "$CRON_MARKER" "$work/crontab-after" > "$work/cron-own-after" || true
  if [ "$(cat "$work/cron-own-after")" = "$(cat "$work/cron-own-before")" ]; then
    return 0
  fi
  { grep -vF -- "$CRON_MARKER" "$work/crontab-after" || true; cat "$work/cron-own-before"; } > "$work/crontab-new"
  crontab "$work/crontab-new" >/dev/null 2>&1 || warn 'could not put the soma-agent crontab line back'
}
# A pid that runs now, from the cron mode's pid file.
cron_agent_pid() {
  local pid
  pid="$(cat "$agent_home/logs/service.pid" 2>/dev/null || true)"
  case "$pid" in
    '' | *[!0-9]*) return 1 ;;
  esac
  kill -0 "$pid" 2>/dev/null && printf '%s\n' "$pid"
}
# The cron-run agent that ran before a failed switch runs again (its own @reboot command), and is seen running.
start_cron_agent_again() {
  local line cmd pid i=0
  if cron_agent_pid >/dev/null; then
    return 0
  fi
  line="$(head -n 1 "$work/cron-own-before" 2>/dev/null || true)"
  if [ -z "$line" ]; then
    warn 'the earlier soma-agent ran from cron, but its crontab line is gone: it was not started again'
    return 0
  fi
  cmd="$\{line#@reboot }"
  cmd="$\{cmd% "$CRON_MARKER"}"
  /bin/sh -c "$cmd" </dev/null >/dev/null 2>&1 || true
  while [ "$i" -lt 50 ]; do
    if pid="$(cron_agent_pid)"; then
      sleep 1
      if kill -0 "$pid" 2>/dev/null; then
        say "the earlier soma-agent runs again (pid $pid)"
        return 0
      fi
    fi
    sleep 0.2
    i=$((i + 1))
  done
  warn "the earlier soma-agent did not start again: see $agent_home/logs"
}
# The earlier unit's agent active again, bounded.
confirm_unit_running() {
  local i=0
  while [ "$i" -lt 50 ]; do
    if systemctl --user is-active --quiet "$SYSTEMD_UNIT" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.2
    i=$((i + 1))
  done
  warn 'the earlier soma-agent service did not become active again: see journalctl --user -u soma-agent'
}

roll_back() {
  local kind p
  if [ -n "$service_tried" ]; then
    roll_back_service
  fi
  if [ -f "$work/made" ]; then
    # Files and trees the step made, newest first; then what was set aside comes back; then its folders, deepest first.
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
  unset SOMA_AGENT_TOKEN
  if [ -z "$finished" ]; then
    if [ -n "$work" ]; then
      roll_back
    fi
    if [ -n "$registered" ]; then
      warn "$here stays registered ($agent_home/credentials.json): fix what is said above and run the same line again — no new token is needed"
    fi
  else
    if [ -n "$kept_agent" ]; then
      rm -f "$kept_agent"
    fi
    if [ -n "$kept_node" ]; then
      rm -rf "$kept_node"
    fi
  fi
  if [ -n "$sudo_keeper" ]; then
    kill "$sudo_keeper" 2>/dev/null || true
  fi
  if [ -n "$work" ]; then
    rm -rf "$work"
  fi
  if [ -n "$locked" ]; then
    rm -rf "$lock"
  fi
  return 0
}

# The terminal the password is asked on — never stdin, which is the curl pipe this script comes from. It must open for
# reading and writing (a run from cron, CI or a pipe with no terminal has none). SOMA_INSTALL_TTY replaces /dev/tty
# (the installer's tests point it at a file, or at nothing).
# shellcheck disable=SC2094 # a terminal is read and written at once
tty_ok() { [ -n "$tty" ] && { : <"$tty" >>"$tty"; } 2>/dev/null; }
# shellcheck disable=SC2024,SC2094 # the redirections are the terminal sudo asks on, not files root writes
ask_sudo() { sudo -v <"$tty" >>"$tty" 2>&1; }
# Root rights: root itself; a sudo that runs without asking; else — given why ($1) and a terminal — sudo asks for the
# password once there, and the run goes on with the rights it cached (kept fresh while the run lasts). Without a
# reason it never asks (Node.js from the package manager is not worth a password: nodejs.org's needs no root).
pick_sudo() {
  if [ -n "$sudo_mode" ] && { [ "$sudo_mode" != none ] || [ -z "$\{1:-}" ] || [ -n "$sudo_asked" ]; }; then
    return 0
  fi
  if [ "$(id -u)" = 0 ]; then
    sudo_mode=root
  elif have sudo && sudo -n true </dev/null >/dev/null 2>&1; then
    sudo_mode=sudo
  elif [ -n "$\{1:-}" ] && have sudo && tty_ok; then
    sudo_asked=yes
    say "$1 needs administrator rights: sudo asks for your password once, on this terminal"
    if ask_sudo; then
      sudo_mode='tty'
      # Kept fresh while the run lasts (Homebrew's installer runs its own sudo -n for minutes).
      ( while sleep 50 && kill -0 "$$" 2>/dev/null; do sudo -n -v >/dev/null 2>&1 || exit 0; done ) </dev/null >/dev/null 2>&1 &
      sudo_keeper=$!
      disown "$sudo_keeper" 2>/dev/null || true # its end, at cleanup, is no news
    else
      sudo_mode=none
    fi
  else
    sudo_mode=none
  fi
}
# Before each step that needs root: the rights asked for at the terminal still hold, or are asked for again there.
refresh_sudo() {
  if [ "$sudo_mode" = tty ]; then
    sudo -n -v </dev/null >/dev/null 2>&1 || ask_sudo || die 'sudo no longer runs here: run the install line again'
  fi
}
as_root() {
  if [ "$sudo_mode" = root ]; then
    "$@" </dev/null
  else
    refresh_sudo
    sudo -n "$@" </dev/null
  fi
}

# --- 1. prerequisites: macOS ------------------------------------------------------------------------------------------
# brew on PATH, else where Homebrew puts it (a non-login shell over a remote login often lacks it on PATH).
# SOMA_INSTALL_BREW_PATHS replaces those places (the installer's tests point it away from the machine's own brew).
find_brew() {
  local b
  if have brew; then
    command -v brew
    return 0
  fi
  for b in $\{SOMA_INSTALL_BREW_PATHS-/opt/homebrew/bin/brew /usr/local/bin/brew}; do
    if [ -x "$b" ]; then
      printf '%s\n' "$b"
      return 0
    fi
  done
  return 1
}
# git on macOS: /usr/bin/git is a stub until the command line tools are in (Homebrew's installer puts them in).
git_works() { git --version </dev/null >/dev/null 2>&1; }

prereqs_mac() {
  local missing='' found
  if found="$(find_brew)"; then
    brew="$found"
  else
    pick_sudo 'installing Homebrew'
    if [ "$sudo_mode" = none ]; then
      blocked="Homebrew is not installed, and its installer needs an administrator — which this run could not get (no sudo without a password, and no terminal to ask for one on, or it was refused). Run this once in a terminal on this Mac (it asks for your password; your user must be an administrator):
  /bin/bash -c \"\$(curl -fsSL $BREW_INSTALL_URL)\"
then run the install line again."
      return 0
    fi
    say 'installing Homebrew (its official installer, non-interactive)'
    curl -fsSL "$BREW_INSTALL_URL" -o "$work/brew-install.sh" || die 'cannot download the Homebrew installer'
    refresh_sudo
    NONINTERACTIVE=1 /bin/bash "$work/brew-install.sh" </dev/null || die 'the Homebrew installer failed (see above)'
    hash -r
    brew="$(find_brew)" || die 'Homebrew was installed, but brew is not found'
  fi
  add_path "$(dirname "$brew")"
  git_works || missing="$missing git"
  have gh || missing="$missing gh"
  if [ -n "$missing" ]; then
    say "installing with Homebrew:$missing"
    # shellcheck disable=SC2086 # one word per package
    "$brew" install $missing </dev/null || die "brew install$missing failed"
    # bash remembers where it found git (the stub that did not run): forget it, so the new one is found.
    hash -r
    git_works || die 'git still does not run after brew install git'
    have gh || die 'gh is still missing after brew install gh'
  fi
}

# --- 1. prerequisites: Linux ------------------------------------------------------------------------------------------
detect_pm() {
  local c
  for c in apt-get dnf pacman; do
    if have "$c"; then
      pm="$c"
      return 0
    fi
  done
}
# The package that brings a program, on this package manager.
package_of() {
  case "$pm:$1" in
    *:bwrap) echo bubblewrap ;;
    pacman:gh) echo github-cli ;;
    apt-get:ps) echo procps ;;
    *:ps) echo procps-ng ;;
    dnf:perl) echo perl-interpreter ;;
    apt-get:crontab) echo cron ;;
    *:crontab) echo cronie ;;
    *) echo "$1" ;;
  esac
}
ca_ok() {
  [ -s /etc/ssl/certs/ca-certificates.crt ] || [ -s /etc/pki/tls/certs/ca-bundle.crt ] || [ -s /etc/ssl/cert.pem ]
}
# Whether the distro's own repositories have gh (asked without root rights).
gh_in_distro() {
  local candidate
  case "$pm" in
    apt-get)
      candidate="$(apt-cache policy gh 2>/dev/null </dev/null | awk '/Candidate:/ { print $2; exit }')"
      [ -n "$candidate" ] && [ "$candidate" != '(none)' ]
      ;;
    dnf) dnf -q info gh </dev/null >/dev/null 2>&1 ;;
    *) return 0 ;;
  esac
}
# The command a person with administrator rights runs for these packages — with the GitHub CLI repository set up
# first when gh is among them and the distro has none (review R1 of #1616), so run as printed it finishes the job.
install_line() {
  local repo='' first=''
  case "$1 " in
    *' gh '*) gh_in_distro || repo='yes' ;;
  esac
  # The repository is fetched with curl over https: on a minimal box those two go in first (review R2 of #1616).
  if [ -n "$repo" ]; then
    case "$1 " in
      *' curl '* | *' ca-certificates '*) first='yes' ;;
    esac
  fi
  case "$pm" in
    apt-get)
      if [ -n "$first" ]; then
        printf '%s' 'sudo apt-get update && sudo apt-get install -y curl ca-certificates && '
      fi
      if [ -n "$repo" ]; then
        printf '%s' "sudo mkdir -p -m 755 /etc/apt/keyrings && curl -fsSL $GH_APT_KEY_URL | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg >/dev/null && sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg && echo \"deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] $GH_APT_REPO stable main\" | sudo tee /etc/apt/sources.list.d/github-cli.list >/dev/null && "
      fi
      echo "sudo apt-get update && sudo apt-get install -y$1"
      ;;
    dnf)
      if [ -n "$first" ]; then
        printf '%s' 'sudo dnf install -y curl ca-certificates && '
      fi
      if [ -n "$repo" ]; then
        printf '%s' "sudo curl -fsSL -o /etc/yum.repos.d/gh-cli.repo $GH_RPM_REPO_URL && "
      fi
      echo "sudo dnf install -y$1"
      ;;
    pacman) echo "sudo pacman -S --needed --noconfirm$1" ;;
  esac
}
# Why an install did not go in, and what to do: pacman's database may be stale — the installer never upgrades the whole
# system by itself (review R1 of #1616).
pm_failed() {
  if [ "$pm" = pacman ]; then
    echo "pacman could not install$1: its package database may be out of date, and this installer does not upgrade the whole system by itself. An administrator runs, once: sudo pacman -Syu — then run the install line again."
  else
    echo "$pm could not install$1 (see above)"
  fi
}
pm_install() {
  case "$pm" in
    apt-get)
      if [ -z "$apt_updated" ]; then
        as_root env DEBIAN_FRONTEND=noninteractive apt-get update -q || return 1
        apt_updated=yes
      fi
      as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends "$@"
      ;;
    dnf) as_root dnf install -y "$@" ;;
    pacman) as_root pacman -S --needed --noconfirm "$@" ;;
  esac
}
# gh from the GitHub CLI's own repository, when the distro has no gh package.
gh_from_its_repo() {
  case "$pm" in
    apt-get)
      curl -fsSL "$GH_APT_KEY_URL" -o "$work/githubcli-archive-keyring.gpg" || return 1
      printf 'deb [arch=%s signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] %s stable main\n' \
        "$(dpkg --print-architecture)" "$GH_APT_REPO" > "$work/github-cli.list"
      as_root mkdir -p -m 755 /etc/apt/keyrings || return 1
      as_root install -m 644 "$work/githubcli-archive-keyring.gpg" /etc/apt/keyrings/githubcli-archive-keyring.gpg || return 1
      as_root install -m 644 "$work/github-cli.list" /etc/apt/sources.list.d/github-cli.list || return 1
      apt_updated=''
      pm_install gh
      ;;
    dnf)
      curl -fsSL "$GH_RPM_REPO_URL" -o "$work/gh-cli.repo" || return 1
      as_root install -m 644 "$work/gh-cli.repo" /etc/yum.repos.d/gh-cli.repo || return 1
      pm_install gh
      ;;
    *) return 1 ;;
  esac
}

prereqs_linux() {
  local program missing='' packages='' others='' gh_missing=''
  for program in git curl bwrap socat ps perl gh; do
    have "$program" || missing="$missing $program"
  done
  ca_ok || missing="$missing ca-certificates"
  # No systemd user manager (a container, a minimal system): the agent's service is then an @reboot crontab line.
  if ! have crontab && ! { have systemctl && systemctl --user show-environment </dev/null >/dev/null 2>&1; }; then
    missing="$missing crontab"
  fi
  if [ -z "$missing" ]; then
    return 0
  fi
  detect_pm
  if [ -z "$pm" ]; then
    blocked="missing:$missing — and this system has none of apt-get, dnf or pacman: install them with its package manager, then run the install line again."
    return 0
  fi
  for program in $missing; do
    packages="$packages $(package_of "$program")"
    if [ "$program" = gh ]; then
      gh_missing=yes
    else
      others="$others $(package_of "$program")"
    fi
  done
  pick_sudo "installing$packages"
  if [ "$sudo_mode" = none ]; then
    blocked="missing:$packages. Installing them needs administrator rights — which this run could not get (no sudo without a password, and no terminal to ask for one on, or it was refused). An administrator runs, once:
  $(install_line "$packages")
then run the install line again."
    return 0
  fi
  if [ -n "$others" ]; then
    say "installing with $pm:$others"
    # shellcheck disable=SC2086 # one word per package
    pm_install $others || die "$(pm_failed "$others")"
    hash -r
  fi
  if [ -n "$gh_missing" ]; then
    say "installing gh with $pm"
    if ! pm_install "$(package_of gh)"; then
      [ "$pm" != pacman ] || die "$(pm_failed " $(package_of gh)")"
      say "the distro has no gh package: adding the GitHub CLI repository ($GH_APT_REPO)"
      gh_from_its_repo || die 'could not install gh (see above)'
    fi
    hash -r
  fi
  for program in $missing; do
    if [ "$program" = ca-certificates ]; then
      ca_ok || die 'ca-certificates is still missing after the install'
    else
      have "$program" || die "$program is still missing after the install"
    fi
  done
}

# --- 3. Node.js 20 or newer ---------------------------------------------------------------------------------------------
# The major version of the package manager's nodejs (0 when it has none).
pm_node_major() {
  local v=''
  case "$pm" in
    apt-get) v="$(apt-cache policy nodejs 2>/dev/null </dev/null | awk '/Candidate:/ { print $2; exit }')" ;;
    dnf) v="$(dnf -q info nodejs 2>/dev/null </dev/null | awk -F': *' '/^Version/ { print $2; exit }')" ;;
    pacman) v="$(pacman -Si nodejs 2>/dev/null </dev/null | awk -F': *' '/^Version/ { print $2; exit }')" ;;
  esac
  v="$\{v#*:}"
  v="$\{v%%.*}"
  case "$v" in
    '' | *[!0-9]*) echo 0 ;;
    *) echo "$v" ;;
  esac
}
download_node() {
  say "no Node.js 20 or newer here: installing Node.js from nodejs.org into $\{agent_home}/node"
  curl -fsSL "$NODE_DIST/SHASUMS256.txt" -o "$work/SHASUMS256.txt" || die 'cannot download SHASUMS256.txt from nodejs.org'
  local line want file
  line="$(grep -E "  node-v[0-9]+[.][0-9]+[.][0-9]+-$\{node_os}-$\{node_arch}[.]tar[.]gz\$" "$work/SHASUMS256.txt" | head -n 1 || true)"
  [ -n "$line" ] || die "nodejs.org lists no $\{node_os}-$\{node_arch} release"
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
pick_node() {
  if have node && node_ok "$(command -v node)"; then
    node_bin="$(command -v node)"
    return 0
  fi
  if [ -x "$agent_home/node/bin/node" ] && node_ok "$agent_home/node/bin/node"; then
    node_bin="$agent_home/node/bin/node"
    return 0
  fi
  if [ -n "$brew" ]; then
    say 'installing Node.js with Homebrew'
    "$brew" install node </dev/null || warn 'brew install node failed'
    hash -r
  elif [ "$os" = linux ] && [ -z "$blocked" ]; then
    detect_pm
    pick_sudo ''
    if [ -n "$pm" ] && [ "$sudo_mode" != none ] && [ "$(pm_node_major)" -ge 20 ]; then
      say "installing Node.js with $pm"
      pm_install nodejs || warn "$pm could not install nodejs"
      hash -r
    fi
  fi
  if have node && node_ok "$(command -v node)"; then
    node_bin="$(command -v node)"
    return 0
  fi
  download_node
}

# --- 4–5. what the agent says --------------------------------------------------------------------------------------------
# status --json from the checked download: registration, the service, the running agent, and the home as the agent
# judges it (review R1 of #1616).
read_status() { status_json="$("$node_bin" "$agent_run" status --json </dev/null 2>"$work/status.err")"; }
# The home is the agent's own, with no path of the agent's linking out of it.
home_is_agents() {
  case "$status_json" in
    *'"homeProblem"'*) return 1 ;;
    *'"homeKind": "agent"'*) return 0 ;;
  esac
  return 1
}
home_why() {
  local why
  why="$(printf '%s\n' "$status_json" | sed -n 's/^ *"homeProblem": "\(.*\)",\{0,1\}$/\1/p')"
  [ -n "$why" ] || why="$(printf '%s\n' "$status_json" | sed -n 's/^ *"homeKind": "\(.*\)",\{0,1\}$/\1/p')"
  printf '%s' "$\{why:-the agent could not say}"
}
home_missing_or_empty() {
  if [ ! -e "$agent_home" ] && [ ! -L "$agent_home" ]; then
    return 0
  fi
  [ -d "$agent_home" ] && [ ! -L "$agent_home" ] && [ -z "$(ls -A "$agent_home" 2>/dev/null)" ]
}
# Complete (review R1 and R2 of #1616): this bundle on disk; the service defined to run it (the agent reads its plist,
# unit or @reboot line as the manager does), started by its manager on its own (systemd: enabled), loaded exactly once
# (two launchd copies after a remote-login install and a desktop login are not complete), and its running agent
# started from this very bundle — not merely "something runs".
complete() {
  [ -f "$agent_js" ] && [ "$(sha256_of "$agent_js")" = "$AGENT_SHA256" ] || return 1
  case "$status_json" in *'"installed": true'*) ;; *) return 1 ;; esac
  case "$status_json" in *'"loaded": true'*) ;; *) return 1 ;; esac
  case "$status_json" in *'"copies": 1,'*) ;; *) return 1 ;; esac
  case "$status_json" in *'"enabled": true'*) ;; *) return 1 ;; esac
  case "$status_json" in *'"runsAgent": true'*) ;; *) return 1 ;; esac
  case "$status_json" in *'"running": true'*) ;; *) return 1 ;; esac
  case "$status_json" in *"\"bundleSha256\": \"$AGENT_SHA256\""*) ;; *) return 1 ;; esac
}
# Nothing is written through a link (review R2 of #1616): bin/, node/ and the agent file must be the home's own — a link
# out of the home would have the update move, replace or delete what it points to.
require_own_paths() {
  local p
  for p in "$agent_home/bin" "$agent_home/node" "$agent_js"; do
    if [ -L "$p" ]; then
      die "$p is a link: the installer writes only into the agent home's own folders and files; nothing was changed"
    fi
  done
  if [ -e "$agent_home/bin" ] && [ ! -d "$agent_home/bin" ]; then
    die "$agent_home/bin is not a folder: nothing was changed"
  fi
}

# --- 6. into place ------------------------------------------------------------------------------------------------------
place_home() {
  make_dir "$agent_home"
  if [ -n "$made_home" ]; then
    chmod 700 "$agent_home"
  fi
}
# A Node.js just downloaded: a copy beside its place, then one rename. What was there is set aside until the step ends.
place_node() {
  place_home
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
  fresh_node=''
}
place_agent() {
  place_home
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
}

# --- 7. the service -----------------------------------------------------------------------------------------------------
# What install-service may change, kept so a failure puts it back; and whether a soma-agent service ran before.
remember_service() {
  local uid
  uid="$(id -u)"
  if [ "$os" = mac ]; then
    if [ -f "$plist" ]; then
      cp -p "$plist" "$work/plist-before"
    fi
    if launchctl print "gui/$uid/$SERVICE_LABEL" >/dev/null 2>&1; then
      was_loaded="gui/$uid"
    elif launchctl print "user/$uid/$SERVICE_LABEL" >/dev/null 2>&1; then
      was_loaded="user/$uid"
    fi
    return 0
  fi
  if [ -f "$unit" ]; then
    cp -p "$unit" "$work/unit-before"
  fi
  # The agent's own crontab line(s) only, when the crontab can be read; and whether a cron-run agent runs now.
  if have crontab && read_crontab "$work/crontab-before"; then
    cron_read='yes'
    grep -F -- "$CRON_MARKER" "$work/crontab-before" > "$work/cron-own-before" || true
  fi
  if cron_agent_pid >/dev/null; then
    cron_was_running='yes'
  fi
  if have systemctl && systemctl --user is-active --quiet "$SYSTEMD_UNIT" >/dev/null 2>&1; then
    was_loaded=yes
  fi
}

main() {
  # The token from the environment, out of it at once: nothing the installer runs sees it but register.
  token="$\{SOMA_AGENT_TOKEN:-}"
  unset SOMA_AGENT_TOKEN
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --token)
        [ "$#" -ge 2 ] || die '--token needs a value'
        token="$2"
        warn "--token on the command line shows in ps to every user of this machine; the line agent install gives now passes it as SOMA_AGENT_TOKEN"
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

  # --- 0. this machine ---
  local os_name machine
  os_name="$(uname -s)"
  case "$os_name" in
    Darwin) os=mac; here='this Mac'; node_os=darwin ;;
    Linux) os=linux; here='this machine'; node_os=linux ;;
    *) die "macOS and Linux are supported; this machine runs $\{os_name}" ;;
  esac
  machine="$(uname -m)"
  case "$machine" in
    arm64 | aarch64) node_arch='arm64' ;;
    x86_64 | amd64) node_arch='x64' ;;
    *) die "unsupported processor: $\{machine}" ;;
  esac

  agent_home="$\{SOMA_AGENT_HOME:-$HOME/.soma-agent}"
  lock="$\{agent_home}.install-lock"
  agent_js="$agent_home/bin/soma-agent.mjs"
  plist="$HOME/Library/LaunchAgents/$\{SERVICE_LABEL}.plist"
  # The user's systemd units: under the user manager's XDG_CONFIG_HOME, else this shell's, else ~/.config — as the
  # agent places them (review R2 of #1616).
  local config_home=''
  if [ "$os" = linux ] && have systemctl; then
    config_home="$(systemctl --user show-environment 2>/dev/null </dev/null | sed -n 's/^XDG_CONFIG_HOME=//p' || true)"
  fi
  case "$config_home" in
    /*) ;;
    *) config_home="$\{XDG_CONFIG_HOME:-}" ;;
  esac
  case "$config_home" in
    /*) ;;
    *) config_home="$HOME/.config" ;;
  esac
  unit="$config_home/systemd/user/$\{SYSTEMD_UNIT}"
  work_root="$HOME/soma-work"   # the agent's default work root (register makes it when it is missing)
  umask 077
  if [ -z "$token" ] && [ ! -e "$agent_home/credentials.json" ]; then
    die 'usage: curl -fsSL '"$MAIN_URL"'/agent/install.sh | SOMA_AGENT_TOKEN='"'<registration token>'"' bash [-s -- --name <name>]'
  fi

  trap cleanup EXIT
  # One installer at a time per agent home: a second one's cleanup must never undo the first. A lock whose
  # installer is gone (its pid no longer runs) is taken over.
  take_lock() { mkdir "$lock" 2>/dev/null && printf '%s\n' "$$" > "$lock/pid"; }
  if ! take_lock; then
    local holder
    holder="$(cat "$lock/pid" 2>/dev/null || true)"
    if [ -z "$holder" ] || kill -0 "$holder" 2>/dev/null; then
      die "another installation is running here ($\{lock}); wait for it to finish, or remove that folder if none is"
    fi
    rm -rf "$lock"
    take_lock || die 'another installation is starting here; try again'
  fi
  locked='yes'
  if [ ! -e "$agent_home" ] && [ ! -L "$agent_home" ]; then
    made_home='yes'
  fi
  work="$(mktemp -d "$\{TMPDIR:-/tmp}/soma-agent-install.XXXXXX")"
  : > "$work/made"
  # Before anything runs or is spent (review R3 of #1616): a bin/, node/ or agent file that links out of the home stops
  # the run here — no prerequisite installed, no node/ binary run, no token spent.
  require_own_paths

  # --- 1. prerequisites ---
  if [ "$os" = mac ]; then
    prereqs_mac
  else
    prereqs_linux
  fi

  # Without curl nothing more can be fetched: what is missing, and the command, now.
  if [ -n "$blocked" ] && ! have curl; then
    die "$blocked"
  fi

  # --- 2. the agent, checked against the hash this script was served with ---
  curl -fsSL "$MAIN_URL/agent/bundle/$AGENT_SHA256.mjs" -o "$work/soma-agent.mjs" || die "cannot download the agent from $\{MAIN_URL}"
  local got
  got="$(sha256_of "$work/soma-agent.mjs")"
  [ "$got" = "$AGENT_SHA256" ] || die "the agent from $\{MAIN_URL} does not match its sha256 (expected $\{AGENT_SHA256}, got $\{got}); nothing was installed"
  agent_run="$work/soma-agent.mjs"

  # --- 3. Node.js 20 or newer ---
  pick_node

  # Missing prerequisites that need administrator rights: what needs none is kept, and the run stops before registering.
  # A Node.js just downloaded goes in the agent home only where nothing of anyone's is replaced: the default home while
  # it is missing or empty, or a home the agent itself judges its own (review R1 of #1616 — an owned.json file alone is
  # not that judgement).
  if [ -n "$blocked" ]; then
    if [ -n "$fresh_node" ]; then
      if [ "$agent_home" = "$HOME/.soma-agent" ] && home_missing_or_empty; then
        place_node
        commit
      elif [ -e "$agent_home" ] && [ ! -L "$agent_home/node" ] && read_status && home_is_agents; then
        place_node
        commit
      fi
    fi
    die "$blocked"
  fi

  # --- 4. registration: skipped when the agent says this machine is registered ---
  local was_registered=''
  if [ -e "$agent_home/credentials.json" ]; then
    read_status ||
      die "$here has $\{agent_home}/credentials.json, but the agent cannot read it ($(head -c 400 "$work/status.err")): fix or remove it (node $\{agent_js} uninstall), then run the install line again"
    case "$status_json" in
      *'"registered": true'*) registered='yes' was_registered='yes' ;;
    esac
  fi
  if [ -n "$registered" ]; then
    home_is_agents || die "$agent_home is not the agent's own ($(home_why)): nothing in it was changed"
    if [ -n "$token" ]; then
      say "$here is registered already: registration skipped (the token was not used)"
    else
      say "$here is registered already: registration skipped"
    fi
  else
    [ -n "$token" ] || die 'this machine is not registered: the install line needs SOMA_AGENT_TOKEN=<registration token>'
    # In register's environment only, for that call (never an argument).
    export SOMA_AGENT_TOKEN="$token"
    if [ -n "$name" ]; then
      run_agent register --url "$MAIN_URL" --name "$name" || die 'registration failed'
    else
      run_agent register --url "$MAIN_URL" || die 'registration failed'
    fi
    unset SOMA_AGENT_TOKEN
    registered='yes'
    commit
  fi

  # --- 5. nothing to do on a machine that is complete ---
  if [ -n "$was_registered" ] && [ -z "$fresh_node" ] && complete; then
    finished='yes'
    say "already installed, service running: $here is a soma-work node and nothing was changed"
    return 0
  fi

  # --- 6. into place ---
  # Nothing already in the home is replaced unless the agent judges the home its own (a registration just made claimed
  # it; still asked, as the home may have changed meanwhile).
  if { [ -e "$agent_js" ] || [ -L "$agent_js" ] || [ -e "$agent_home/node" ] || [ -L "$agent_home/node" ]; } &&
    [ -z "$was_registered" ]; then
    read_status || die "the agent cannot read $agent_home ($(head -c 400 "$work/status.err")): nothing in it was changed"
    home_is_agents || die "$agent_home is not the agent's own ($(home_why)): nothing in it was changed"
  fi
  require_own_paths
  if [ -n "$fresh_node" ]; then
    place_node
  fi
  place_agent
  commit

  # --- 7. the service ---
  remember_service
  service_tried='yes'
  run_agent install-service || die 'could not start the agent service (see above)'
  finished='yes'
  say "done: $here is a soma-work node; it shows as online in the dashboard settings (노드) in a few seconds"
}

main "$@"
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
