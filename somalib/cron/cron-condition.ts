/**
 * Cron conditions and prompt values — a small filter language, in the spirit of a packet filter.
 *
 * A job's `condition` (e.g. `claude.subscriptions > 5.0`) is checked before each SCHEDULED fire: true fires,
 * false skips the fire and says why in the history. A job's prompt can carry values the same language computes
 * at fire time: `최대 이슈 갯수: ${ MAX(5, claude.subscriptions) }`.
 *
 * Grammar, loosest first (Wireshark display-filter semantics: `!a > 1` is `!(a > 1)`):
 *   or      := and (('||' | 'or') and)*
 *   and     := not (('&&' | 'and') not)*
 *   not     := ('!' | 'not') not | compare
 *   compare := sum [ ('==' | '!=' | '>' | '>=' | '<' | '<=' | eq ne gt ge lt le) sum
 *                  | 'in' '{' item ((',')? item)* '}' ]          item := sum ['..' sum]
 *   sum     := product (('+' | '-') product)*
 *   product := unary (('*' | '/' | '%') unary)*
 *   unary   := '-' unary | primary
 *   primary := number | true | false | variable | FUNCTION '(' or (',' or)* ')' | '(' or ')'
 *
 * Two types, checked before anything runs: number and boolean. Comparisons and `in` read numbers, `&&` `||` `!`
 * read booleans, a condition must be a boolean. Variables are numbers from {@link CRON_VARIABLES}; names and
 * function names are case-insensitive. Pure: no I/O — the host reads the values (src/cron-condition-vars.ts).
 */

export type CronValue = number | boolean;
type ValueType = 'number' | 'boolean';

type CompareOp = '==' | '!=' | '>' | '>=' | '<' | '<=';
type ArithOp = '+' | '-' | '*' | '/' | '%';

export type CronExprNode =
  | { kind: 'num'; value: number; pos: number }
  | { kind: 'bool'; value: boolean; pos: number }
  | { kind: 'var'; name: string; pos: number }
  | { kind: 'call'; fn: string; args: CronExprNode[]; pos: number }
  | { kind: 'neg'; arg: CronExprNode; pos: number }
  | { kind: 'not'; arg: CronExprNode; pos: number }
  | { kind: 'logic'; op: '&&' | '||'; left: CronExprNode; right: CronExprNode; pos: number }
  | { kind: 'compare'; op: CompareOp; left: CronExprNode; right: CronExprNode; pos: number }
  | { kind: 'arith'; op: ArithOp; left: CronExprNode; right: CronExprNode; pos: number }
  | { kind: 'in'; arg: CronExprNode; items: { from: CronExprNode; to?: CronExprNode }[]; pos: number };

/** A condition or a prompt value that cannot be read, type-checked or computed. `pos` is 0-based in its source. */
export class CronExprError extends Error {
  constructor(
    message: string,
    readonly pos?: number,
  ) {
    super(message);
    this.name = 'CronExprError';
  }
}

/**
 * Every variable a condition or a prompt value can read, all numbers. The capacity ones are llmux's, in the
 * dashboard's unit: max accounts' worth (계정분 — a provider's top plan = 1), read when the fire is checked.
 */
export const CRON_VARIABLES: readonly { name: string; about: string }[] = [
  ...['claude', 'codex'].flatMap((group) => [
    { name: `${group}.subscriptions`, about: `${group} subscription capacity usable now, in max accounts' worth` },
    {
      name: `${group}.week`,
      about: `${group} capacity left this week (blocked accounts included), in max accounts' worth`,
    },
    { name: `${group}.total`, about: `${group} counted accounts, in max accounts' worth (the 100% line)` },
    { name: `${group}.percent`, about: `${group}.subscriptions as a percentage of ${group}.total (0–100)` },
    { name: `${group}.accounts`, about: `number of ${group} accounts in llmux` },
  ]),
  ...['kst', 'utc'].flatMap((zone) => [
    { name: `${zone}.hour`, about: `${zone.toUpperCase()} hour of the fire (0–23)` },
    { name: `${zone}.minute`, about: `${zone.toUpperCase()} minute of the fire (0–59)` },
    { name: `${zone}.weekday`, about: `${zone.toUpperCase()} weekday of the fire (0 = Sunday … 6 = Saturday)` },
    { name: `${zone}.day`, about: `${zone.toUpperCase()} day of the month (1–31)` },
    { name: `${zone}.month`, about: `${zone.toUpperCase()} month (1–12)` },
  ]),
];

