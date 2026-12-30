/**
 * A shell command as a row of the live turn names it: the steps it runs, by program and subcommand.
 *
 * `cd desktop && npm ci --no-audit && npm run build -- --mode production` is `npm ci, npm run build`: no flags,
 * arguments, `cd`, variables, wrappers or output filters. A short one-step command keeps its own text.
 *
 * Ported from 2lab-ai/xfx `src/tools/short_command.rs` (Apache-2.0, © 2lab.ai), which reimplements vercel-labs/fx.
 * It names a command and decides nothing about it: whether one may run is `packages/slack`'s and the policy's.
 *
 * What the port leaves out: xfx reads parts nested deeper than {@link PART_DEPTH} by counting brackets; here such a
 * command is named by what comes before them.
 */

/** How many steps a row names before `+2 more`. */
export const NAMED = 3;
/** The longest text a one-step command keeps in a row. */
export const OWN_TEXT_MAX = 60;
const STEP_MAX = 256;
/** How much of a command is read. A longer one is named by what its start runs. */
export const COMMAND_READ_MAX = 8 * 1024;
/** How deep the steps of a `sh -c` script or a `$( )` are read. */
const SCRIPT_DEPTH = 2;
/** What `$'…'` writes for an escape that a word's end can depend on. */
const ESCAPES: ReadonlyMap<string, string> = new Map([
  ['n', '\n'],
  ['t', '\t'],
  ['r', '\r'],
]);
const PART_DEPTH = 16;
/** What a command that names no program is called. */
export const UNNAMED = 'command';

/** Steps as a row says them: `+2, git status, sed +1 more`. */
export interface Named {
  earlier: number;
  steps: string[];
  more: number;
}

/** The steps one command runs. */
export interface Steps {
  /** The first {@link NAMED}, a step said twice in a row once. */
  first: string[];
  more: number;
  /** Every step once, where it last ran: a row that several commands share names the newest. */
  last: string[];
  /** The command is one step, shown or not. */
  single: boolean;
  hereDocument: boolean;
  /** What it is called when no step can be named. */
  name: string;
}

const words = (list: string): ReadonlySet<string> => new Set(list.split(' '));

/** Programs that change the shell's own state rather than run work. */
const SETUP = words(
  'cd pushd popd export set unset source . true : exit wait trap shopt alias ulimit umask [ [[ test break continue return',
);
/** Shell words that lead into the command after them. */
const LEADING = words('if then else elif do while until !');
/** Shell words whose whole step runs no program of its own. */
const BLOCK = words('for select case esac done fi in function');
/** Programs that run the program after them. */
const WRAPPERS = words('sudo time nohup exec command env builtin nice timeout');
/** The options of a wrapper whose value is the next word. */
const WRAPPER_VALUES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['env', words('-u --unset -C --chdir')],
  ['sudo', words('-u --user -g --group -h --host -p --prompt -C -D --chdir -R --chroot -T -r --role -t --type -U')],
  ['nice', words('-n --adjustment')],
  ['timeout', words('-s --signal -k --kill-after')],
  ['time', words('-f --format -o --output')],
  ['exec', words('-a')],
]);
/** Subcommands after which a word may be a secret itself, as in `vault login <token>`. */
const SECRET_NEXT = words('auth login passwd password passphrase secret token');
/** The options that stand before a program's subcommand and whose value is the next word. */
const EARLY_VALUES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['git', words('-C -c --git-dir --work-tree --namespace --exec-path')],
  ['gh', words('-R --repo')],
]);
/** Programs that only reshape the output of the step before a pipe. */
const FILTERS = words('head tail grep rg egrep fgrep jq sed awk sort uniq wc cut tr tee less more cat column fold nl');
/** Programs whose next words are arguments and not subcommands. */
const PLAIN = words(
  'echo printf cat ls grep rg find fd sed awk head tail sleep rm cp mv mkdir rmdir touch chmod chown ln wc sort uniq cut tr tee xargs which test pwd date curl wget jq diff stat du df ps kill pkill pgrep open tar unzip zip ssh scp rsync file basename dirname realpath readlink seq watch uname whoami',
);
/** Shells whose `-c` runs the script after it. */
const SHELLS = words('sh bash zsh dash ksh');
/** Programs that run a script named by their first argument. */
const INTERPRETERS = words('sh bash zsh dash fish python python3 node bun deno ruby perl php tsx');

/** The programs this reader knows by name. */
export const COMMON_PROGRAMS: ReadonlySet<string> = new Set(
  [SETUP, WRAPPERS, FILTERS, PLAIN, SHELLS, INTERPRETERS].flatMap((known) => [...known]),
);

