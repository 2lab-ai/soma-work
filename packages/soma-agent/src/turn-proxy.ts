/**
 * The node's end of a turn's LLM and git paths (#1531, .prd/42 §1 · §2 · §5, R7 · R8): one HTTP server on 127.0.0.1
 * for the agent's life, which the turns' CLIs reach with their turn token.
 *
 *   LLM   the CLI's `ANTHROPIC_BASE_URL` is this server and its `ANTHROPIC_API_KEY` the turn token. A request carrying a
 *         live turn's token goes to the main side over that turn's data connection as `api` frames (`ch: 'api'`, C11);
 *         the main side checks the token, the path and the model, attaches its own credential and answers. Nothing is
 *         decided here but which turn the request belongs to — an unknown token gets 401 and nothing is sent.
 *   git   the CLI's env points git's credential helper at `proxy-bin/git-credential-soma`, which posts git's request
 *         (and the turn token, read from its env) to `/git-credential`; that becomes an `rpc` call on the same
 *         connection, and the main side's answer — a GitHub token for the session's repository — goes back to git on
 *         the helper's stdout. `proxy-bin/gh` gets the same token the same way and runs the real gh with it in its
 *         environment. The token is never written to this node's disk or log.
 *   MCP   (#1532) a relayed MCP server is `soma-agent mcp-relay <relayId>` (the `soma-agent` in `proxy-bin`, this
 *         agent's own program): it posts each JSON-RPC message to `/mcp-relay/<relayId>` with the turn token, which
 *         becomes an `mcp` frame on the turn's connection; the main side's answer is the response body.
 *   files (#1532) the main side's `rpc` `file-read` calls on the turn's connection are answered from the turn's
 *         folder only (`turn-files.ts`).
 *   facts (#1534) the main side's `rpc` `path-facts` calls are answered with what this machine's file system says
 *         about the paths asked (`path-facts.ts`) — the main side's write boundary and secret paths judge them.
 *   procs (RN-6, #1537) the main side's `rpc` `processes` and `process-control` calls are answered by the turn's own
 *         process host (`turn-processes.ts`): its CLI's tree, and a pause or resume of one process of it.
 *
 * Bound to 127.0.0.1 only: no other machine reaches it. Another program of the node's owner could — the node is the
 * owner's machine (ADR 0004 R3); what keeps the main side safe is the main side's own checks.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  API_METHODS,
  type ApiMethod,
  fromWireData,
  MAX_API_HEADERS,
  MAX_FRAME_DATA_BYTES,
  MAX_MCP_MESSAGE,
  type McpResponseFrame,
  RELAY_ID,
  type RpcCallFrame,
  type RpcFrame,
  type TurnChannelFrame,
  toWireData,
} from '@soma/remote-node/frames';
import { MCP_RELAY_ROUTE } from './mcp-relay';
import { answerPathFacts } from './path-facts';
import { type AgentHome, TURN_BIN_DIR } from './paths';
import { pinHeldTurnFolder, pinTurnFolder, readTurnFile, releaseTurnFolder, type TurnFolder } from './turn-files';

export const TURN_PROXY_HOST = '127.0.0.1';
/** The folder (in the agent's run folder) with the git credential helper and the gh wrapper (`paths.ts`). */
export { TURN_BIN_DIR };
export const GIT_HELPER_NAME = 'git-credential-soma';
/** The most a request body may hold here (the main side holds it to the same bound). */
export const MAX_TURN_REQUEST_BYTES = 32 * 1024 * 1024;
const MAX_GIT_REQUEST_BYTES = 16 * 1024;
/** How long a git credential request waits for the main side (ms). */
const RPC_TIMEOUT_MS = 60_000;
/** Headers that belong to this hop only. */
const HOP_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'content-length',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'proxy-authorization',
  'proxy-connection',
  'expect',
]);
const GIT_FIELDS = ['protocol', 'host', 'path'] as const;
/** The program a turn's CLI starts for a relayed MCP server (`soma-agent mcp-relay <relayId>`, #1532). */
export const RELAY_PROGRAM = 'soma-agent';

const GIT_HELPER = `#!/bin/sh
# soma-agent git credential helper (#1531): git asks it for a credential; it asks the agent's loopback turn proxy, which
# asks the main host over this turn's connection. The answer goes to git on stdout, nowhere else. The turn token is
# read from the env and written into the request body by the shell itself (printf is a builtin): never an argument.
# #1646 — a refusal goes to git's stderr in the main host's words (control characters dropped): the turn sees why it
# has no credential (a card with no repository, another repository), not git's "could not read Username".
[ "$1" = get ] || { cat > /dev/null; exit 0; }
[ -n "$SOMA_AGENT_TURN_URL" ] && [ -n "$SOMA_AGENT_TURN_TOKEN" ] || exit 1
answer=$({ printf 'token=%s\\n' "$SOMA_AGENT_TURN_TOKEN"; cat; } |
  curl --silent --max-time 90 --noproxy '*' -H 'content-type: text/plain' --data-binary @- \\
    --write-out '\\n%{http_code}' "$SOMA_AGENT_TURN_URL/git-credential") || {
  echo 'soma-agent: the node could not ask the main host for a git credential' >&2
  exit 1
}
status=$(printf '%s\\n' "$answer" | sed -n '$p')
body=$(printf '%s\\n' "$answer" | sed '$d')
[ "$status" = 200 ] && { printf '%s\\n' "$body"; exit 0; }
[ -n "$body" ] || body="the main host gave no git credential (HTTP $status)"
printf 'soma-agent: %s\\n' "$body" | tr -d '\\000-\\011\\013-\\037\\177' >&2
exit 1
`;