const KNOWN_VARIABLES = new Set(CRON_VARIABLES.map((v) => v.name));
/** The first part of every variable — what marks `${…}` in a prompt as a value to compute. */
const VARIABLE_ROOTS = [...new Set(CRON_VARIABLES.map((v) => v.name.split('.')[0]))];

/** Functions: name → [min args, max args]. All take and return numbers. */
const FUNCTIONS: Record<string, [number, number]> = {
  max: [1, 32],
  min: [1, 32],
  abs: [1, 1],
  floor: [1, 1],
  ceil: [1, 1],
  round: [1, 2],
};

/** Longest a condition (or one prompt value) may be. */
export const CRON_CONDITION_MAX = 500;

// --- Lexer ---

type Tok =
  | { t: 'num'; v: number; pos: number }
  | { t: 'id'; v: string; pos: number }
  | { t: 'op'; v: string; pos: number }
  | { t: 'end'; pos: number };

const WORD_OPS: Record<string, string> = {
  and: '&&',
  or: '||',
  not: '!',
  eq: '==',
  ne: '!=',
  gt: '>',
  ge: '>=',
  lt: '<',
  le: '<=',
  in: 'in',
};
const SYMBOLS = [
  '&&',
  '||',
  '==',
  '!=',
  '>=',
  '<=',
  '..',
  '>',
  '<',
  '!',
  '+',
  '-',
  '*',
  '/',
  '%',
  '(',
  ')',
  '{',
  '}',
  ',',
];

function lex(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(c)) {
      const m = /^[0-9]+(\.[0-9]+)?/.exec(src.slice(i))!;
      const v = Number(m[0]);
      if (!Number.isFinite(v)) throw new CronExprError(`number at ${i + 1} is too large`, i);
      toks.push({ t: 'num', v, pos: i });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*/.exec(src.slice(i))!;
      const word = m[0].toLowerCase();
      if (WORD_OPS[word]) toks.push({ t: 'op', v: WORD_OPS[word], pos: i });
      else toks.push({ t: 'id', v: word, pos: i });
      i += m[0].length;
      continue;
    }
    const sym = SYMBOLS.find((s) => src.startsWith(s, i));
    if (sym) {
      toks.push({ t: 'op', v: sym, pos: i });
      i += sym.length;
      continue;
    }
    if (c === '=') throw new CronExprError(`'=' at ${i + 1} is not an operator — use ==`, i);
    throw new CronExprError(`unexpected '${c}' at ${i + 1}`, i);
  }
  toks.push({ t: 'end', pos: src.length });
  return toks;
}

// --- Parser ---

const COMPARE_OPS = new Set(['==', '!=', '>', '>=', '<', '<=']);

class Parser {
  private at = 0;
  constructor(private readonly toks: Tok[]) {}

  parse(): CronExprNode {
    const node = this.or();
    const next = this.peek();
    if (next.t !== 'end') throw new CronExprError(`unexpected ${describe(next)} at ${next.pos + 1}`, next.pos);
    return node;
  }

  private peek(): Tok {
    return this.toks[this.at];
  }
  private isOp(v: string): boolean {
    const tok = this.peek();
    return tok.t === 'op' && tok.v === v;
  }
  private take(): Tok {
    return this.toks[this.at++];
  }
  private expect(v: string): Tok {
    const tok = this.peek();
    if (!(tok.t === 'op' && tok.v === v)) {
      throw new CronExprError(`expected '${v}' at ${tok.pos + 1}, found ${describe(tok)}`, tok.pos);
    }
    return this.take();
  }