/** The steps `command` runs, each as `label` writes it: two that read the same are one. */
export function stepsOf(command: string, label: (step: string) => string = (step) => step): Steps {
  const found: Found = { label, first: [], shown: 0, last: new Map(), steps: 0, said: 0, hereDocument: false };
  // Of a longer one the word that is cut is no word, and nobody knows that it is one line.
  const read =
    command.length > COMMAND_READ_MAX ? `${command.slice(0, COMMAND_READ_MAX).replace(/\S+$/, '')}\n` : command;
  collect(read, found, 0, undefined);
  return {
    first: found.first,
    more: found.shown - found.first.length,
    last: [...found.last].sort((a, b) => a[1] - b[1]).map(([step]) => step),
    single: found.steps === 1,
    hereDocument: found.hereDocument,
    name: label(found.name ?? UNNAMED),
  };
}

/** The steps a row names; undefined for a command that keeps `shown`, its own text on one line. */
export function shortSteps(steps: Steps, shown: string): Named | undefined {
  // A here-document's body never shows, however short.
  if (steps.single && shown.length <= OWN_TEXT_MAX && !steps.hereDocument) return undefined;
  if (steps.first.length === 1 && steps.more === 0 && steps.first[0] === shown) return undefined;
  return namedSteps(steps);
}

/** The steps of a command by their names, whatever its length. */
export function namedSteps(steps: Steps): Named {
  return previewSteps(steps) ?? { earlier: 0, steps: [steps.name], more: 0 };
}

/** The steps to name while the model still writes the command, which is never shown as it stands. */
export function previewSteps(steps: Steps): Named | undefined {
  return steps.first.length > 0 ? { earlier: 0, steps: [...steps.first], more: steps.more } : undefined;
}

/** The steps of several commands that share a row: the newest {@link NAMED}, each once where it last ran. */
export function togetherSteps(commands: readonly Steps[]): Named {
  const all = commands.flatMap(({ last, name }) => (last.length === 0 ? [name] : last));
  const newest = [...new Set(all.reverse())];
  return { earlier: Math.max(0, newest.length - NAMED), steps: newest.slice(0, NAMED).reverse(), more: 0 };
}

export function spokenSteps(named: Named): string {
  return `${named.earlier > 0 ? `+${named.earlier}, ` : ''}${named.steps.join(', ')}${named.more > 0 ? ` +${named.more} more` : ''}`;
}

// ── The walk ──

interface Found {
  label: (step: string) => string;
  first: string[];
  /** The steps to show, one said twice in a row counted once. */
  shown: number;
  /** Each step and where it last ran. */
  last: Map<string, number>;
  /** Every step, shown or not. */
  steps: number;
  previous?: string;
  said: number;
  name?: string;
  /** The command, or a script it runs, opens a here-document. */
  hereDocument: boolean;
}

function say(found: Found, step: string): void {
  found.said += 1;
  found.last.set(step, found.said);
  if (found.previous === step) return;
  found.shown += 1;
  if (found.first.length < NAMED) found.first.push(step);
  found.previous = step;
}

/** The functions and variables a script sets, for its later steps and for the scripts it runs. */
interface Scope {
  functions: Set<string>;
  variables: Map<string, string>;
  outer: Scope | undefined;
}

function defines(scope: Scope | undefined, name: string): boolean {
  for (let at = scope; at; at = at.outer) if (at.functions.has(name)) return true;
  return false;
}

/** The program a word runs through a variable the command set, as in `R=~/bin/review; $R status`. */
function programOf(scope: Scope, word: string): string | undefined {
  if (!word.startsWith('$')) return undefined;
  for (let at: Scope | undefined = scope; at; at = at.outer) {
    const value = at.variables.get(word.slice(1));
    if (value === undefined) continue;
    // The shell splits it into words: more than a program, and no name of one.
    if (/\s/.test(value)) return ' ';
    const program = programName(value);
    return program && !program.startsWith('$') ? value : undefined;
  }
  return undefined;
}

interface Word {
  text: string;
  quoted: boolean;
  escaped: boolean;
  /** It holds an expansion, so its text is not all of it. */
  expanded: boolean;
  /** Its last character is a ksh pattern's operator, as the `@` of `@(a|b)`. */
  operator: boolean;
  /** The scripts of its `$( )`. */
  scripts: string[];
}

const SUBCOMMAND = /^[a-z][a-z0-9\-_:]*$/;
/**
 * What a program or a script is called. Any other word where one stands — an address, a quoted line, a list of words —
 * is not one, or not one a row can name.
 */
const NAME = /^(?:\.\/)?[\p{L}\p{N}_.+@~%^$*?-]+$/u;
const named = (word: string): string => (NAME.test(word) ? word : UNNAMED);