const GH_WRAPPER = `#!/bin/sh
# soma-agent gh wrapper (#1531): gh gets this turn's GitHub token — the one the git credential helper hands out, for the
# session's repository — in its environment only, then the real gh runs.
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P) || exit 1
real=
old_ifs=$IFS
IFS=:
for dir in $PATH; do
  [ -n "$dir" ] || continue
  resolved=$(CDPATH= cd -- "$dir" 2>/dev/null && pwd -P) || continue
  [ "$resolved" = "$here" ] && continue
  if [ -x "$dir/gh" ] && [ ! -d "$dir/gh" ]; then real="$dir/gh"; break; fi
done
IFS=$old_ifs
[ -n "$real" ] || { echo "soma-agent: gh is not installed on this node" >&2; exit 127; }
token=$(printf 'protocol=https\\nhost=github.com\\n\\n' | "$here/${GIT_HELPER_NAME}" get | sed -n 's/^password=//p')
[ -n "$token" ] || { echo "soma-agent: the main host gave this turn no GitHub token" >&2; exit 1; }
GH_TOKEN=$token
export GH_TOKEN
exec "$real" "$@"
`;

/**
 * #1647 — the turn's `git` (first on the CLI's PATH, as `gh` is): `git clone` keeps the clone's git folder inside the
 * clone, as `<clone>/.git-dir-<random>` (`--separate-git-dir`; the clone's `.git` is a file naming it, and the git
 * folder's own `info/exclude` keeps it out of the clone's status). Every other command is git's own. The Claude Code
 * CLI's sandbox refuses every write to a `.git/config` or under a `.git/hooks` below its working folder — the card's
 * folder, a node card's only write root — and no setting of the pinned CLI lifts it, so a plain clone there failed
 * (`could not lock config file …/.git/config: Operation not permitted`).
 *
 * Review round 1 of #1648 — the wrapper makes nothing before git checks the destination (git makes the git folder
 * itself, after it found the destination empty: `git clone <url> .` works, and again after a failed clone); it follows
 * git's own global options before `clone` (`-C <path>`, `-c <name>=<value>`, the plain flags) so those clones are
 * wrapped too; and the git folder inside the clone means a clone inside another repository adds only the child folder
 * to the parent's status, as any nested clone does. What it does not understand — another global option (`--git-dir`
 * …), a short option with its value attached, a third operand, a name it cannot tell the destination from — and a
 * clone with `--bare`, `--mirror` or its own `--separate-git-dir` is left to git as given. It writes no git setting
 * anywhere (no global config, no `safe.directory`): only the new clone's `info/exclude`, the git folder's `.git`, the
 * clone's `.git` (made relative, Y5) and — when git wrote one — the git folder's `core.worktree` (made relative).
 *
 * Review round 2 of #1648 (X1) — the git folder sits in the clone's work tree, so to git it was an ignored folder:
 * `git clean -fdx` / `-fdX` and `git stash --all` deleted it (the repository and its unpushed commits) and `git add -f
 * .` staged its files. Whenever git kept it (a clone, and one whose checkout failed) the wrapper writes
 * `<git folder>/.git` = `gitdir: .`: git then sees a repository of its own there, which cleaning and stashing leave
 * and `add -f` records as one gitlink entry, never its files. A folder outside the work tree is not always there
 * inside the card's one write root (`git clone <url> .` in the card's folder), so the git folder stays inside.
 *
 * Review round 3 of #1648 (Y1) — the marker and the exclude line are checked after they are written: a git folder
 * left unmarked (a full disk, a folder it cannot write) is one the next `git clean -fdx` deletes, so the clone then
 * fails (non-zero, a line on stderr that says why and what to do) whatever git answered.
 *
 * Review round 3 of #1648 (Y5) — git writes the clone's `.git` with the git folder's absolute path: renaming the clone
 * broke it, and a copy used the original's index and refs. The wrapper rewrites it relative to the clone
 * (`gitdir: .git-dir-<random>` — git reads a relative `gitdir:` from the `.git` file's folder), and makes a
 * `core.worktree` git wrote for the git folder (the clone, by absolute path) relative too (`..`).
 */
