/**
 * What a running turn does, in a few rows: the calls the model makes between two pieces of its text (.prd/49 D20).
 *
 * ```text
 * ● Searched, read files, ran commands · preparing 4 calls
 * ├ Read CLAUDE.md, SKILL.md
 * ├ Preparing to match .claude/agents/*.md · 3 calls · 3 completed
 * └ Running git status, git log · 2 calls
 * ```
 *
 * The header says what the calls did: edits first, then the kind of work there was most of, at most three kinds. A row
 * stands for every call that did the same thing — each file read, each edit of one file, a command run again — and says
 * how the latest of them stands. A group of one row is that row alone. While the group is open the model may still add
 * a call to it, so its last command reads as running.
 *
 * Ported from 2lab-ai/xfx `src/tui/toolgroup.rs` (Apache-2.0, © 2lab.ai), which reimplements vercel-labs/fx; the wording
 * is xfx's. Different here: the tools are Claude Code's (with rows for agents, MCP and the web), a failed call that a
 * later one made good keeps its row (a command's says `passed on the 3rd run`, as there), reads and searches say that
 * they run, and only the newest rows show, because the block stands above the input box and does not scroll.
 *
 * A row names things and does not hold their text. A command shows its own words only when it is a short one of everyday
 * tools ({@link ownWords}); any other is named by the programs it runs, each of a list ({@link PROGRAMS}) or a script's
 * file, else `command`. What a call's result says never shows: a failed command says its exit code. What a row does quote
 * — a search pattern, an agent's description — is left out when the process list's masks would touch it ({@link quoted}).
 *
 * That keeps the rows short and fit for a shared screen. It is no boundary: whoever is sent them, the task's owner and
 * the administrators, reads the same commands and results whole and unmasked in the work log.
 */

import { createHash } from 'node:crypto';
import { holdsKey, holdsSecret, maskCommandLine } from '../process-monitor/command-mask';
import {
  COMMAND_READ_MAX,
  COMMON_PROGRAMS,
  namedSteps,
  OWN_TEXT_MAX,
  previewSteps,
  type Steps,
  shortSteps,
  spokenSteps,
  stepsOf,
  togetherSteps,
  UNNAMED,
} from './short-command';

/** Rows a view shows unless asked otherwise. */
export const ROWS_MAX = 8;
/** How many calls a group keeps: a turn that never speaks makes them for hours. */
const CALLS_MAX = 400;
/** How many kinds of work a header names before `, and more`. */
const HEADER_KINDS = 3;
/** The fewest cells the front of a row keeps. */
const BODY_CELLS = 8;
/** The longest argument or name kept of a call. */
const TEXT_MAX = 300;
/** The longest argument a row quotes the front of: all of it is looked at first. */
const QUOTED_MAX = 2 * 1024;
/** The tools whose short commands show as they are: they look at files or move them, and take no script and no password. */
const PLAIN_TOOLS = new Set(
  'basename cat cd cp cut date df diff dirname du egrep fgrep file grep head ls mkdir mv nl ps pwd readlink realpath rg rm sleep sort stat tail test touch tree uniq wc which'.split(
    ' ',
  ),
);
/** The programs whose next words say what they do, or which script they run. After any other one a word can be anything. */
const SAYS_MORE = new Set(
  'apt aws az bash biome brew bun bundle cargo cmake composer conda dash deno docker dotnet eas fish flutter gcloud gem gh git go gradle helm just kubectl launchctl lerna llmux make mise mvn next node npm npx nx openssl perl php pip pip3 playwright pnpm podman poetry prisma python python3 ruby ruff rustup sh supabase swift systemctl task terraform turbo tsx uv vercel vite vitest wrangler xcodebuild xcrun yarn zig zsh'.split(
    ' ',
  ),
);
/** The subcommands that have their own, or run something by name. */
const NESTED = new Set(
  ['npm run|exec', 'pnpm run|exec', 'yarn run|workspace', 'bun run', 'deno task', 'cargo install', 'go tool|mod']
    .concat(['git remote|stash|submodule|worktree', 'gh pr|issue|release|repo|run|workflow', 'uv run|pip'])
    .concat(['docker compose|container|image|network|volume', 'kubectl get|describe|create|delete|rollout'])
    .flatMap((line) => {
      const [program, subcommands] = line.split(' ');
      return subcommands.split('|').map((subcommand) => `${program} ${subcommand}`);
    }),
);
/** The programs that run another one of {@link SAYS_MORE}. */
const RUNNERS = new Set(['bun', 'npx', 'pnpm', 'yarn']);
/** The programs a row names. A word that is none of them may be no program at all, but a line of a text misread. */
const PROGRAMS = new Set([
  ...COMMON_PROGRAMS,
  ...PLAIN_TOOLS,
  ...SAYS_MORE,
  ...'7z agy ansible aside base64 bc clang claude cmp codesign codex comm convert crontab cwebp dd defaults dig ditto exiftool expr fd ffmpeg ffprobe g++ gcc gemini gzip gunzip heroku hexdump hostname hdiutil htpasswd id install ioreg ip java javac jest jobs kotlinc lake lean ldd less lldb lsof lua magick md5 md5sum mktemp mongosh mount mysql mysqldump nc netstat ninja nm nmap nslookup od osascript otool parallel paste patch pbcopy pbpaste pdftotext pg_dump ping plutil pm2 pmset pre-commit printenv psql pwsh pytest rclone read redis-cli rustc say screencapture script security shasum sha1sum sha256sum shellcheck shfmt sips split sqlite3 strings strip su sw_vers swiftc sysctl tailscale tmux top traceroute tsc uptime users vault vim vm_stat wget whois xattr xz yq yt-dlp zcat zstd'.split(
    ' ',
  ),
]);
/** A script by its file, or one in the current folder. */
const SCRIPT = /^(?:\.\/[\w.-]+|[\w.-]+\.(?:sh|bash|zsh|fish|py|rb|pl|php|lua|[cm]?js|[cm]?ts|tsx|swift))$/;
/** How much of a call the model still writes is kept: its first arguments name it. */
const PARTIAL_MAX = COMMAND_READ_MAX;