function namesProgram(word: Word): boolean {
  return (
    !word.quoted &&
    word.text !== '' &&
    !/^[$-]/.test(word.text) &&
    !assigned(word.text) &&
    !LEADING.has(word.text) &&
    !WRAPPERS.has(word.text)
  );
}

/** Whether a `(` right after it opens an array's words, as in `files=(`. */
function namesArray(word: Word): boolean {
  if (word.quoted || word.escaped || word.expanded) return false;
  const set = assigned(word.text);
  return !!set && set.value === '' && !/^[0-9]/.test(set.name);
}

/** The name and value `word` sets, for one that sets a variable. */
function assigned(word: string): { name: string; value: string } | undefined {
  const at = word.indexOf('=');
  if (at < 0) return undefined;
  const name = word.slice(0, at).replace(/\+$/, '');
  return /^[A-Za-z0-9_]+$/.test(name) ? { name, value: word.slice(at + 1) } : undefined;
}

/** A program by its name: a path's last part, and a script in the current folder as written. */
function programName(path: string): string {
  const slash = path.lastIndexOf('/');
  if (slash === 1 && path.startsWith('./')) return path;
  return path.slice(slash + 1);
}

class Step {
  program = '';
  words: string[] = [];
  /** Its own words are done: a flag, a path or quoted text ended them, or its program takes none. */
  closed = false;
  wrapper: string | undefined;
  /** The next word is an option's value. */
  private skip = false;
  /** A script prints its program, so no word after it is one: it is named by the steps of that script. */
  computed = false;
  /** Its shell only checks what it is given. */
  private checks = false;
  /** `timeout` has its duration. */
  private timed = false;
  /** A loop's header, a block's end or a function's name. */
  dropped = false;
  private scriptNext = false;
  script: string | undefined;
  substitutions: string[] = [];
  /** The variables it sets, for the steps after it when it runs nothing, else for itself alone. */
  sets: Array<{ name: string; value: string }> = [];

  constructor(readonly afterPipe = false) {}

  take(word: Word): void {
    const { text } = word;
    if (this.program === '') {
      if (this.computed || this.skipped()) return;
      if (text === '') this.computed = word.expanded || word.quoted;
      if (text === '' || assigned(text)) return;
      if (this.wrapper === 'command' && /^-p?[vV]/.test(text)) {
        // It asks what the next word is and runs nothing.
        this.program = this.wrapper;
        this.dropped = true;
        this.closed = true;
      } else if (this.wrapper === 'env' && /^(-\w*S|--split-string)/.test(text)) {
        // A whole command in one word.
        this.program = UNNAMED;
        this.closed = true;
      } else if (this.wrapper !== undefined && (text.startsWith('-') || this.takesDuration(text))) {
        const values = WRAPPER_VALUES.get(this.wrapper);
        // `sudo -iu app`: the last of a bundle can take one.
        this.skip =
          !!values && (values.has(text) || (/^-[A-Za-z]{2,}$/.test(text) && values.has(`-${text.slice(-1)}`)));
      } else if (WRAPPERS.has(programName(text))) {
        this.wrapper = programName(text);
      } else if ((!word.quoted && LEADING.has(text)) || text.startsWith('-')) {
        // An option after an expansion names no program.
      } else if (!word.quoted && BLOCK.has(text)) {
        this.program = text;
        this.dropped = true;
        this.closed = true;
      } else {
        this.program = programName(text);
        this.closed = PLAIN.has(this.program) || !NAME.test(this.program);
      }
      return;
    }
    if (this.closed) return;
    if (this.scriptNext) {
      // What a script in it prints is a part of the script.
      if (!this.checks && !word.expanded && !/^\$\w+$/.test(text)) this.script = text;
      this.closed = true;
      return;
    }
    if (this.skipped()) {
      if (text === 'noexec') this.checks = true;
      return;
    }
    if (this.words.length === 0 && text.startsWith('-')) {
      if (!word.quoted && SHELLS.has(this.program)) {
        // `sh -c` and `bash -lc`: the next word is the script. Other options may stand before it: `-e`, `-o pipefail`.
        if (/^-[^-]*n/.test(text)) this.checks = true;
        // It reads its script from the pipe: what follows are that script's own arguments.
        if (/^-[^-]*s/.test(text)) this.closed = true;
        this.scriptNext = /^-[^-]*c/.test(text);
        this.skip = !this.scriptNext && /^-[^-]*o$/i.test(text);
        return;
      }
      const early = EARLY_VALUES.get(this.program);
      if (early) {
        this.skip = early.has(text);
        return;
      }
    }
    if (!word.quoted && !word.expanded && SUBCOMMAND.test(text)) {
      this.words.push(text);
      this.closed = this.words.length === 2 || SECRET_NEXT.has(text);
      return;
    }
    if (this.words.length === 0 && INTERPRETERS.has(this.program) && text !== '' && !text.startsWith('-')) {
      const script = programName(text).replace(/^\.\//, '');
      if (NAME.test(script)) this.words.push(script);
    }
    this.closed = true;
  }

  private takesDuration(text: string): boolean {
    if (this.wrapper !== 'timeout' || this.timed || !/^[0-9][0-9.]*[smhd]?$/.test(text)) return false;
    this.timed = true;
    return true;
  }

  private skipped(): boolean {
    const was = this.skip;
    this.skip = false;
    return was;
  }

  spoken(): string {
    const step = [named(this.program), ...this.words].join(' ');
    return step.length > STEP_MAX ? `${step.slice(0, STEP_MAX)}…` : step;
  }
}

/** Follows the `case` blocks of a script: the words up to a branch's `)` are its pattern, which runs and closes nothing. */
class Cases {
  private open = 0;
  private header = false;
  private pattern = false;