export const GIT_WRAPPER = `#!/bin/sh
# soma-agent git wrapper (#1647): a clone keeps its git folder inside the clone as .git-dir-<random>; everything else
# is git's own.
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P) || exit 1
real=
old_ifs=$IFS
IFS=:
for dir in $PATH; do
  [ -n "$dir" ] || continue
  resolved=$(CDPATH= cd -- "$dir" 2>/dev/null && pwd -P) || continue
  [ "$resolved" = "$here" ] && continue
  if [ -x "$dir/git" ] && [ ! -d "$dir/git" ]; then real="$dir/git"; break; fi
done
IFS=$old_ifs
[ -n "$real" ] || { echo "soma-agent: git is not installed on this node" >&2; exit 127; }
# git's global options before the subcommand: -C and -c are followed, plain flags pass; anything else is git's own.
base=$PWD
at=0
expect=
sub=
for arg in "$@"; do
  at=$((at + 1))
  if [ -n "$expect" ]; then
    if [ "$expect" = C ] && [ -n "$arg" ]; then
      case $arg in /*) base=$arg ;; *) base=$base/$arg ;; esac
    fi
    expect=
    continue
  fi
  case $arg in
    -C | -c) expect=\${arg#-} ;;
    -p | --paginate | -P | --no-pager | --no-replace-objects | --no-lazy-fetch | --no-optional-locks | --no-advice | \\
      --literal-pathspecs | --glob-pathspecs | --noglob-pathspecs | --icase-pathspecs) ;;
    clone) sub=clone; break ;;
    *) break ;;
  esac
done
[ "$sub" = clone ] || exec "$real" "$@"
# clone's own options and operands: <repository> [<directory>].
i=0
expect=
operands=0
dashdash=
repo=
dest=
for arg in "$@"; do
  i=$((i + 1))
  [ "$i" -gt "$at" ] || continue
  if [ -n "$expect" ]; then expect=; continue; fi
  if [ -z "$dashdash" ]; then
    case $arg in
      --) dashdash=1; continue ;;
      --bare | --mirror | --separate-git-dir | --separate-git-dir=*) exec "$real" "$@" ;;
      -o | -b | -u | -c | -j | --origin | --branch | --upload-pack | --reference | --reference-if-able | --depth | \\
        --shallow-since | --shallow-exclude | --config | --jobs | --template | --server-option | --filter | \\
        --bundle-uri | --ref-format | --revision) expect=1; continue ;;
      --*) continue ;;
      -*[!qvlns]*) exec "$real" "$@" ;;
      -?*) continue ;;
    esac
  fi
  operands=$((operands + 1))
  case $operands in 1) repo=$arg ;; 2) dest=$arg ;; *) exec "$real" "$@" ;; esac
done
[ -z "$expect" ] && [ -n "$repo" ] || exec "$real" "$@"
named=
if [ -z "$dest" ]; then
  # git's own name for it (the last part of the repository, without a trailing .git), given to git as the directory.
  dest=\${repo%/}
  dest=\${dest%/.git}
  dest=\${dest%.git}
  dest=\${dest%/}
  dest=\${dest##*/}
  dest=\${dest##*:}
  case $dest in '' | . | .. | *[!A-Za-z0-9._-]*) exec "$real" "$@" ;; esac
  named=1
fi
case $dest in /*) target=$dest ;; *) target=$base/$dest ;; esac
rand=$(od -An -N6 -tx1 /dev/urandom 2>/dev/null | tr -d ' \\n')
[ -n "$rand" ] || rand=$$
store=.git-dir-$rand
# The same arguments, with the git folder named right after clone (and the directory last when git would name it).
count=$#
i=0
for arg in "$@"; do
  i=$((i + 1))
  set -- "$@" "$arg"
  [ "$i" -eq "$at" ] && set -- "$@" "--separate-git-dir=$target/$store"
done
shift "$count"
# Review round 2 of #1648 (X4) — after "--" (unless the clone has one already), so a name that starts with "-" is
# git's directory, not an option.
if [ -n "$named" ]; then
  if [ -n "$dashdash" ]; then set -- "$@" "$dest"; else set -- "$@" -- "$dest"; fi
fi
"$real" "$@"
code=$?
# Whenever git kept the git folder (a clone, or one whose checkout failed): out of the clone's status, and a
# repository of its own to the clone (its .git names itself), so clean -fdx/-fdX, stash --all and add -f leave it.
# Review round 3 of #1648 (Y1): checked, not only written: a git folder left unmarked (a full disk) is one the next
# git clean -fdx deletes, so the clone fails then.
if [ -d "$target/$store" ]; then
  mkdir -p "$target/$store/info" 2>/dev/null && printf '/%s/\\n' "$store" 2>/dev/null >> "$target/$store/info/exclude"
  [ -e "$target/$store/.git" ] || printf 'gitdir: .\\n' 2>/dev/null > "$target/$store/.git"
  if [ "$(cat "$target/$store/.git" 2>/dev/null)" != 'gitdir: .' ] ||
    ! grep -qxF "/$store/" "$target/$store/info/exclude" 2>/dev/null; then
    echo "soma-agent: the clone's git folder $store (in $target) could not be marked as a repository of its own" \\
      "(its .git and info/exclude): git clean -fdx in the clone would delete it, so the clone failed:" \\
      "remove $target and clone again" >&2
    [ "$code" -ne 0 ] || code=1
  fi
fi
# Review round 3 of #1648 (Y5): git wrote the clone's .git with the git folder's absolute path; it names it relative
# to the clone instead, so a renamed clone keeps working and a copy uses its own git folder. A work tree git wrote for
# the git folder (core.worktree, the clone) is made relative too. Review round 4: either rewrite failing fails the clone.
if [ -d "$target/$store" ] && [ -f "$target/.git" ]; then
  clone_real=$(CDPATH= cd -- "$target" 2>/dev/null && pwd -P)
  pointer=$(sed -n '1s/^gitdir: //p' "$target/.git" 2>/dev/null)
  pointer_at=
  case $pointer in */"$store") pointer_at=$(CDPATH= cd -- "\${pointer%/*}" 2>/dev/null && pwd -P) ;; esac
  if [ -n "$clone_real" ] && [ "$pointer_at" = "$clone_real" ]; then
    if printf 'gitdir: %s\\n' "$store" 2>/dev/null > "$target/.git.soma-$rand" &&
      mv -f "$target/.git.soma-$rand" "$target/.git" 2>/dev/null; then :; else
      rm -f "$target/.git.soma-$rand" 2>/dev/null
      echo "soma-agent: the clone's .git could not be rewritten to name its git folder relative to the clone (a full" \\
        "disk?): a copy of the clone would use this clone's index and refs, so the clone failed:" \\
        "remove $target and clone again" >&2
      [ "$code" -ne 0 ] || code=1
    fi
  fi
  worktree=$("$real" config --file "$target/$store/config" --get core.worktree 2>/dev/null)
  case $worktree in
    /*)
      if [ "$(CDPATH= cd -- "$worktree" 2>/dev/null && pwd -P)" = "$clone_real" ]; then
        # Review round 4 of #1648 — a work tree left absolute ties a copy of the clone to this one: the clone fails.
        if ! "$real" config --file "$target/$store/config" core.worktree .. 2>/dev/null; then
          echo "soma-agent: the git folder's core.worktree could not be made relative to the clone (a full disk?):" \\
            "a copy of the clone would work on this clone's files, so the clone failed: remove $target and clone" \\
            "again" >&2
          [ "$code" -ne 0 ] || code=1
        fi
      fi
      ;;
  esac
fi
exit "$code"
`;