  private or(): CronExprNode {
    let left = this.and();
    while (this.isOp('||')) {
      const pos = this.take().pos;
      left = { kind: 'logic', op: '||', left, right: this.and(), pos };
    }
    return left;
  }
  private and(): CronExprNode {
    let left = this.not();
    while (this.isOp('&&')) {
      const pos = this.take().pos;
      left = { kind: 'logic', op: '&&', left, right: this.not(), pos };
    }
    return left;
  }
  private not(): CronExprNode {
    if (this.isOp('!')) {
      const pos = this.take().pos;
      return { kind: 'not', arg: this.not(), pos };
    }
    return this.compare();
  }
  private compare(): CronExprNode {
    const left = this.sum();
    const tok = this.peek();
    if (tok.t === 'op' && COMPARE_OPS.has(tok.v)) {
      this.take();
      const node: CronExprNode = { kind: 'compare', op: tok.v as CompareOp, left, right: this.sum(), pos: tok.pos };
      const after = this.peek();
      if (after.t === 'op' && (COMPARE_OPS.has(after.v) || after.v === 'in')) {
        throw new CronExprError(`comparisons do not chain (at ${after.pos + 1}) — join them with &&`, after.pos);
      }
      return node;
    }
    if (tok.t === 'op' && tok.v === 'in') {
      this.take();
      this.expect('{');
      const items: { from: CronExprNode; to?: CronExprNode }[] = [];
      while (!this.isOp('}')) {
        if (items.length > 0 && this.isOp(',')) this.take();
        const from = this.sum();
        if (this.isOp('..')) {
          this.take();
          items.push({ from, to: this.sum() });
        } else {
          items.push({ from });
        }
        if (this.peek().t === 'end') throw new CronExprError(`'{' at ${tok.pos + 1} is never closed`, tok.pos);
      }
      this.expect('}');
      if (items.length === 0) throw new CronExprError(`empty set after 'in' at ${tok.pos + 1}`, tok.pos);
      return { kind: 'in', arg: left, items, pos: tok.pos };
    }
    return left;
  }
  private sum(): CronExprNode {
    let left = this.product();
    while (this.isOp('+') || this.isOp('-')) {
      const tok = this.take();
      left = {
        kind: 'arith',
        op: tok.t === 'op' ? (tok.v as ArithOp) : '+',
        left,
        right: this.product(),
        pos: tok.pos,
      };
    }
    return left;
  }
  private product(): CronExprNode {
    let left = this.unary();
    while (this.isOp('*') || this.isOp('/') || this.isOp('%')) {
      const tok = this.take();
      left = { kind: 'arith', op: tok.t === 'op' ? (tok.v as ArithOp) : '*', left, right: this.unary(), pos: tok.pos };
    }
    return left;
  }
  private unary(): CronExprNode {
    if (this.isOp('-')) {
      const pos = this.take().pos;
      return { kind: 'neg', arg: this.unary(), pos };
    }
    return this.primary();
  }
  private primary(): CronExprNode {
    const tok = this.take();
    if (tok.t === 'num') return { kind: 'num', value: tok.v, pos: tok.pos };
    if (tok.t === 'id') {
      if (tok.v === 'true' || tok.v === 'false') return { kind: 'bool', value: tok.v === 'true', pos: tok.pos };
      if (this.isOp('(')) {
        if (!FUNCTIONS[tok.v]) {
          throw new CronExprError(
            `unknown function '${tok.v.toUpperCase()}' at ${tok.pos + 1} — use ${Object.keys(FUNCTIONS)
              .map((f) => f.toUpperCase())
              .join(', ')}`,
            tok.pos,
          );
        }
        this.take();
        const args: CronExprNode[] = [];
        if (!this.isOp(')')) {
          args.push(this.or());
          while (this.isOp(',')) {
            this.take();
            args.push(this.or());
          }
        }
        this.expect(')');
        return { kind: 'call', fn: tok.v, args, pos: tok.pos };
      }
      return { kind: 'var', name: tok.v, pos: tok.pos };
    }
    if (tok.t === 'op' && tok.v === '(') {
      const inner = this.or();
      this.expect(')');
      return inner;
    }
    throw new CronExprError(
      tok.t === 'end' ? 'the expression ends too early' : `unexpected ${describe(tok)} at ${tok.pos + 1}`,
      tok.pos,
    );
  }
}