  /** Whether `token` is a block's own and no command's. `first`: a command could start with it. */
  has(token: Token, first: boolean): boolean {
    const word = token.is === 'word' && !token.word.quoted ? token.word.text : '';
    const end = token.is === 'break' ? token.end : undefined;
    if (this.pattern) {
      if (word === 'esac') this.open -= 1;
      if (word === 'esac' || end === 'close') this.pattern = false;
      return true;
    }
    if (this.header && word === 'in') {
      this.header = false;
      this.open += 1;
      this.pattern = true;
      return true;
    }
    if (first && word === 'case') this.header = true;
    if (first && word === 'esac' && this.open > 0) this.open -= 1;
    if (end === 'case' && this.open > 0) this.pattern = true;
    return false;
  }
}

/** Reads the steps of `command` into `found`. */
function collect(command: string, found: Found, depth: number, outer: Scope | undefined): void {
  const reader = new Reader(command);
  let scope: Scope = { functions: new Set(), variables: new Map(), outer };
  const cases = new Cases();
  let step = new Step();
  for (;;) {
    const token = reader.next();
    if (token.is === 'end') {
      found.hereDocument ||= reader.hereDocument;
      finish(step, found, depth, scope);
      return;
    }
    if (cases.has(token, step.program === '')) {
      finish(step, found, depth, scope);
      step = new Step();
    } else if (token.is === 'break') {
      finish(step, found, depth, scope);
      // A pipe goes on over the end of its line.
      const goesOn = token.end === 'other' && step.afterPipe && step.program === '' && step.wrapper === undefined;
      // What a subshell sets is not set after it.
      if (token.end === 'open') scope = { functions: new Set(), variables: new Map(), outer: scope };
      else if (token.end === 'close' && scope.outer && scope.outer !== outer) scope = scope.outer;
      step = new Step(token.end === 'pipe' || goesOn);
    } else if (token.is === 'function') {
      if (step.program !== '' && step.words.length === 0 && !step.dropped) {
        scope.functions.add(step.program);
        step.dropped = true;
      } else {
        finish(step, found, depth, scope);
        step = new Step();
      }
    } else if (token.is === 'redirect') {
      // Its target is not one of the step's words.
      step.substitutions.push(...(reader.peekWord()?.scripts ?? []));
    } else {
      const { word } = token;
      step.substitutions.push(...word.scripts);
      const names = depth === 0 && found.name === undefined && step.program === '' && namesProgram(word);
      if (step.program === '' && !word.quoted && word.text === 'function') {
        const named = reader.peekWord();
        if (named) scope.functions.add(named.text);
        step.program = word.text;
        step.dropped = true;
        step.closed = true;
        continue;
      }
      // What stands in `[[ ]]` is no command: its `&&` ends nothing.
      if (step.program === '' && !word.quoted && word.text === '[[') reader.skipTest();
      if (step.program === '') {
        const set = assigned(word.text);
        if (set) step.sets.push(set);
        const program = programOf(scope, word.text);
        if (program !== undefined) {
          word.text = program;
          word.quoted = false;
        }
      }
      step.take(word);
      if (names && step.program !== '' && !step.dropped) found.name = named(step.program);
    }
  }
}

/** Writes down a step that has ended. */
function finish(step: Step, found: Found, depth: number, scope: Scope): void {
  // A step that only sets variables, and a loop's word list, run the commands in their `$( )`, which show. One in a
  // program's own arguments is part of them.
  const setsOnly = step.program === '' && step.wrapper === undefined;
  if ((setsOnly || step.program === 'for' || step.program === 'select') && depth < SCRIPT_DEPTH) {
    for (const script of step.substitutions) collect(script, found, depth + 1, scope);
  }
  if (setsOnly) {
    for (const { name, value } of step.sets) scope.variables.set(name, value);
    return;
  }
  if (step.script !== undefined && depth < SCRIPT_DEPTH) {
    const before = found.said;
    collect(step.script, found, depth + 1, scope);
    if (found.said > before) return;
  }
  found.steps += 1;
  if (
    step.dropped ||
    step.program === '' ||
    SETUP.has(step.program) ||
    // A call of a function the command defined runs its body, which shows.
    defines(scope, step.program) ||
    (step.afterPipe && FILTERS.has(step.program))
  ) {
    return;
  }
  say(found, found.label(step.spoken()));
}

// ── The reader ──

type Break = 'pipe' | 'case' | 'open' | 'close' | 'other';
type Token =
  | { is: 'word'; word: Word }
  /** A redirection, whose target is the next word. */
  | { is: 'redirect' }
  /** The empty `()` of a function. */
  | { is: 'function' }
  | { is: 'break'; end: Break }
  | { is: 'end' };

const CONTROLS: ReadonlyArray<readonly [string, Break]> = [
  [';;&', 'case'],
  [';;', 'case'],
  [';&', 'case'],
  ['||', 'other'],
  ['|&', 'pipe'],
  ['|', 'pipe'],
  ['&&', 'other'],
  [')', 'close'],
];
const REDIRECTS = ['<<<', '<&', '<>', '>>', '>|', '>&', '<', '>'];

/** A command read word by word, as a shell reads it: a `\` before a newline joins the lines. */
class Reader {
  private at = 0;
  /** On one line, a here-document's body follows the words of the line that opens it. */
  private readonly oneLine: boolean;
  /** The next word is a redirection's target. */
  private target = false;
  /** A command can start with the next word: only there are `{` and `}` the shell's own. */
  private first = true;
  /** The next word is a function's name. */
  private names = false;
  private depth = 0;
  private documents: Array<{ delimiter: string; quoted: boolean; stripsTabs: boolean }> = [];
  hereDocument = false;