/** RN-10b (G5) — the frames of one LLM exchange this side sends (an `abort` stays: it is how the main side learns). */
const API_EXCHANGE_FRAMES: readonly string[] = ['request', 'body', 'end'];

/** A turn's data connection, as the proxy uses it: frames to the main side. */
export interface TurnLink {
  /** Send a frame of the turn's `api` or `rpc` channel; false when the connection is closed. */
  send(frame: TurnChannelFrame): boolean;
  readonly isClosed: boolean;
  /**
   * RN-10b (review round 1 of #1679, G5 · G6) — withdraw what was sent of one exchange and the main side has not taken
   * (a resumable turn link; absent on a plain connection): a client that gave up, a call that timed out, never runs
   * there after a reconnect.
   */
  withdraw?(ch: string, id: number, types: readonly string[]): number;
}

/** The `soma-agent` a turn's CLI finds first on its PATH: this agent's own program (#1532). */
function selfWrapper(command: readonly string[]): string {
  return `#!/bin/sh
# soma-agent (#1532): a turn's CLI starts \`soma-agent mcp-relay <relayId>\` for an MCP server the main host keeps; this
# runs the node agent's own program for it.
exec ${command.map(shellQuote).join(' ')} "$@"
`;
}

/** One turn served by the proxy. */
export interface TurnHandle {
  /** A frame the main side sent on the turn's connection (an answer to an `api` exchange or an `rpc` call). */
  deliver(frame: TurnChannelFrame): void;
  /**
   * The env the turn's CLI gets on top of `base`: the proxy as its LLM, the turn token, git's helper, gh's wrapper — and
   * `undefined` for what of `base` it must not inherit ({@link isNodeOwnLlmKey}: the node's own LLM provider and
   * credentials), which the executor then leaves out.
   */
  env(base: Readonly<Record<string, string>>): Record<string, string | undefined>;
  /** The turn is over: its token opens nothing any more, and its open requests fail. Safe to call again. */
  end(): void;
}

export interface TurnProxy {
  readonly url: string;
  readonly port: number;
  /** The address the server is bound to (always {@link TURN_PROXY_HOST}). */
  readonly address: string;
  /**
   * Serve a turn: its token, its connection, (#1532) its folder — the only one the file bridge reads from — and (RN-6)
   * its process host, which answers the main side's process calls about that turn's tree only.
   */
  addTurn(token: string, link: TurnLink, scope?: TurnScope): TurnHandle;
  close(): Promise<void>;
}

/** RN-6 — what answers the main side's `processes` and `process-control` calls for one turn (`turn-processes.ts`). */
export interface TurnProcessAnswer {
  answer(method: string, params: Readonly<Record<string, string>>): Promise<Record<string, string>>;
}

/** What a turn is served with besides its token and connection. */
export interface TurnScope {
  readonly workDir: string;
  /** RN-9 (review K3) — a checkout turn's folder, held open since its check: the bridge pins it, not its path again. */
  readonly folderFd?: number;
  readonly processes?: TurnProcessAnswer;
}

interface Exchange {
  readonly res: http.ServerResponse;
}