function describe(tok: Tok): string {
  if (tok.t === 'end') return 'the end';
  if (tok.t === 'num') return `number ${tok.v}`;
  return `'${tok.v}'`;
}

/** Parse an expression. Throws {@link CronExprError}. */
export function parseCronExpr(src: string): CronExprNode {
  if (src.length > CRON_CONDITION_MAX) throw new CronExprError(`longer than ${CRON_CONDITION_MAX} characters`);
  if (!src.trim()) throw new CronExprError('empty expression');
  return new Parser(lex(src)).parse();
}

// --- Types ---

function typeError(node: CronExprNode, message: string): never {
  throw new CronExprError(`${message} (at ${node.pos + 1})`, node.pos);
}

/** The expression's type; throws on a type error or a name that is not a variable. */
export function cronExprType(node: CronExprNode): ValueType {
  const expect = (n: CronExprNode, want: ValueType, what: string) => {
    const got = cronExprType(n);
    if (got !== want) typeError(n, `${what} needs a ${want}, not a ${got}`);
  };
  switch (node.kind) {
    case 'num':
      return 'number';
    case 'bool':
      return 'boolean';
    case 'var':
      if (!KNOWN_VARIABLES.has(node.name)) {
        typeError(node, `unknown variable '${node.name}' — known: ${CRON_VARIABLES.map((v) => v.name).join(', ')}`);
      }
      return 'number';
    case 'call': {
      const [min, max] = FUNCTIONS[node.fn];
      if (node.args.length < min || node.args.length > max) {
        typeError(
          node,
          `${node.fn.toUpperCase()} takes ${min === max ? min : `${min}–${max}`} argument${max === 1 ? '' : 's'}`,
        );
      }
      for (const arg of node.args) expect(arg, 'number', `${node.fn.toUpperCase()}`);
      return 'number';
    }
    case 'neg':
      expect(node.arg, 'number', "'-'");
      return 'number';
    case 'not':
      expect(node.arg, 'boolean', "'!'");
      return 'boolean';
    case 'logic':
      expect(node.left, 'boolean', `'${node.op}'`);
      expect(node.right, 'boolean', `'${node.op}'`);
      return 'boolean';
    case 'arith':
      expect(node.left, 'number', `'${node.op}'`);
      expect(node.right, 'number', `'${node.op}'`);
      return 'number';
    case 'compare': {
      const left = cronExprType(node.left);
      const right = cronExprType(node.right);
      if (node.op === '==' || node.op === '!=') {
        if (left !== right) typeError(node, `'${node.op}' compares a ${left} with a ${right}`);
      } else if (left !== 'number' || right !== 'number') {
        typeError(node, `'${node.op}' compares numbers`);
      }
      return 'boolean';
    }
    case 'in':
      expect(node.arg, 'number', "'in'");
      for (const item of node.items) {
        expect(item.from, 'number', 'a set');
        if (item.to) expect(item.to, 'number', 'a range');
      }
      return 'boolean';
  }
}

/** Every variable the expression reads, sorted, once each. */
export function cronExprVariables(node: CronExprNode): string[] {
  const names = new Set<string>();
  const walk = (n: CronExprNode): void => {
    switch (n.kind) {
      case 'var':
        names.add(n.name);
        return;
      case 'call':
        n.args.forEach(walk);
        return;
      case 'neg':
      case 'not':
        walk(n.arg);
        return;
      case 'logic':
      case 'compare':
      case 'arith':
        walk(n.left);
        walk(n.right);
        return;
      case 'in':
        walk(n.arg);
        for (const item of n.items) {
          walk(item.from);
          if (item.to) walk(item.to);
        }
        return;
      default:
        return;
    }
  };
  walk(node);
  return [...names].sort();
}