  constructor(private readonly text: string) {
    this.oneLine = !text.includes('\n');
  }

  private joined(from: number): number {
    let at = from;
    while (this.text.startsWith('\\\n', at)) at += 2;
    return at;
  }

  /** Where `operator` ends when it starts at the reader. A line continuation may stand between its characters. */
  private operator(operator: string): number | undefined {
    let at = this.at;
    for (let i = 0; i < operator.length; i++) {
      if (i > 0) at = this.joined(at);
      if (this.text[at] !== operator[i]) return undefined;
      at += 1;
    }
    return at;
  }

  /** The next word, when the next token is one. */
  peekWord(): Word | undefined {
    const { at, target, first, documents } = this;
    const token = this.next();
    if (token.is === 'word') return token.word;
    this.at = at;
    this.target = target;
    this.first = first;
    this.documents = documents;
    return undefined;
  }

  next(): Token {
    const first = this.first;
    const token = this.token(first);
    if (token.is === 'word') {
      const { text, quoted } = token.word;
      // `function` has its name next, and then the body.
      const leads = LEADING.has(text) || text === 'time' || text === 'function' || this.names;
      this.first = first && !quoted && leads;
      this.names = first && !quoted && text === 'function';
    } else if (token.is !== 'redirect') this.first = true;
    return token;
  }

  private token(first: boolean): Token {
    const target = this.target;
    this.target = false;
    for (;;) {
      this.at = this.joined(this.at);
      const c = this.text[this.at];
      if (c === undefined) return { is: 'end' };
      if (c === ' ' || c === '\t') this.at += 1;
      else if (c === '\n') {
        this.at += 1;
        this.skipDocuments();
        return { is: 'break', end: 'other' };
      } else if (c === '#') {
        // It starts a word, so it starts a comment.
        this.at = this.find('\n', this.at);
      } else if (';|&)'.includes(c) || (c === '}' && first && this.standsAlone())) return this.control();
      else if (c === '(') {
        const end = this.emptyParens();
        if (end !== undefined) {
          this.at = end;
          return { is: 'function' };
        }
        const arithmetic = this.operator('((');
        if (arithmetic !== undefined) {
          // `((i++))`, and the header of `for ((;;))`: no word of it is a program.
          this.at = arithmetic;
          this.skipPlain('(', ')', 2);
          return { is: 'break', end: 'other' };
        }
        this.at += 1;
        return { is: 'break', end: 'open' };
      } else if (c === '{' && first && this.standsAlone()) {
        this.at += 1;
        return { is: 'break', end: 'other' };
      } else if ((c === '<' || c === '>') && !this.opensProcess()) {
        const token = this.redirect();
        if (token) return token;
      } else {
        const from = this.at;
        const word = this.word(target);
        // The `2` of `2>&1`.
        const after = this.text[this.at];
        if ((after === '<' || after === '>') && !word.quoted && /^[0-9]+$/.test(word.text)) continue;
        // Nothing here is read as a word: go on, so the walk always ends.
        if (this.at === from) this.at += 1;
        return { is: 'word', word };
      }
    }
  }

