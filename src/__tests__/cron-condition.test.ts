import {
  CRON_VARIABLES,
  checkCronPromptValues,
  compileCronCondition,
  describeCronVariables,
  evaluateCronExpr,
  findCronPromptValues,
  formatCronValue,
  renderCronPrompt,
} from 'somalib/cron/cron-condition';
import { describe, expect, it } from 'vitest';

const vars = {
  'claude.subscriptions': 7.4321,
  'claude.week': 9,
  'claude.total': 12,
  'claude.percent': 61.93,
  'claude.accounts': 13,
  'codex.subscriptions': 0,
  'codex.accounts': 0,
  'kst.hour': 5,
  'kst.weekday': 1,
};

function check(src: string, values: Record<string, number> = vars): boolean {
  const compiled = compileCronCondition(src);
  if (!compiled.ok) throw new Error(compiled.error);
  return evaluateCronExpr(compiled.condition.node, values) as boolean;
}

function refusal(src: string): string {
  const compiled = compileCronCondition(src);
  if (compiled.ok) throw new Error(`expected a refusal for ${src}`);
  return compiled.error;
}

describe('cron condition — the required example', () => {
  it('claude.subscriptions > 5.0 is true above 5 and false at or below it', () => {
    expect(check('claude.subscriptions > 5.0')).toBe(true);
    expect(check('claude.subscriptions > 5.0', { 'claude.subscriptions': 5 })).toBe(false);
    expect(check('claude.subscriptions > 5.0', { 'claude.subscriptions': 3.42 })).toBe(false);
  });

  it('reads the variables it needs', () => {
    const compiled = compileCronCondition('  claude.subscriptions > 5.0  ');
    expect(compiled.ok && compiled.condition.variables).toEqual(['claude.subscriptions']);
    expect(compiled.ok && compiled.condition.source).toBe('claude.subscriptions > 5.0');
  });
});

describe('cron condition — packet-filter style operators', () => {
  it.each([
    ['claude.subscriptions >= 7.4321', true],
    ['claude.subscriptions < 7', false],
    ['claude.subscriptions <= 8 && kst.hour == 5', true],
    ['claude.subscriptions > 100 || kst.weekday != 0', true],
    ['!(claude.subscriptions > 5)', false],
    ['!claude.subscriptions > 100', true], // Wireshark: ! binds looser than a comparison
    ['claude.subscriptions gt 5 and kst.hour le 6', true],
    ['not codex.accounts eq 0 or claude.week ge 9', true],
    ['kst.weekday in {1..5}', true],
    ['kst.weekday in {0, 6}', false],
    ['kst.hour in {1 3 5}', true],
    ['claude.subscriptions - claude.week / 3 > 4', true], // 7.43 - 3 = 4.43
    ['(claude.subscriptions - claude.week) / 3 > 0', false],
    ['MAX(5, claude.subscriptions) > 7 && min(1, 2) == 1', true],
    [
      'ROUND(claude.subscriptions, 1) == 7.4 && FLOOR(claude.subscriptions) == 7 && CEIL(claude.subscriptions) == 8',
      true,
    ],
    ['ABS(-3) == 3 && 7 % 4 == 3', true],
    ['true && !false', true],
    ['Claude.Subscriptions > 5', true], // names are case-insensitive
    ['claude.accounts > 0 && claude.week / claude.accounts > 0.5', true],
    ['codex.accounts > 0 && codex.subscriptions / codex.accounts > 1', false], // short-circuit: no division by zero
  ])('%s → %s', (src, want) => {
    expect(check(src)).toBe(want);
  });
});