export interface LineChanges {
  added: number;
  removed: number;
}

/**
 * How a call ended. `text`: what its result says, as the CLI writes it: of a failed command that ran it begins with
 * `Exit code 1` or `Command timed out`, any other one was refused; the rest is not read. `background`: it was started,
 * and goes on after its result.
 */
export interface Ended {
  ok: boolean;
  background?: boolean;
  text?: string;
  lines?: LineChanges;
}

export interface GroupView {
  header: string;
  /** The rows under it, without their `├`; none when the header is the one row. */
  rows: string[];
}

type Kind =
  | 'read'
  | 'skill'
  | 'glob'
  | 'grep'
  | 'list'
  | 'write'
  | 'edit'
  | 'command'
  | 'mcp'
  | 'find'
  | 'agent'
  | 'web'
  | 'other';

interface ToolWords {
  kind: Kind;
  /** The input field that names what a call is about. */
  field?: string;
  running: string;
  done: string;
  base: string;
  /** What a call is about before its argument is known. */
  unnamed: string;
}

const tool = (kind: Kind, field: string | undefined, running: string, done: string, base: string, unnamed: string) => ({
  kind,
  ...(field ? { field } : {}),
  running,
  done,
  base,
  unnamed,
});

const AGENT = tool('agent', 'description', 'Running agent', 'Ran agent', 'run agent', '');
const EDIT = tool('edit', 'file_path', 'Editing', 'Edited', 'edit', 'file');
const TOOLS: ReadonlyMap<string, ToolWords> = new Map(
  Object.entries({
    Read: tool('read', 'file_path', 'Reading', 'Read', 'read', 'file'),
    Skill: tool('skill', 'skill', 'Reading skill', 'Read skill', 'load skill', ''),
    Glob: tool('glob', 'pattern', 'Matching', 'Matched', 'match', 'pattern'),
    Grep: tool('grep', 'pattern', 'Searching', 'Searched', 'search', 'pattern'),
    LS: tool('list', 'path', 'Listing', 'Listed', 'list', '.'),
    Write: tool('write', 'file_path', 'Writing', 'Wrote', 'write', 'file'),
    Edit: EDIT,
    MultiEdit: EDIT,
    NotebookEdit: { ...EDIT, field: 'notebook_path' },
    Bash: tool('command', 'command', 'Running', 'Ran', 'run', 'command'),
    ToolSearch: tool('find', 'query', 'Searching', 'Searched', 'search', 'skills and tools'),
    Agent: AGENT,
    Task: AGENT,
    WebFetch: tool('web', 'url', 'Fetching', 'Fetched', 'fetch', 'a page'),
    WebSearch: tool('web', 'query', 'Searching the web for', 'Searched the web for', 'search the web for', '…'),
  }),
);
/** A tool whose name holds a key. */
const NAMELESS = tool('other', undefined, 'Using', 'Used', 'use', 'a tool');
const nameless = (name: string): boolean => name.split('__').some(holdsKey);
/** A tool's name for whoever may not see what it is called with, as short as the card says it. */
export const toolName = (name: string): string => (nameless(name) ? NAMELESS.unnamed : name.slice(0, 80));
/** The list of tasks is no work: the task in hand has its own place on the line. */
const HIDDEN = new Set(['TodoWrite']);

function wordsFor(name: string): ToolWords {
  const known = TOOLS.get(name);
  if (known) return known;
  if (nameless(name)) return NAMELESS;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (!mcp) return tool('other', undefined, 'Using', 'Used', 'use', clip(name));
  // Never its arguments: the server's name once, then what the tool does.
  const [, server, does] = mcp;
  const words = `${server[0].toUpperCase()}${server.slice(1)} to ${does.split(/[_-]+/).filter(Boolean).join(' ')}`;
  return tool('mcp', undefined, 'Using', 'Used', 'use', clip(words));
}

/** `started`: it goes on in the background. */
type State = 'pending' | 'running' | 'done' | 'started' | 'failed' | 'exited' | 'timed-out';