  /** How long the `{a,b}` at the reader is; 0 when it is no such thing, and the brace a character like any other. */
  private expansion(): number {
    const stop = /[\s;|&<>(){}"'`$\\]/g;
    stop.lastIndex = this.at + 1;
    const end = stop.exec(this.text);
    return end?.[0] === '}' ? end.index + 1 - this.at : 0;
  }

  /** The character at the reader is a word of its own. */
  private standsAlone(): boolean {
    return /^[\s;|&()<>]?$/.test(this.text[this.at + 1] ?? '');
  }

  private control(): Token {
    for (const [operator, end] of CONTROLS) {
      const past = this.operator(operator);
      if (past !== undefined) {
        this.at = past;
        return { is: 'break', end };
      }
    }
    for (const operator of ['&>>', '&>']) {
      const past = this.operator(operator);
      if (past !== undefined) {
        this.at = past;
        this.target = true;
        return { is: 'redirect' };
      }
    }
    this.at += 1;
    return { is: 'break', end: 'other' };
  }

  /** Reads a redirection. Undefined for a here-document, which leaves nothing of itself in its step. */
  private redirect(): Token | undefined {
    if (this.operator('<<<') === undefined) {
      const past = this.operator('<<');
      if (past !== undefined) return this.document(past) ? { is: 'break', end: 'other' } : undefined;
    }
    for (const operator of REDIRECTS) {
      const past = this.operator(operator);
      if (past !== undefined) {
        this.at = past;
        break;
      }
    }
    this.target = true;
    return { is: 'redirect' };
  }

  /** Whether the `<` or `>` at the reader opens a `<( )` or `>( )`, which is part of a word. */
  private opensProcess(): boolean {
    return this.operator('<(') !== undefined || this.operator('>(') !== undefined;
  }

  /** Past the `()` at the reader, when it holds blanks at most. */
  private emptyParens(): number | undefined {
    let at = this.joined(this.at + 1);
    while (this.text[at] === ' ' || this.text[at] === '\t') at = this.joined(at + 1);
    return this.text[at] === ')' ? at + 1 : undefined;
  }

  /** The word at the reader. `target`: it is a redirection's, which assigns nothing. */
  private word(target: boolean): Word {
    const word: Word = { text: '', quoted: false, escaped: false, expanded: false, operator: false, scripts: [] };
    const expanded = () => {
      word.expanded = true;
      word.operator = false;
    };
    for (;;) {
      this.at = this.joined(this.at);
      const c = this.text[this.at];
      if (c === undefined || ' \t\n;|&)'.includes(c)) return word;
      if (c === '<' || c === '>') {
        if (!this.opensProcess()) return word;
        this.at = this.joined(this.at + 1) + 1;
        this.skipScript();
        expanded();
      } else if (c === '(') {
        if (!target && namesArray(word)) {
          this.at += 1;
          this.skipScript();
          return word;
        }
        // A pattern or a glob qualifier of the word, as in `@(a|b)` and `test(N)`, but not a function's `()`.
        const empty = this.emptyParens() !== undefined;
        if (this.at + 1 === this.text.length || (empty && !word.operator)) return word;
        this.at += 1;
        this.skipPlain('(', ')', 1);
        expanded();
      } else if (c === "'") {
        const end = this.find("'", this.at + 1);
        word.text += this.text.slice(this.at + 1, end);
        word.quoted = true;
        word.operator = false;
        this.at = Math.min(end + 1, this.text.length);
      } else if (c === '"') this.doubleQuoted(word);
      else if (c === '\\') {
        word.text += this.text[this.at + 1] ?? '';
        word.escaped = true;
        word.operator = false;
        this.at = Math.min(this.at + 2, this.text.length);
      } else if (c === '`') this.backquoted(word);
      else if (c === '$') this.dollar(word, false);
      else if (c === '{' && this.expansion() > 0) {
        this.at += this.expansion();
        expanded();
      } else {
        word.text += c;
        word.operator = '@?*+!'.includes(c);
        this.at += 1;
      }
    }
  }

  private doubleQuoted(word: Word): void {
    word.quoted = true;
    word.operator = false;
    this.at += 1;
    for (;;) {
      this.at = this.joined(this.at);
      const c = this.text[this.at];
      if (c === undefined) return;
      if (c === '"') {
        this.at += 1;
        return;
      }
      if (c === '\\') {
        const next = this.text[this.at + 1];
        if (next === undefined || !'$`"\\'.includes(next)) word.text += '\\';
        word.text += next ?? '';
        this.at = Math.min(this.at + 2, this.text.length);
      } else if (c === '`') this.backquoted(word);
      else if (c === '$') this.dollar(word, true);
      else {
        word.text += c;
        this.at += 1;
      }
    }
  }

  /** A `` `script` ``, which is a `$( )` in the older spelling. */
  private backquoted(word: Word): void {
    const start = this.at + 1;
    let end = start;
    while (end < this.text.length && this.text[end] !== '`') end += this.text[end] === '\\' ? 2 : 1;
    word.scripts.push(this.text.slice(start, end));
    word.expanded = true;
    word.operator = false;
    this.at = Math.min(end + 1, this.text.length);
  }

  /** What the `$` at the reader opens. */
  private dollar(word: Word, inQuotes: boolean): void {
    word.operator = false;
    const arithmetic = this.operator('$((');
    const script = this.operator('$(');
    const braces = this.operator('${');
    if (arithmetic !== undefined) {
      this.at = arithmetic;
      this.skipPlain('(', ')', 2);
      word.expanded = true;
    } else if (script !== undefined) {
      this.at = script;
      const closed = this.skipScript();
      word.scripts.push(this.text.slice(script, closed ? this.at - 1 : this.at));
      word.expanded = true;
    } else if (braces !== undefined) {
      this.at = braces;
      this.skipPlain('{', '}', 1);
      const inner = this.text.slice(braces, this.at).replace(/}+$/, '');
      if (/^[A-Za-z0-9_]+$/.test(inner)) word.text += `$${inner}`;
      else word.expanded = true;
    } else if (!inQuotes && this.text[this.at + 1] === "'") {
      // `$'it\'s'`: a `\` quotes the character after it here.
      this.at += 2;
      word.quoted = true;
      while (this.at < this.text.length) {
        const c = this.text[this.at];
        this.at += 1;
        if (c === "'") return;
        if (c === '\\') {
          const next = this.text[this.at] ?? '';
          // One this does not know: the word's text is not all of it.
          if (!ESCAPES.has(next) && !`'"\\?`.includes(next)) word.expanded = true;
          word.text += ESCAPES.get(next) ?? next;
          this.at += 1;
        } else word.text += c;
      }
    } else {
      this.at += 1;
      word.text += '$';
    }
  }