// --- Evaluation ---

/** The values a fire read, by variable name. */
export type CronVariables = Readonly<Record<string, number>>;

function finite(n: number, node: CronExprNode): number {
  if (!Number.isFinite(n)) typeError(node, 'the result is not a finite number');
  return n;
}

/** Compute a type-checked expression. Throws {@link CronExprError} (a missing value, division by zero). */
export function evaluateCronExpr(node: CronExprNode, vars: CronVariables): CronValue {
  const num = (n: CronExprNode) => evaluateCronExpr(n, vars) as number;
  const bool = (n: CronExprNode) => evaluateCronExpr(n, vars) as boolean;
  switch (node.kind) {
    case 'num':
    case 'bool':
      return node.value;
    case 'var': {
      const value = vars[node.name];
      if (typeof value !== 'number' || !Number.isFinite(value)) typeError(node, `no value for '${node.name}'`);
      return value;
    }
    case 'call': {
      const args = node.args.map(num);
      switch (node.fn) {
        case 'max':
          return Math.max(...args);
        case 'min':
          return Math.min(...args);
        case 'abs':
          return Math.abs(args[0]);
        case 'floor':
          return Math.floor(args[0]);
        case 'ceil':
          return Math.ceil(args[0]);
        case 'round': {
          const places = args.length > 1 ? Math.trunc(args[1]) : 0;
          if (places < 0 || places > 6) typeError(node, 'ROUND keeps 0–6 decimal places');
          const f = 10 ** places;
          return finite(Math.sign(args[0]) * (Math.round(Math.abs(args[0]) * f) / f), node);
        }
        default:
          return typeError(node, `unknown function '${node.fn}'`);
      }
    }
    case 'neg':
      return -num(node.arg);
    case 'not':
      return !bool(node.arg);
    case 'logic':
      // Short-circuit, so `claude.accounts > 0 && claude.week / claude.accounts > 1` never divides by zero.
      return node.op === '&&' ? bool(node.left) && bool(node.right) : bool(node.left) || bool(node.right);
    case 'compare': {
      const left = evaluateCronExpr(node.left, vars);
      const right = evaluateCronExpr(node.right, vars);
      switch (node.op) {
        case '==':
          return left === right;
        case '!=':
          return left !== right;
        case '>':
          return left > right;
        case '>=':
          return left >= right;
        case '<':
          return left < right;
        case '<=':
          return left <= right;
      }
      return false;
    }
    case 'arith': {
      const left = num(node.left);
      const right = num(node.right);
      if ((node.op === '/' || node.op === '%') && right === 0) typeError(node, 'division by zero');
      switch (node.op) {
        case '+':
          return finite(left + right, node);
        case '-':
          return finite(left - right, node);
        case '*':
          return finite(left * right, node);
        case '/':
          return finite(left / right, node);
        case '%':
          return finite(left % right, node);
      }
      return 0;
    }
    case 'in': {
      const value = num(node.arg);
      return node.items.some((item) =>
        item.to ? value >= num(item.from) && value <= num(item.to) : value === num(item.from),
      );
    }
  }
}

/** A value as a prompt shows it: whole numbers as they are, others to 2 decimal places (7.4321 → 7.43). */
export function formatCronValue(value: CronValue): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(Math.round(value * 100) / 100);
}

/** `claude.subscriptions = 3.42, kst.hour = 5` — the values a verdict read, for the history. */
export function describeCronVariables(names: readonly string[], vars: CronVariables): string {
  return names
    .map((name) => `${name} = ${typeof vars[name] === 'number' ? formatCronValue(vars[name]) : '?'}`)
    .join(', ');
}

// --- Conditions ---

export interface CompiledCronCondition {
  /** As written, trimmed. */
  source: string;
  node: CronExprNode;
  variables: string[];
}