interface Call {
  id: string;
  tool: string;
  words: ToolWords;
  state: State;
  /** What the model has written of its input so far. */
  partial?: string;
  /** What it is about, for telling two calls apart ({@link identity}). */
  target?: string;
  /** What its row names it by. */
  name: string;
  folder?: string;
  /** Which lines a read asked for. */
  part?: string;
  steps?: Steps;
  /** A command's own words, when they may show. */
  own?: string;
  code?: number;
  /** Its place among the calls that ended. */
  ended?: number;
  lines?: LineChanges;
}

const failed = (call: Call): boolean =>
  call.state === 'failed' || call.state === 'exited' || call.state === 'timed-out';
const settled = (call: Call): boolean => call.state !== 'pending' && call.state !== 'running';
const changesFile = (call: Call): boolean => call.words.kind === 'write' || call.words.kind === 'edit';
const isCommand = (call: Call): boolean => call.words.kind === 'command';
/** A command that ran and failed; one that was refused never ran. */
const commandFailed = (call: Call): boolean => isCommand(call) && failed(call) && call.state !== 'failed';

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();
const clip = (text: string): string =>
  text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX).replace(/[\ud800-\udbff]$/, '')}…` : text;
/** A text as a row may quote it, or `instead`. */
const quoted = (text: string, instead = ''): string =>
  text.length > QUOTED_MAX || holdsSecret(flat(text)) ? instead : clip(flat(text));
/** A file or a folder: its name is its own, but for a known key. */
const quotedPath = (path: string, instead: string): string => {
  const line = flat(path.slice(0, 2 * TEXT_MAX));
  return holdsKey(line) ? instead : clip(line);
};
/** A step as a row names it: the word after a subcommand shows only where that one has its own. */
const label = (step: string): string => {
  const [program, first, second] = step.split(' ');
  // `python3.13`, `clang-17`: a version at the end is no other program.
  const known = PROGRAMS.has(program) || PROGRAMS.has(program.replace(/-?\d[\d.]*$/, '')) || SCRIPT.test(program);
  if (!known) return UNNAMED;
  const nested = NESTED.has(`${program} ${first}`) || (RUNNERS.has(program) && SAYS_MORE.has(first));
  const full = !first || !SAYS_MORE.has(program) ? program : second && nested ? step : `${program} ${first}`;
  return quoted(full, quoted(program, UNNAMED));
};

/** A text for telling it from others: all of it counts, also of one too long to keep. */
const identity = (text: string): string =>
  text.length > TEXT_MAX ? createHash('sha256').update(text).digest('base64') : text;

/** A path's last part, or all of a path that ends in none. */
function baseName(path: string): string {
  return path.replace(/\/+$/, '').split('/').pop() || path;
}

/** A path without its `.` parts and its doubled or trailing slashes: `./src//main.rs` and `src/main.rs` are one. */
function normalized(path: string): string {
  const joined = path
    .split('/')
    .filter((part) => part !== '' && part !== '.')
    .join('/');
  return path.startsWith('/') ? `/${joined}` : joined;
}