interface PendingCall {
  readonly resolve: (frame: RpcFrame) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface Turn {
  readonly token: string;
  readonly link: TurnLink;
  /** The turn's folder, held open from the turn's start (#1532) — none: the file bridge reads nothing for it. */
  readonly folder?: TurnFolder;
  /** RN-6 — the turn's process host; none: the main side's process calls fail. */
  readonly processes?: TurnProcessAnswer;
  nextId: number;
  readonly exchanges: Map<number, Exchange>;
  readonly calls: Map<number, PendingCall>;
  /** Relayed MCP messages waiting for the main side's answer (#1532); undefined: the turn ended first. */
  readonly relayed: Map<number, (frame: McpResponseFrame | undefined) => void>;
  ended: boolean;
}

/** The Claude Code provider selectors: each makes the CLI call that provider, not `ANTHROPIC_BASE_URL`. */
const PROVIDER_SELECTOR =
  /^CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY|GATEWAY|MANTLE|ANTHROPIC_AWS|ANTHROPIC_GOOGLE_CLOUD)$/;

/**
 * Whether `key` of the node's own env is part of its own LLM — a provider selector, an `ANTHROPIC_*` setting or
 * credential, its OAuth token — which a token-bearing turn does not inherit: its LLM is the proxy, nothing else.
 */
export function isNodeOwnLlmKey(key: string): boolean {
  return PROVIDER_SELECTOR.test(key) || key.startsWith('ANTHROPIC_') || key === 'CLAUDE_CODE_OAUTH_TOKEN';
}

/** The turn token a request presents: `x-api-key`, or `authorization: Bearer …`. */
function presentedTokens(req: http.IncomingMessage): string[] {
  const out: string[] = [];
  const key = req.headers['x-api-key'];
  if (typeof key === 'string') out.push(key);
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) out.push(auth.slice('Bearer '.length));
  return out;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function writeExecutable(file: string, text: string): void {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text, { mode: 0o700 });
  fs.chmodSync(temp, 0o700);
  fs.renameSync(temp, file);
}

function plain(res: http.ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(`${message}\n`);
}

function apiError(res: http.ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message } }));
}

/** Whether `url` is well-formed percent-encoding (a malformed escape makes `decodeURIComponent` throw). */
function wellFormedUrl(url: string): boolean {
  try {
    decodeURIComponent(url);
    return true;
  } catch {
    return false;
  }
}