/** A condition, checked: it parses, every name is a variable, and it is a boolean. */
export function compileCronCondition(
  raw: unknown,
): { ok: true; condition: CompiledCronCondition } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: 'the condition must be text' };
  const source = raw.trim();
  try {
    const node = parseCronExpr(source);
    const type = cronExprType(node);
    if (type !== 'boolean') {
      return { ok: false, error: 'a condition must be true or false — compare it, e.g. claude.subscriptions > 5' };
    }
    return { ok: true, condition: { source, node, variables: cronExprVariables(node) } };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

// --- Prompt values ---

export interface CronPromptValue {
  /** Offsets of `${` and one past `}` in the prompt. */
  start: number;
  end: number;
  /** Between the braces, as written. */
  source: string;
}

/**
 * The `${ … }` spans of a prompt that are values to compute: those whose text names a variable root
 * (`claude.`, `codex.`, `kst.`, `utc.`) or calls a function (`MAX(`). Any other `${…}` — a shell `${HOME}`, a
 * template of some other tool — stays as written, so prompts written before this feature keep their text. A name
 * after a `.` or a word character is not ours (`Math.max(`, `foo_kst.x`). A value may span lines; the closing
 * brace must come within {@link CRON_CONDITION_MAX} × 2 characters, else the `${` is text.
 */
export function findCronPromptValues(prompt: string): CronPromptValue[] {
  const marker = new RegExp(
    `(?<![\\w.])(?:${VARIABLE_ROOTS.join('|')})\\.|(?<![\\w.])(?:${Object.keys(FUNCTIONS).join('|')})\\s*\\(`,
    'i',
  );
  const found: CronPromptValue[] = [];
  let from = 0;
  while (from < prompt.length) {
    const start = prompt.indexOf('${', from);
    if (start < 0) break;
    // The closing brace at depth 0: a set (`in {1..5}`) nests braces.
    let depth = 0;
    let end = -1;
    const limit = Math.min(prompt.length, start + 2 + CRON_CONDITION_MAX * 2);
    for (let i = start + 2; i < limit; i++) {
      const c = prompt[i];
      if (c === '{') depth++;
      else if (c === '}') {
        if (depth === 0) {
          end = i;
          break;
        }
        depth--;
      }
    }
    if (end < 0) {
      from = start + 2;
      continue;
    }
    const source = prompt.slice(start + 2, end);
    if (marker.test(source)) {
      found.push({ start, end: end + 1, source });
      from = end + 1;
    } else {
      from = start + 2;
    }
  }
  return found;
}

/** A prompt's values, checked like a condition (any type). Throws {@link CronExprError} naming the value. */
function compilePromptValues(prompt: string): (CronPromptValue & { node: CronExprNode })[] {
  return findCronPromptValues(prompt).map((value) => {
    try {
      const node = parseCronExpr(value.source);
      cronExprType(node);
      return { ...value, node };
    } catch (error) {
      throw new CronExprError(`\${${value.source}}: ${(error as Error).message}`);
    }
  });
}

/** Whether every value in the prompt can be computed; the variables they read. */
export function checkCronPromptValues(
  prompt: string,
): { ok: true; variables: string[]; count: number } | { ok: false; error: string } {
  try {
    const values = compilePromptValues(prompt);
    const variables = [...new Set(values.flatMap((v) => cronExprVariables(v.node)))].sort();
    return { ok: true, variables, count: values.length };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/** The prompt with each value computed and written in. Throws {@link CronExprError}. */
export function renderCronPrompt(prompt: string, vars: CronVariables): string {
  const values = compilePromptValues(prompt);
  let out = '';
  let at = 0;
  for (const value of values) {
    let computed: CronValue;
    try {
      computed = evaluateCronExpr(value.node, vars);
    } catch (error) {
      throw new CronExprError(`\${${value.source}}: ${(error as Error).message}`);
    }
    out += prompt.slice(at, value.start) + formatCronValue(computed);
    at = value.end;
  }
  return out + prompt.slice(at);
}