describe('cron condition — refusals name the problem', () => {
  it.each([
    ['', /empty/],
    ['claude.subscriptions', /true or false/],
    ['claude.subscription > 5', /unknown variable 'claude.subscription'/],
    ['claude.subscriptions = 5', /use ==/],
    ['claude.subscriptions > ', /ends too early/],
    ['(claude.subscriptions > 5', /expected '\)'/],
    ['1 < claude.subscriptions < 9', /do not chain/],
    ['SUM(1, 2) > 1', /unknown function 'SUM'/],
    ['MAX() > 1', /MAX takes 1–32 arguments/],
    ['claude.subscriptions > 5 && 3', /'&&' needs a boolean/],
    ['true > false', /compares numbers/],
    ['kst.weekday in {}', /empty set/],
    ['kst.weekday in {1..5', /never closed|expected/],
    ['claude.subscriptions > 5 #', /unexpected '#'/],
  ])('%j', (src, pattern) => {
    expect(refusal(src)).toMatch(pattern);
  });

  it('refuses text that is not a string and an over-long condition', () => {
    expect(compileCronCondition(42).ok).toBe(false);
    expect(refusal(`${'1 + '.repeat(200)}1 > 0`)).toMatch(/longer than 500/);
  });

  it('a missing value or a division by zero fails at evaluation', () => {
    const compiled = compileCronCondition('claude.subscriptions > 5');
    if (!compiled.ok) throw new Error('compile');
    expect(() => evaluateCronExpr(compiled.condition.node, {})).toThrow(/no value for 'claude.subscriptions'/);
    const zero = compileCronCondition('claude.week / codex.accounts > 1');
    if (!zero.ok) throw new Error('compile');
    expect(() => evaluateCronExpr(zero.condition.node, vars)).toThrow(/division by zero/);
  });
});

describe('cron prompt values', () => {
  it('fills the example prompt from the values a fire read', () => {
    expect(renderCronPrompt('최대 이슈 갯수: ${ MAX(5, claude.subscriptions) }', vars)).toBe('최대 이슈 갯수: 7.43');
    expect(renderCronPrompt('최대 이슈 갯수: ${ MAX(5, claude.subscriptions) }', { 'claude.subscriptions': 3.1 })).toBe(
      '최대 이슈 갯수: 5',
    );
    expect(renderCronPrompt('${FLOOR(claude.subscriptions)}건, 주말=${kst.weekday in {0,6}}', vars)).toBe(
      '7건, 주말=false',
    );
  });

  it('leaves any other ${…} as written (shell variables, other templates)', () => {
    const prompt = 'run `echo ${HOME}` and ${1} then ${ foo.bar } and ${unclosed claude.subscriptions';
    expect(findCronPromptValues(prompt)).toEqual([]);
    expect(renderCronPrompt(prompt, vars)).toBe(prompt);
    expect(checkCronPromptValues(prompt)).toEqual({ ok: true, variables: [], count: 0 });
  });

  it('a value that names a variable root or a function must be right — refused, never passed on raw', () => {
    expect(checkCronPromptValues('n=${ claude.subscription }')).toEqual({
      ok: false,
      error: expect.stringMatching(/\$\{ claude\.subscription \}: unknown variable/),
    });
    expect(checkCronPromptValues('n=${ MAX(5, claude.subscriptions }').ok).toBe(false);
    expect(() => renderCronPrompt('n=${ claude.subscriptions / codex.accounts }', vars)).toThrow(/division by zero/);
  });

  it('reports the variables a prompt reads', () => {
    expect(checkCronPromptValues('a ${MAX(5, claude.subscriptions)} b ${kst.hour} c ${claude.subscriptions}')).toEqual({
      ok: true,
      variables: ['claude.subscriptions', 'kst.hour'],
      count: 3,
    });
  });
});

describe('cron prompt values — review fixes', () => {
  it('a qualified call (Math.max, obj.kst.x) is not ours and stays as written', () => {
    const prompt = 'retries: ${Math.max(1, retries)} · ${cfg.kst.hour} · ${foo_max(2)}';
    expect(findCronPromptValues(prompt)).toEqual([]);
    expect(renderCronPrompt(prompt, vars)).toBe(prompt);
  });

  it('a value may span lines', () => {
    expect(renderCronPrompt('n=${ MAX(5,\n  claude.subscriptions) }!', vars)).toBe('n=7.43!');
  });

  it('a number too large to represent is refused', () => {
    expect(refusal(`claude.subscriptions < ${'9'.repeat(400)}`)).toMatch(/too large/);
  });
});

describe('cron value formatting', () => {
  it('whole numbers as they are, others to 2 places', () => {
    expect(formatCronValue(5)).toBe('5');
    expect(formatCronValue(7.4321)).toBe('7.43');
    expect(formatCronValue(-0.001)).toBe('0');
    expect(formatCronValue(true)).toBe('true');
    expect(describeCronVariables(['claude.subscriptions', 'kst.hour', 'utc.day'], vars)).toBe(
      'claude.subscriptions = 7.43, kst.hour = 5, utc.day = ?',
    );
  });

  it('every documented variable is a number variable a condition accepts', () => {
    for (const { name } of CRON_VARIABLES) expect(compileCronCondition(`${name} >= 0`).ok).toBe(true);
  });
});