/** A field of an input the model still writes; undefined until its text is whole. */
function fieldOf(partial: string, field: string): string | undefined {
  const found = new RegExp(`"${field}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(partial);
  if (!found) return undefined;
  try {
    return JSON.parse(found[1]) as string;
  } catch {
    return undefined;
  }
}

/**
 * A command's own words; undefined unless they are few and are one command of a {@link PLAIN_TOOLS}, with nothing in
 * them a mask would touch. Anything else — a script, a variable, a second command, a redirection — can hold what the
 * mask cannot tell from other text.
 */
function ownWords(command: string): string | undefined {
  const words = command.trim();
  if (words.length > OWN_TEXT_MAX || /[$`\\\n]/.test(words)) return undefined;
  const bare = words.replace(/(?<=^|\s)(["'])[^"']*\1(?=\s|$)/g, 'quoted');
  if (/["'();&|<>]|(?:^|\s)#/.test(bare) || !PLAIN_TOOLS.has(bare.split(/\s+/)[0])) return undefined;
  return holdsSecret(words) || maskCommandLine({ argv: [words], exact: false }) !== words ? undefined : words;
}

/** The host an address names, without a name and password in it. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/** A line number or a count of lines; 0 for anything else. */
function lineCount(value: unknown): number {
  const count = typeof value === 'number' || typeof value === 'string' ? Math.floor(Number(value)) : 0;
  return Number.isFinite(count) && count > 0 ? count : 0;
}

/** Writes on `call` what its input says; `get` reads one field of it. */
function describe(call: Call, get: (field: string) => unknown): void {
  call.target = undefined;
  call.steps = undefined;
  call.own = undefined;
  call.folder = undefined;
  call.part = undefined;
  const { kind, field, unnamed } = call.words;
  const raw = field ? get(field) : undefined;
  if (typeof raw !== 'string' || raw.trim() === '') {
    call.name = unnamed;
    return;
  }
  const ofFile = kind === 'read' || changesFile(call);
  call.target = identity(ofFile ? normalized(raw) : raw);
  if (ofFile) call.name = quotedPath(baseName(raw.slice(-2 * TEXT_MAX)), unnamed);
  else if (kind === 'command') {
    call.steps = stepsOf(raw, label);
    call.own = ownWords(raw);
  } else if (call.tool === 'WebFetch') call.name = quotedPath(hostOf(raw), '') || unnamed;
  else {
    const said = quoted(raw);
    call.name = kind === 'find' && said ? `${unnamed} for ${said}` : said || unnamed;
  }
  if (kind === 'glob' || kind === 'grep') {
    const folder = get('path');
    if (typeof folder === 'string')
      call.folder = quotedPath(folder.slice(0, 2 * TEXT_MAX).replace(/\/+$/, '') || '/', 'folder');
  }
  if (kind === 'read') {
    const from = lineCount(get('offset'));
    const count = lineCount(get('limit'));
    if (count > 0) call.part = `L${from || 1}-${(from || 1) + count - 1}`;
    else if (from > 1) call.part = `L${from}+`;
  }
}

/** The calls of one group, in the order they started. */
export class ToolGroup {
  private calls: Call[] = [];
  private open = true;
  private ends = 0;

  /** The model begins to write a call. */
  write(id: string, name: string): void {
    this.put(id, name, 'pending');
  }

  /** The model wrote more of the call's input. */
  writing(id: string, json: string): void {
    const call = this.find(id);
    if (call?.state !== 'pending' || (call.partial?.length ?? 0) >= PARTIAL_MAX) return;
    const partial = `${call.partial ?? ''}${json}`.slice(0, PARTIAL_MAX);
    call.partial = partial;
    if (call.target === undefined) describe(call, (field) => fieldOf(partial, field));
  }

  /** The call is whole, and runs. */
  start(id: string, name: string, input: unknown): void {
    const call = this.put(id, name, 'running');
    if (settled(call)) return;
    call.partial = undefined;
    const fields = input !== null && typeof input === 'object' ? (input as Record<string, unknown>) : {};
    describe(call, (field) => fields[field]);
  }

  /** The call's result came. Whether it is one of this group's. */
  finish(id: string, ended: Ended): boolean {
    const call = this.find(id);
    if (!call) return false;
    call.partial = undefined;
    call.ended = ++this.ends;
    call.state = !ended.ok ? 'failed' : ended.background ? 'started' : 'done';
    this.forget();
    if (ended.ok) {
      if (ended.lines) call.lines = ended.lines;
      return true;
    }
    const text = ended.text ?? '';
    const code = isCommand(call) ? /^\s*Exit code ([1-9]\d*)/.exec(text) : null;
    if (code) {
      call.state = 'exited';
      call.code = Number(code[1]);
    } else if (isCommand(call) && /^\s*Command timed out/.test(text)) call.state = 'timed-out';
    return true;
  }

  /** The message that was being written is gone: its calls never ran. */
  dropUnfinished(): void {
    this.calls = this.calls.filter((call) => call.state !== 'pending');
  }

  /** The model moved on: it adds no more calls. */
  close(): void {
    this.open = false;
    this.dropUnfinished();
  }

  get closed(): boolean {
    return !this.open;
  }

  /** A call of it runs. */
  get running(): boolean {
    return this.calls.some((call) => call.state === 'running');
  }

  /** The group within `cols` cells a line; undefined when there is nothing to show. */
  view(cols: number, maxRows: number = ROWS_MAX): GroupView | undefined {
    const { calls } = this;
    const rows = rowsOf(calls);
    const last: Row | undefined = rows[rows.length - 1];
    if (!last) return undefined;
    last.open = this.open;
    const tally = new Tally(calls);
    if (rows.length === 1) {
      const { call } = last;
      const passed = isCommand(call) && call.state === 'done' && !this.open;
      const mark = `${passed ? ' ✓' : ''}${call.state === 'pending' ? '' : preparingNote(tally.pending)}`;
      return { header: `● ${last.line(cols - 2, mark)}`, rows: [] };
    }
    // The rows touched last, in their places.
    const newest = [...rows].sort((a, b) => b.index - a.index).slice(0, Math.max(0, maxRows - 1));
    const kept = new Set(rows.length > maxRows ? newest : rows);
    const lines = rows.filter((row) => kept.has(row)).map((row) => row.line(cols - 2, ''));
    const left = rows.filter((row) => !kept.has(row));
    if (left.length > 0) lines.unshift(cut(`${left.length} earlier rows`, cols - 2));
    return {
      header: `● ${tally.header(rows, left, this.open, cols - 2) ?? cut(`${calls.length} tool calls`, cols - 2)}`,
      rows: maxRows > 0 ? lines : [],
    };
  }

  private find(id: string): Call | undefined {
    return this.calls.find((call) => call.id === id);
  }

  private put(id: string, name: string, state: State): Call {
    const known = this.find(id);
    if (known) {
      // It goes on and never back, should a frame of it come again.
      if (known.state === 'pending') known.state = state;
      return known;
    }
    const words = wordsFor(name);
    const call: Call = { id, tool: name, words, state, name: words.unnamed };
    if (!HIDDEN.has(name)) this.calls.push(call);
    this.forget();
    return call;
  }

  /** Too many calls: the oldest go. One that runs or is being written stays. */
  private forget(): void {
    while (this.calls.length > CALLS_MAX) {
      const oldest = this.calls.findIndex(settled);
      if (oldest < 0) return;
      this.calls.splice(oldest, 1);
    }
  }
}

// ── Rows ──

/** What the calls of one row have in common: its first word is the way they share it. */
function sameOf(call: Call): string {
  const alone = `alone:${call.id}`;
  if (isCommand(call)) {
    const joins = call.state !== 'failed' && call.state !== 'started' && call.target !== undefined;
    return joins ? `command:${call.target}` : alone;
  }
  if (failed(call)) return alone;
  const { kind } = call.words;
  if (kind === 'mcp' || kind === 'other') return `tool:${call.tool}`;
  if (call.target === undefined) return alone;
  if (kind === 'read' || kind === 'skill' || kind === 'glob' || kind === 'grep') return `${kind}:`;
  return changesFile(call) ? `change:${call.target}` : alone;
}

class Row {
  calls = 0;
  /** Calls of it the model is still writing. */
  private preparing = 0;
  private running = 0;
  /** Runs of it that failed. */
  failures = 0;
  /** The files, skills or patterns it names, each once, the latest last. */
  private readonly names = new Map<string | undefined, Call>();
  private readonly folders = new Set<string>();
  /** The commands of a row that names the steps of several. */
  private commands: Call[] = [];
  private changes: LineChanges = { added: 0, removed: 0 };
  private writes = 0;
  /** Its group's last row, while the model may still add to it. */
  open = false;

  constructor(
    /** The call whose state it says: the latest. */
    public call: Call,
    /** Where that call is in the group. */
    public index: number,
    public same: string,
  ) {}

  get ofCommands(): boolean {
    return isCommand(this.call);
  }

  prepare(call: Call, index: number): void {
    this.call = call;
    this.index = index;
    this.calls += 1;
    this.preparing += 1;
  }

  add(call: Call, index: number): void {
    this.calls += 1;
    if (call.state === 'pending') this.preparing += 1;
    if (call.state === 'running') this.running += 1;
    if (commandFailed(call)) this.failures += 1;
    const shared = this.same.slice(0, this.same.indexOf(':'));
    // One that finishes first does not hide one that still runs; of two that ended, the last to end says how it went.
    if (!settled(call) || (settled(this.call) && (call.ended ?? 0) > (this.call.ended ?? 0))) this.call = call;
    this.index = index;
    if (shared === 'read' || shared === 'skill' || shared === 'glob' || shared === 'grep') {
      this.names.delete(call.target);
      this.names.set(call.target, call);
    }
    if (shared === 'glob' || shared === 'grep') {
      const folder = call.folder ?? '';
      this.folders.delete(folder);
      this.folders.add(folder);
    }
    if (shared === 'change') {
      this.changes.added += call.lines?.added ?? 0;
      this.changes.removed += call.lines?.removed ?? 0;
      if (call.words.kind === 'write') this.writes += 1;
    }
  }

  /**
   * Whether `call` is one more step of this row of commands. Nothing that failed is, so a failure has a row of its own,
   * and neither is anything after a command run twice.
   */
  takesStep(call: Call): boolean {
    const single = this.commands.length === 0 && this.calls === 1 && this.failures === 0;
    if (!this.ofCommands || (this.commands.length === 0 && !single)) return false;
    return (
      (this.call.state === 'running' || this.call.state === 'done') &&
      (call.state === 'running' || call.state === 'done')
    );
  }

  step(call: Call, index: number): void {
    if (this.commands.length === 0) this.commands.push(this.call);
    // It is about no one command any more.
    this.same = 'steps:';
    this.commands.push(call);
    if (call.state === 'running') this.running += 1;
    this.calls += 1;
    if (settled(this.call) || !settled(call)) this.call = call;
    this.index = index;
  }

  /** The row within `cols` cells, `mark` after it. */
  line(cols: number, mark: string): string {
    const { body, tail } = this.text(cols);
    return keepingTail(body, `${tail}${mark}`, cols);
  }

  private text(cols: number): { body: string; tail: string } {
    if (this.preparing > 0 && this.call.state === 'pending') return this.preparingText(cols);
    if (this.names.size > (this.call.words.kind === 'skill' ? 0 : 1)) return { body: this.nameList(cols), tail: '' };
    if (this.commands.length > 0) return this.commandsText(cols);
    return this.ownText();
  }

  /** `Read +3, c.rs, d.rs`: the newest names that fit, the oldest left out first and counted. */
  private nameList(cols: number): string {
    const preparing = this.preparing > 0;
    const { words } = this.call;
    const verb = preparing ? `Preparing to ${words.base}` : this.running > 0 ? words.running : words.done;
    const head = `${verb}${words.kind === 'skill' && this.names.size > 1 ? 's' : ''} `;
    const names = [...this.names.values()].map((call) => call.name);
    const all = `${head}${names.join(', ')}`;
    if (cells(all) <= cols) return all;
    let used = cells(head);
    let kept = 0;
    for (let i = names.length - 1; i >= 0; i--) {
      const count = i === 0 ? 0 : cells(`+${i}, `);
      const wide = cells(names[i]) + (kept > 0 ? 2 : 0);
      if (kept > 0 && used + count + wide > cols) break;
      used += wide;
      kept += 1;
    }
    const left = names.length - kept;
    return `${head}${left > 0 ? `+${left}, ` : ''}${names.slice(left).join(', ')}`;
  }

  /** `Ran +2, git status, sed · 5 calls`. A narrow row leaves out its oldest steps first. */
  private commandsText(cols: number): { body: string; tail: string } {
    const named = togetherSteps(this.commands.flatMap((call) => call.steps ?? []));
    const tail = ` · ${this.calls} calls`;
    const body = () => `${this.label()} ${spokenSteps(named)}`;
    while (named.steps.length > 1 && cells(body()) + cells(tail) > cols - 2) {
      named.steps.shift();
      named.earlier += 1;
    }
    return { body: body(), tail };
  }

  /** A row whose latest call the model is still writing. */
  private preparingText(cols: number): { body: string; tail: string } {
    if (this.names.size > 1 && this.preparing === this.calls) return { body: this.nameList(cols), tail: '' };
    const completed = this.calls - this.preparing - this.running;
    const one = this.callWords();
    let body = one;
    if (this.preparing > 1) {
      if (this.ofCommands) body = `Writing ${this.preparing} commands`;
      else if (this.call.words.kind === 'edit') body = `Writing ${this.preparing} edits for ${this.call.name}`;
      else body = `${one} · ${this.preparing} calls`;
    }
    if (completed === 0) return { body, tail: '' };
    return { body, tail: this.same.startsWith('change:') ? counts(this.changes) : ` · ${completed} completed` };
  }

  /** The verb of a command's row: how its latest call stands. */
  private label(): string {
    const { state, code, words } = this.call;
    if (state === 'pending') return 'Writing a command:';
    if (state === 'exited') return `Exited ${code}`;
    if (state === 'timed-out') return 'Timed out';
    if (state === 'failed') return "Couldn't run";
    if (state === 'started') return 'Started';
    // The model may add the next command to this row.
    return state === 'running' || this.open ? words.running : words.done;
  }

  /** What the row's latest call does or did. */
  private callWords(): string {
    const { call } = this;
    const { words, name } = call;
    if (isCommand(call)) {
      if (call.state === 'pending') {
        const preview = call.steps && previewSteps(call.steps);
        const said = preview ? spokenSteps(preview) : UNNAMED;
        return said === UNNAMED ? 'Writing a command' : `${this.label()} ${said}`;
      }
      const { steps, own } = call;
      const short = steps && (own === undefined ? namedSteps(steps) : shortSteps(steps, own));
      return `${this.label()} ${short ? spokenSteps(short) : (own ?? name)}`;
    }
    if (call.state === 'pending') {
      const named = call.target !== undefined;
      if (words.kind === 'write') return named ? `Writing ${name}` : 'Writing a file';
      if (words.kind === 'edit') return named ? `Writing an edit for ${name}` : 'Writing an edit';
      return `Preparing to ${words.base} ${name}`.trimEnd();
    }
    let verb = call.state === 'running' ? words.running : words.done;
    if (failed(call)) verb = `Couldn't ${words.base}`;
    if (call.state === 'started') verb = words.done.replace(/^\S+/, 'Started');
    const part = call.state === 'done' && this.calls === 1 && call.part ? ` ${call.part}` : '';
    return `${verb} ${name}${part}`.trimEnd();
  }

  /** A row that says what one call did, and how many did it. */
  private ownText(): { body: string; tail: string } {
    const several = this.folders.size > 1;
    const body = `${this.callWords()}${several ? ` in ${folderNames([...this.folders])}` : ''}`;
    return { body, tail: `${changesFile(this.call) ? counts(this.changes) : ''}${this.note(several)}` };
  }

  /** How many calls the row stands for, in its kind's words. */
  private note(severalFolders: boolean): string {
    if (this.calls < 2) return '';
    if (this.same.startsWith('read:')) return ` · ${this.calls} parts`;
    if (this.same.startsWith('change:')) {
      const what = this.writes === 0 ? 'edits' : this.writes === this.calls ? 'writes' : 'changes';
      return ` · ${this.calls} ${what}`;
    }
    if (this.failures > 0 && !failed(this.call)) {
      const after = this.call.state === 'done' ? `passed on the ${ordinal(this.calls)} run` : `${this.failures} failed`;
      return ` ×${this.calls} · ${after}`;
    }
    return severalFolders ? '' : ` ×${this.calls}`;
  }
}

/**
 * The rows of a group after the calls that do one thing share one. Each keeps the place of its first call. Commands
 * share the last row, by the rows and not by the calls, as xfx's `rows` does: a read between two of them that joins the
 * row of the reads does not break them up, so a command that failed and passed after a look at the log says both.
 */
function rowsOf(calls: readonly Call[]): Row[] {
  const rows: Row[] = [];
  const bySame = new Map<string, Row>();
  for (const [index, call] of calls.entries()) {
    const same = sameOf(call);
    const last = rows[rows.length - 1];
    if (isCommand(call)) {
      if (call.state === 'pending') {
        // One the model still writes waits on the row it will end on, the last. It does not cover a command that runs or
        // one that failed: the header counts it.
        if (last?.ofCommands && !failed(last.call) && last.call.state !== 'started') {
          if (last.call.state !== 'running') last.prepare(call, index);
          continue;
        }
        if (last?.same === same) continue;
      } else if (last?.takesStep(call) && last.same !== same) {
        last.step(call, index);
        continue;
      }
    }
    const joined = isCommand(call) ? (last?.same === same ? last : undefined) : bySame.get(same);
    if (joined) {
      joined.add(call, index);
      continue;
    }
    const row = new Row(call, index, same);
    row.add(call, index);
    rows.push(row);
    bySame.set(same, row);
  }
  return rows;
}

// ── The header ──

/** The kinds of work a header names, in the order of a tie. */
type Work = 'changes' | 'commands' | 'agents' | 'mcp' | 'skills' | 'finds' | 'reads' | 'searches' | 'web' | 'others';

const WORK_OF: Readonly<Record<Kind, Work>> = {
  write: 'changes',
  edit: 'changes',
  command: 'commands',
  agent: 'agents',
  mcp: 'mcp',
  skill: 'skills',
  find: 'finds',
  read: 'reads',
  glob: 'searches',
  grep: 'searches',
  list: 'searches',
  web: 'web',
  other: 'others',
};
const WORK_ORDER = [...new Set(Object.values(WORK_OF))];

/** What a group did. */
class Tally {
  pending = 0;
  private readonly things = new Map<Work, Set<string>>();
  private readonly calls = new Map<Work, number>();
  private readonly running = new Map<Work, number>();
  /** Calls that go on in the background. */
  private readonly started = new Map<Work, number>();
  private writes = 0;
  /** The latest command that ended: it says where the work ended, and not every try on the way. */
  private last: Call | undefined;
  /** Calls that failed and are no command. */
  private otherFailures = 0;

  constructor(calls: readonly Call[]) {
    for (const call of calls) {
      if (call.state === 'pending') {
        this.pending += 1;
        continue;
      }
      if (failed(call) && !commandFailed(call)) {
        this.otherFailures += 1;
        continue;
      }
      const work = WORK_OF[call.words.kind];
      this.calls.set(work, (this.calls.get(work) ?? 0) + 1);
      if (call.state === 'running') this.running.set(work, (this.running.get(work) ?? 0) + 1);
      if (call.state === 'started') this.started.set(work, (this.started.get(work) ?? 0) + 1);
      if (call.words.kind === 'write') this.writes += 1;
      if (work === 'commands' && call.state !== 'started' && (call.ended ?? 0) > (this.last?.ended ?? 0))
        this.last = call;
      // One file read twice is one file; everything else counts by the call.
      const once = work === 'reads' || work === 'changes' || work === 'searches';
      const thing = once && call.target !== undefined ? `${call.words.kind === 'grep'}:${call.target}` : call.id;
      this.things.set(work, (this.things.get(work) ?? new Set()).add(thing));
    }
  }

  private amount(work: Work): number {
    return this.things.get(work)?.size ?? 0;
  }

  /** `read files`, `ran a command`: `a` for one, the plural for more, and no number. */
  private words(work: Work): string {
    const pick = (one: string, many: string) => (this.amount(work) === 1 ? one : many);
    const running = this.running.get(work) ?? 0;
    const started = this.started.get(work) ?? 0;
    const allRun = running > 0 && running + started === this.calls.get(work);
    const ran = started === this.calls.get(work) ? 'started' : 'ran';
    switch (work) {
      case 'changes': {
        const wrote = this.writes === this.calls.get('changes');
        const verb = wrote ? (running > 0 ? 'writing' : 'wrote') : running > 0 ? 'editing' : 'edited';
        return `${verb} ${pick('a file', 'files')}`;
      }
      case 'commands':
        return `${allRun ? 'running' : ran} ${pick('a command', 'commands')}`;
      case 'agents':
        return `${running > 0 ? 'running' : ran} ${pick('an agent', 'agents')}`;
      case 'mcp':
        return pick('used an MCP tool', 'used MCP tools');
      case 'skills':
        return `${running > 0 ? 'reading' : 'read'} ${pick('a skill', 'skills')}`;
      case 'finds':
        return 'searched skills and tools';
      case 'reads':
        return `${allRun ? 'reading' : 'read'} ${pick('a file', 'files')}`;
      case 'searches':
        return allRun ? 'searching' : 'searched';
      case 'web':
        return 'used the web';
      case 'others':
        return pick('used a tool', 'used tools');
    }
  }

  /** What the group did, as a short sentence; `left`: the rows that do not show. Undefined when it did nothing a sentence can say. */
  header(rows: readonly Row[], left: readonly Row[], open: boolean, cols: number): string | undefined {
    const kinds = WORK_ORDER.filter((work) => this.amount(work) > 0).sort(
      (a, b) => Number(b === 'changes') - Number(a === 'changes') || this.amount(b) - this.amount(a),
    );
    const first = kinds.shift();
    if (first === undefined) {
      if (this.otherFailures > 0) {
        const note = `${this.otherFailures} ${this.otherFailures === 1 ? 'call' : 'calls'} failed`;
        return cut(`${note}${preparingNote(this.pending)}`, cols);
      }
      return this.pending > 0
        ? cut(`Preparing ${this.pending} tool call${this.pending === 1 ? '' : 's'}`, cols)
        : undefined;
    }
    const words = this.words(first);
    const lead = `${words[0].toUpperCase()}${words.slice(1)}`;
    const named = kinds.slice(0, HEADER_KINDS - 1);
    const parts = named.map((work) => `, ${this.words(work)}`);
    if (kinds.length > named.length) parts.push(', and more');
    const folded = kinds.slice(named.length).includes('commands');
    const commandsAt = first === 'commands' ? -1 : named.indexOf('commands');
    const hasCommands = first === 'commands' || commandsAt >= 0;
    // The mark says how the commands ended, so it shows only beside them.
    let mark = '';
    if (!folded && this.last && failed(this.last)) mark = ' ✗';
    else if (!folded && this.last && !open && !this.running.get('commands')) mark = ' ✓';
    // The rows that ended on a failed command, and what failed in a row that is left out and does not say so itself.
    let failures = rows.filter((row) => commandFailed(row.call)).length;
    for (const row of left) {
      if (row.call.state === 'running') failures += row.failures;
      else if (failed(row.call) && !commandFailed(row.call)) failures += 1;
    }
    // One alone needs no number beside the mark, when the mark is about that one.
    const same = failures === 1 && rows.some((row) => row.call === this.last);
    const ends = (marked: boolean) => {
      const count = marked && mark === ' ✗' && same ? 0 : failures;
      return `${count > 0 ? ` · ${count} failed` : ''}${preparingNote(this.pending)}`;
    };
    // Too wide: its last parts go first.
    for (let kept = parts.length; kept >= 0; kept--) {
      const beside = hasCommands && !folded && commandsAt < kept;
      const more = kept < parts.length ? ' …' : '';
      const line = `${lead}${parts.slice(0, kept).join('')}${more}${beside ? mark : ''}${ends(beside)}`;
      if (cells(line) <= cols) return line;
    }
    return keepingTail(lead, ends(false), cols);
  }
}

const preparingNote = (calls: number): string =>
  calls === 0 ? '' : ` · preparing ${calls} ${calls === 1 ? 'call' : 'calls'}`;

/** `1st`, `2nd`, `3rd`, `11th`. */
function ordinal(n: number): string {
  const teen = n % 100 > 10 && n % 100 < 14;
  return `${n}${(!teen && ['', 'st', 'nd', 'rd'][n % 10]) || 'th'}`;
}

/** A change's lines as a row says them: ` +4/-28`. */
function counts({ added, removed }: LineChanges): string {
  if (added === 0 && removed === 0) return '';
  if (removed === 0) return ` +${added}`;
  return added === 0 ? ` -${removed}` : ` +${added}/-${removed}`;
}

/** The folders of one search by the parts of their paths that differ, the newest three; `.` for one that named none. */
function folderNames(folders: readonly string[]): string {
  const parts = folders.map((folder) => folder.split('/'));
  let shared = 0;
  while (parts.every((path) => shared < path.length && path[shared] === parts[0][shared])) shared += 1;
  const names = folders.map((folder, i) =>
    folder === '' ? '.' : parts[i].slice(shared).join('/') || baseName(folder),
  );
  const left = names.length - 3;
  return left > 0 ? `+${left}, ${names.slice(left).join(', ')}` : names.join(', ');
}

// ── Widths ──

/** Hangul, kana, han, fullwidth forms and emoji take two cells of a monospaced line. */
const WIDE =
  /\p{Emoji_Presentation}|[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u;

function cells(text: string): number {
  let sum = 0;
  for (const c of text) sum += WIDE.test(c) ? 2 : 1;
  return sum;
}

/** `text` within `cols` cells, ended `…` when it was cut. */
function cut(text: string, cols: number): string {
  if (cells(text) <= cols) return text;
  let out = '';
  let used = 1;
  for (const c of text) {
    used += WIDE.test(c) ? 2 : 1;
    if (used > cols) break;
    out += c;
  }
  return `${out}…`;
}

/** `body` and `tail` within `cols` cells: the body is cut first. */
function keepingTail(body: string, tail: string, cols: number): string {
  const room = cols - cells(tail);
  return room >= BODY_CELLS || cells(body) <= room ? `${cut(body, room)}${tail}` : cut(`${body}${tail}`, cols);
}