  /** Past the `]]` of the test whose `[[` was just read. */
  skipTest(): void {
    for (;;) {
      const token = this.next();
      if (token.is === 'end') return;
      if (token.is === 'word' && !token.word.quoted && !token.word.escaped && token.word.text === ']]') return;
    }
  }

  /** Past the `)` that ends the script the reader is in, and whether one does. */
  private skipScript(): boolean {
    if (this.depth === PART_DEPTH) return this.giveUp();
    this.depth += 1;
    const { target, documents, names } = this;
    this.target = false;
    this.first = true;
    this.names = false;
    // A line that ends in here ends no line of the script around it: that one's here-documents still wait.
    this.documents = [];
    const cases = new Cases();
    let first = true;
    let open = 0;
    let closed = false;
    for (;;) {
      const token = this.next();
      if (token.is === 'end') break;
      if (cases.has(token, first)) {
        first = true;
        continue;
      }
      if (token.is === 'word') first = first && !token.word.quoted && LEADING.has(token.word.text);
      if (token.is !== 'break') continue;
      first = true;
      if (token.end === 'open') open += 1;
      else if (token.end === 'close') {
        if (open === 0) {
          closed = true;
          break;
        }
        open -= 1;
      }
    }
    this.target = target;
    this.names = names;
    this.documents = [...documents, ...this.documents];
    this.depth -= 1;
    return closed;
  }

  /**
   * Past the `close` that ends a part whose words are no command's — arithmetic, a pattern, `${ }` — `open` of which
   * are open: a `#` in one starts no comment, a `<<` opens no document and a line's end begins none.
   */
  private skipPlain(open: string, close: string, count: number): void {
    if (this.depth === PART_DEPTH) {
      this.giveUp();
      return;
    }
    this.depth += 1;
    const inside: Word = { text: '', quoted: false, escaped: false, expanded: false, operator: false, scripts: [] };
    let left = count;
    while (this.at < this.text.length) {
      const c = this.text[this.at];
      if (c === "'") this.at = Math.min(this.find("'", this.at + 1) + 1, this.text.length);
      else if (c === '"') this.doubleQuoted(inside);
      else if (c === '\\') this.at = Math.min(this.at + 2, this.text.length);
      else if (c === '$' && this.operator('$(') !== undefined) this.dollar(inside, true);
      else {
        this.at += 1;
        if (c === open) left += 1;
        else if (c === close) {
          left -= 1;
          if (left === 0) break;
        }
      }
    }
    this.depth -= 1;
  }