export async function startTurnProxy(options: {
  readonly runDir: string;
  readonly log?: (line: string) => void;
  /** #1532 — this agent's own program (`[node, script]`), run by `proxy-bin/soma-agent` for a relayed MCP server. */
  readonly selfCommand?: readonly string[];
  /** #1534 — the home directory the turns' CLIs expand `~` with (their env's HOME), for `path-facts` (default: this process's). */
  readonly home?: string;
  /** Review round 1 of #1564 — this agent's own home (its key), for `path-facts`: the main side keeps turns out of it. */
  readonly agentHome?: AgentHome;
}): Promise<TurnProxy> {
  const log = options.log ?? (() => undefined);
  /**
   * #1532 — a request handler's own failure ends that request (a 500, or the connection if the answer had begun),
   * never the agent: an exception out of a request listener, an event listener or a promise callback is the process's,
   * and the agent has no handler for it — every turn on the node would end with it.
   */
  const failed = (res: http.ServerResponse, error: unknown): void => {
    log(`turn proxy: a request failed: ${(error as Error)?.message ?? String(error)}`);
    if (res.headersSent || res.writableEnded) {
      res.destroy();
      return;
    }
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('the turn proxy could not handle the request\n');
  };
  /** `listener`, which cannot throw past the request it serves. */
  const guarded =
    <A extends unknown[]>(res: http.ServerResponse, listener: (...args: A) => void) =>
    (...args: A): void => {
      try {
        listener(...args);
      } catch (error) {
        failed(res, error);
      }
    };
  const binDir = path.join(options.runDir, TURN_BIN_DIR);
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const helperPath = path.join(binDir, GIT_HELPER_NAME);
  writeExecutable(helperPath, GIT_HELPER);
  writeExecutable(path.join(binDir, 'gh'), GH_WRAPPER);
  writeExecutable(path.join(binDir, 'git'), GIT_WRAPPER);
  if (options.selfCommand && options.selfCommand.length > 0) {
    writeExecutable(path.join(binDir, RELAY_PROGRAM), selfWrapper(options.selfCommand));
  } else {
    fs.rmSync(path.join(binDir, RELAY_PROGRAM), { force: true });
  }

  const turns = new Map<string, Turn>();
  const liveTurn = (tokens: readonly string[]): Turn | undefined => {
    for (const token of tokens) {
      const turn = turns.get(token);
      if (turn && !turn.ended && !turn.link.isClosed) return turn;
    }
    return undefined;
  };

  const forwardApi = (turn: Turn, req: http.IncomingMessage, res: http.ServerResponse) => {
    const method = req.method ?? '';
    if (!(API_METHODS as readonly string[]).includes(method)) return apiError(res, 405, 'method not allowed');
    const url = req.url ?? '';
    if (!url.startsWith('/') || url.startsWith('//')) return apiError(res, 400, 'bad request path');
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || HOP_HEADERS.has(name)) continue;
      headers[name] = Array.isArray(value) ? value.join(', ') : value;
    }
    if (Object.keys(headers).length > MAX_API_HEADERS) return apiError(res, 431, 'too many headers');
    const id = ++turn.nextId;
    turn.exchanges.set(id, { res });
    /** No more of the request goes to the main side (it was all sent, refused, or the client left). */
    let done = false;
    let bytes = 0;
    res.on(
      'close',
      guarded(res, () => {
        // Still open on the main side (no `end` or `abort` from it): the client went away before the answer was done.
        if (turn.exchanges.delete(id)) {
          done = true;
          // G5 — what the main side has not taken of it never starts upstream after a reconnect: the client's retry does.
          turn.link.withdraw?.('api', id, API_EXCHANGE_FRAMES);
          turn.link.send({ ch: 'api', type: 'abort', id, message: 'the client went away' });
        }
      }),
    );
    if (!turn.link.send({ ch: 'api', type: 'request', id, method: method as ApiMethod, path: url, headers })) {
      done = true;
      turn.exchanges.delete(id);
      return apiError(res, 502, 'the turn’s connection to the main host is closed');
    }
    req.on(
      'data',
      guarded(res, (chunk: Buffer) => {
        if (done) return;
        bytes += chunk.length;
        if (bytes > MAX_TURN_REQUEST_BYTES) {
          done = true;
          turn.exchanges.delete(id);
          turn.link.withdraw?.('api', id, API_EXCHANGE_FRAMES);
          turn.link.send({ ch: 'api', type: 'abort', id, message: 'request body too large' });
          apiError(res, 413, `request body over ${MAX_TURN_REQUEST_BYTES} bytes`);
          req.resume();
          return;
        }
        for (let at = 0; at < chunk.length; at += MAX_FRAME_DATA_BYTES) {
          turn.link.send({
            ch: 'api',
            type: 'body',
            id,
            data: toWireData(chunk.subarray(at, at + MAX_FRAME_DATA_BYTES)),
          });
        }
      }),
    );
    req.on(
      'end',
      guarded(res, () => {
        if (done) return;
        done = true;
        turn.link.send({ ch: 'api', type: 'end', id });
      }),
    );
  };

  const gitCredential = (turnTokens: string[], req: http.IncomingMessage, res: http.ServerResponse) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_GIT_REQUEST_BYTES) tooLarge = true;
      else chunks.push(chunk);
    });
    req.on(
      'end',
      guarded(res, () => {
        if (tooLarge) return plain(res, 413, 'request too large');
        const fields = new Map<string, string>();
        for (const line of Buffer.concat(chunks).toString('utf8').split('\n')) {
          const at = line.indexOf('=');
          if (at > 0 && !fields.has(line.slice(0, at))) fields.set(line.slice(0, at), line.slice(at + 1));
        }
        const presented = [...turnTokens, ...(fields.has('token') ? [fields.get('token') as string] : [])];
        const turn = liveTurn(presented);
        if (!turn) return plain(res, 401, 'no live turn for this token');
        const params: Record<string, string> = {};
        for (const key of GIT_FIELDS) {
          const value = fields.get(key);
          if (value !== undefined) params[key] = value;
        }
        const id = ++turn.nextId;
        const answered = new Promise<RpcFrame | undefined>((resolve) => {
          const timer = setTimeout(() => {
            turn.calls.delete(id);
            // G6 — a call this side gave up on is not made later by a replay (a token minted for no one).
            turn.link.withdraw?.('rpc', id, ['call']);
            resolve(undefined);
          }, RPC_TIMEOUT_MS);
          timer.unref?.();
          turn.calls.set(id, { resolve, timer });
        });
        if (!turn.link.send({ ch: 'rpc', type: 'call', id, method: 'git-credential', token: turn.token, params })) {
          const pending = turn.calls.get(id);
          if (pending) clearTimeout(pending.timer);
          turn.calls.delete(id);
          return plain(res, 502, 'the turn’s connection to the main host is closed');
        }
        void answered.then(
          guarded(res, (frame: RpcFrame | undefined) => {
            if (!frame) return plain(res, 504, 'the main host did not answer');
            if (frame.type === 'fail') return plain(res, 403, frame.message);
            if (frame.type !== 'result') return plain(res, 502, 'unexpected answer');
            const { username, password } = frame.result;
            const expiry = frame.result.password_expiry_utc;
            // git reads `key=value` lines: a value with a line break would add lines of the main side's choosing.
            if (!username || !password || [username, password, expiry ?? ''].some((v) => /[\r\n\0]/.test(v))) {
              return plain(res, 502, 'unusable answer');
            }
            res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
            res.end(`username=${username}\npassword=${password}\n${expiry ? `password_expiry_utc=${expiry}\n` : ''}`);
          }),
        );
      }),
    );
  };

  /** #1532 — one JSON-RPC message of a relayed MCP server, to the main side and its answer back. */
  const relayMcp = (relayId: string, turn: Turn, req: http.IncomingMessage, res: http.ServerResponse) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_MCP_MESSAGE) tooLarge = true;
      else chunks.push(chunk);
    });
    req.on(
      'end',
      guarded(res, () => {
        if (tooLarge) return plain(res, 413, 'message too large');
        const message = Buffer.concat(chunks).toString('utf8');
        if (message.length === 0) return plain(res, 400, 'empty message');
        const id = ++turn.nextId;
        const answered = new Promise<McpResponseFrame | undefined>((resolve) => turn.relayed.set(id, resolve));
        if (!turn.link.send({ ch: 'mcp', type: 'request', id, relayId, token: turn.token, message })) {
          turn.relayed.delete(id);
          return plain(res, 502, 'the turn’s connection to the main host is closed');
        }
        res.on('close', () => {
          // G5 — a relay that gave up before its answer: the call is not made by a replay after a reconnect.
          if (turn.relayed.delete(id)) turn.link.withdraw?.('mcp', id, ['request']);
        });
        void answered.then(
          guarded(res, (frame: McpResponseFrame | undefined) => {
            if (!frame) return plain(res, 502, 'the turn ended');
            if (frame.message === undefined) {
              res.writeHead(204);
              res.end();
              return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(frame.message);
          }),
        );
      }),
    );
  };

  const route = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    // A request's stream error (the client went away mid-body) is that request's alone.
    req.on('error', () => undefined);
    const tokens = presentedTokens(req);
    const url = req.url ?? '';
    if (req.method === 'POST' && (url === '/git-credential' || url.startsWith('/git-credential?'))) {
      // The turn token may be in the body: the URL is looked at first.
      if (!wellFormedUrl(url)) {
        req.resume();
        plain(res, 400, 'malformed URL');
        return;
      }
      gitCredential(tokens, req, res);
      return;
    }
    if (req.method === 'POST' && url.startsWith(MCP_RELAY_ROUTE)) {
      const turn = liveTurn(tokens);
      if (!turn) {
        req.resume();
        plain(res, 401, 'no live turn for this token');
        return;
      }
      const raw = url.slice(MCP_RELAY_ROUTE.length);
      const relayId = wellFormedUrl(raw) ? decodeURIComponent(raw) : undefined;
      if (relayId === undefined || !RELAY_ID.test(relayId)) {
        req.resume();
        plain(res, relayId === undefined ? 400 : 404, relayId === undefined ? 'malformed URL' : 'no such relay');
        return;
      }
      relayMcp(relayId, turn, req, res);
      return;
    }
    const turn = liveTurn(tokens);
    if (!turn) {
      req.resume();
      apiError(res, 401, 'no live turn for this token');
      return;
    }
    if (!wellFormedUrl(url)) {
      req.resume();
      apiError(res, 400, 'malformed URL');
      return;
    }
    forwardApi(turn, req, res);
  };
  const server = http.createServer((req, res) => guarded(res, route)(req, res));
  server.on('clientError', (_error, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, TURN_PROXY_HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  const url = `http://${TURN_PROXY_HOST}:${address.port}`;
  log(`turn proxy listening on ${url}`);

  const endTurn = (turn: Turn) => {
    if (turn.ended) return;
    turn.ended = true;
    if (turns.get(turn.token) === turn) turns.delete(turn.token);
    if (turn.folder) releaseTurnFolder(turn.folder);
    for (const exchange of turn.exchanges.values()) apiError(exchange.res, 502, 'the turn ended');
    turn.exchanges.clear();
    for (const call of turn.calls.values()) {
      clearTimeout(call.timer);
      call.resolve({ ch: 'rpc', type: 'fail', id: 0, message: 'the turn ended' });
    }
    turn.calls.clear();
    for (const resolve of turn.relayed.values()) resolve(undefined);
    turn.relayed.clear();
  };

  /**
   * The main side's own `rpc` calls on a turn's connection: #1532 a piece of a file of the turn's folder; #1534 facts
   * about paths on this machine (`path-facts.ts` — facts only, the main side judges them); RN-6 the turn's processes
   * and a pause or resume of one of them (the turn's process host).
   */
  const answerCall = (turn: Turn, frame: RpcCallFrame) => {
    // The answer goes out now or after the read: a send that throws ends that answer, never the agent (an exception
    // in a promise callback is an unhandled rejection, which ends the process).
    const reply = (out: RpcFrame): void => {
      try {
        turn.link.send(out);
      } catch (error) {
        log(`turn proxy: a ${frame.method} answer could not be sent: ${(error as Error)?.message ?? String(error)}`);
      }
    };
    const fail = (message: string) => reply({ ch: 'rpc', type: 'fail', id: frame.id, message });
    const processCall = frame.method === 'processes' || frame.method === 'process-control';
    if (frame.method !== 'file-read' && frame.method !== 'path-facts' && !processCall) {
      return fail(`${frame.method} is not a call this node answers`);
    }
    if (frame.token !== turn.token) return fail('this turn token does not open this turn');
    if (processCall) {
      if (!turn.processes) return fail('this turn has no process host');
      void turn.processes.answer(frame.method, frame.params).then(
        (result) => reply({ ch: 'rpc', type: 'result', id: frame.id, result }),
        (error: Error) => {
          const message = error?.message ?? 'the turn’s processes could not be read';
          log(`turn proxy: a ${frame.method} call failed: ${message}`);
          fail(message);
        },
      );
      return;
    }
    if (frame.method === 'path-facts') {
      void answerPathFacts(frame.params, {
        home: options.home ?? os.homedir(),
        ...(options.agentHome !== undefined ? { agentHome: options.agentHome } : {}),
      }).then(
        (result) => reply({ ch: 'rpc', type: 'result', id: frame.id, result }),
        (error: Error) => fail(error?.message ?? 'the path facts could not be read'),
      );
      return;
    }
    if (!turn.folder) return fail('this turn has no folder');
    // Asynchronous: the read is a helper process (`readAnchored`) — the agent's loop goes on meanwhile.
    void readTurnFile(turn.folder, frame.params).then(
      (result) => reply({ ch: 'rpc', type: 'result', id: frame.id, result }),
      (error: Error) => fail(error.message),
    );
  };

  return {
    url,
    port: address.port,
    address: address.address,
    addTurn(token, link, scope) {
      const previous = turns.get(token);
      if (previous) endTurn(previous);
      // The folder is fixed now, at the turn's start: what it is later (a link, another folder) does not move it.
      let folder: TurnFolder | undefined;
      if (scope) {
        try {
          folder =
            scope.folderFd !== undefined
              ? pinHeldTurnFolder(scope.workDir, scope.folderFd)
              : pinTurnFolder(scope.workDir);
        } catch (error) {
          log(
            `turn folder ${scope.workDir} could not be fixed (${(error as Error).message}); the file bridge reads nothing`,
          );
        }
      }
      const turn: Turn = {
        token,
        link,
        ...(folder ? { folder } : {}),
        ...(scope?.processes ? { processes: scope.processes } : {}),
        nextId: 0,
        exchanges: new Map(),
        calls: new Map(),
        relayed: new Map(),
        ended: false,
      };
      turns.set(token, turn);
      return {
        deliver(frame) {
          // RN-8 — the mirror goes node → main only: none comes this way.
          if (turn.ended || frame.ch === 'mirror') return;
          if (frame.ch === 'mcp') {
            if (frame.type !== 'response') return;
            const resolve = turn.relayed.get(frame.id);
            turn.relayed.delete(frame.id);
            resolve?.(frame);
            return;
          }
          if (frame.ch === 'rpc') {
            if (frame.type === 'call') {
              answerCall(turn, frame);
              return;
            }
            const call = turn.calls.get(frame.id);
            if (!call) return;
            clearTimeout(call.timer);
            turn.calls.delete(frame.id);
            call.resolve(frame);
            return;
          }
          const exchange = turn.exchanges.get(frame.id);
          if (!exchange) return;
          const { res } = exchange;
          switch (frame.type) {
            case 'response':
              if (!res.headersSent) res.writeHead(frame.status, frame.headers);
              return;
            case 'body':
              if (!res.headersSent) res.writeHead(200);
              res.write(fromWireData(frame.data));
              return;
            case 'end':
              turn.exchanges.delete(frame.id);
              res.end();
              return;
            case 'abort':
              turn.exchanges.delete(frame.id);
              apiError(res, 502, `the main host ended the request: ${frame.message}`);
              return;
            default:
              return;
          }
        },
        env(base) {
          // The node's own LLM goes: a provider selector left in place (Bedrock, Vertex …) would take the CLI around the
          // proxy, and the node's own Anthropic credentials and settings are not the turn's.
          const cleared: Record<string, undefined> = {};
          for (const key of Object.keys(base)) if (isNodeOwnLlmKey(key)) cleared[key] = undefined;
          return {
            ...cleared,
            ANTHROPIC_BASE_URL: url,
            ANTHROPIC_API_KEY: token,
            SOMA_AGENT_TURN_URL: url,
            SOMA_AGENT_TURN_TOKEN: token,
            PATH: base.PATH ? `${binDir}${path.delimiter}${base.PATH}` : binDir,
            // Nobody sits at a terminal of a node turn: git fails instead of waiting for a password.
            GIT_TERMINAL_PROMPT: '0',
            GIT_CONFIG_COUNT: '4',
            // An empty helper first clears the helpers git's own config names, then ours is the only one.
            GIT_CONFIG_KEY_0: 'credential.helper',
            GIT_CONFIG_VALUE_0: '',
            GIT_CONFIG_KEY_1: 'credential.helper',
            GIT_CONFIG_VALUE_1: `!${shellQuote(helperPath)}`,
            // The helper hears the repository's path, so the main side can hold the token to it.
            GIT_CONFIG_KEY_2: 'credential.useHttpPath',
            GIT_CONFIG_VALUE_2: 'true',
            // #1647 — no template: git copies no sample hooks into a clone or init. The CLI's sandbox refuses every write
            // under a `.git/hooks` below the turn's folder (a hook would run outside the sandbox), so a clone in the card's
            // folder with git's default template fails at its first sample hook.
            GIT_CONFIG_KEY_3: 'init.templateDir',
            GIT_CONFIG_VALUE_3: '',
          };
        },
        end: () => endTurn(turn),
      };
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const turn of [...turns.values()]) endTurn(turn);
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