  /** A part too deep to read: nothing after it is named. */
  private giveUp(): boolean {
    this.at = this.text.length;
    return false;
  }

  /** The line at the reader, read. */
  private line(): string {
    const end = this.find('\n', this.at);
    const line = this.text.slice(this.at, end);
    this.at = Math.min(end + 1, this.text.length);
    return line;
  }

  private find(c: string, from: number): number {
    const at = this.text.indexOf(c, from);
    return at < 0 ? this.text.length : at;
  }

  /**
   * Reads a here-document's delimiter, whose `<<` ends at `past`, and says whether its body is over too: in a command on
   * one line it follows, up to the delimiter as a word of its own or to the end.
   */
  private document(past: number): boolean {
    this.at = this.joined(past);
    const stripsTabs = this.text[this.at] === '-';
    this.at = this.joined(this.at + (stripsTabs ? 1 : 0));
    while (this.text[this.at] === ' ' || this.text[this.at] === '\t') this.at = this.joined(this.at + 1);
    const from = this.at;
    const { delimiter, quoted } = this.delimiter();
    // `<<''` has one, an empty line.
    if (this.at === from) return false;
    this.hereDocument = true;
    if (!this.oneLine) {
      this.documents.push({ delimiter, quoted, stripsTabs });
      return false;
    }
    for (
      let at = delimiter === '' ? -1 : this.text.indexOf(` ${delimiter}`, this.at);
      at >= 0;
      at = this.text.indexOf(` ${delimiter}`, at + 1)
    ) {
      const end = at + 1 + delimiter.length;
      if (this.text[end] === undefined || this.text[end] === ' ') {
        this.at = end;
        return true;
      }
    }
    this.at = this.text.length;
    return true;
  }

  /** The delimiter at the reader: one word, its quotes and escapes taken out; and whether it had any. */
  private delimiter(): { delimiter: string; quoted: boolean } {
    let delimiter = '';
    let quoted = false;
    let quote = '';
    for (; this.at < this.text.length; this.at += 1) {
      const c = this.text[this.at];
      const next = this.text[this.at + 1];
      if (c === '\n' && quote === '') break;
      // A `\` before a line's end joins the lines; any other one quotes.
      if (c === "'" || c === '"' || (c === '\\' && next !== '\n')) quoted = true;
      if (c === '\\' && quote !== "'") {
        // In double quotes a `\` stays before most characters.
        if (quote === '"' && next !== undefined && !'\n"\\$`'.includes(next)) delimiter += c;
        else {
          this.at += 1;
          if (next !== undefined && next !== '\n') delimiter += next;
        }
      } else if (quote !== '' && c === quote) quote = '';
      else if (quote === '' && (c === "'" || c === '"')) quote = c;
      else if (quote === '' && ' \t;&|()<>'.includes(c)) break;
      // How `$'…'` spells a character this does not know, nor what it is in `$(…)`, and one of two lines ends no
      // document it can find: nothing after it is read.
      else if (
        c === '\n' ||
        (quote === '' && (c === '`' || (c === '$' && (next === '(' || /^\$'[^']*\\/.test(this.text.slice(this.at))))))
      ) {
        this.at = this.text.length;
        return { delimiter: ' ', quoted: true };
      }
      // The `$` of `$'END'` is part of its quotes.
      else if (quote === '' && c === '$' && (next === "'" || next === '"')) continue;
      else delimiter += c;
    }
    this.at = Math.min(this.at, this.text.length);
    return { delimiter, quoted };
  }

  /** Past the bodies of the documents the line before opened, each up to and with its delimiter's line. */
  private skipDocuments(): void {
    const documents = this.documents;
    this.documents = [];
    for (const { delimiter, quoted, stripsTabs } of documents) {
      while (this.at < this.text.length) {
        let line = this.line();
        // Without quotes around the delimiter, a line that ends in a `\` goes on.
        while (!quoted && this.at < this.text.length && /(?<!\\)(?:\\\\)*\\$/.test(line)) {
          line = line.slice(0, -1) + this.line();
        }
        if ((stripsTabs ? line.replace(/^\t+/, '') : line) === delimiter) break;
      }
    }
  }
}
