import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHandoff } from 'somalib/model-commands/handoff-parser';
import { validateModelCommandRunArgs } from 'somalib/model-commands/validator';
import { describe, expect, it } from 'vitest';

/**
 * Rules the z pipeline skills share, checked where two files must say the same thing:
 *
 *  - who decides: ask only for what cannot be undone cheaply (decision-gate §Core Rule), everywhere;
 *  - sizing: z phase0 measures the work once, and using-epic-tasks and using-z rely on it;
 *  - reviews: below xlarge, RED→GREEN and one review before merge; the rest, the plan review included, only for xlarge
 *    or epic work;
 *  - the way out: an approved PR merges at the reviewed commit, a used-up loop ends in a report;
 *  - reflection: only after a correction or a repeated instruction.
 */

const SKILLS = resolve(__dirname, '..', '..');
const read = (skill: string) => readFileSync(resolve(SKILLS, skill, 'SKILL.md'), 'utf8');
const flat = (text: string) => text.replace(/\s+/g, ' ');
/** The text under a heading, up to the next heading of the same level. */
const section = (text: string, heading: string) => {
  const level = heading.match(/^#+/)?.[0] ?? '##';
  const after = text.split(`\n${heading}`)[1];
  if (after === undefined) throw new Error(`no section "${heading}"`);
  return after.split(`\n${level} `)[0];
};

describe('who decides', () => {
  it('decision-gate lists the four kinds that cannot be undone cheaply, and an unclear intent', () => {
    const rule = flat(read('decision-gate').split('## Core Rule')[1].split('\n## ')[0]);
    expect(rule).toMatch(/stored data that is already in use/);
    expect(rule).toMatch(/spends or moves money/);
    expect(rule).toMatch(/permissions, security or secrets/);
    expect(rule).toMatch(/people outside will see or rely on it/);
    expect(rule).toMatch(/user's intent itself is unclear/);
    expect(rule).toMatch(/When no user is available[^.]*irreversible decision goes to the `zworkflow:trinity`/);
  });

  it('a question about a choice that cannot be undone never carries a default for no answer', () => {
    expect(read('UIAskUserQuestion')).toMatch(
      /Never write one for a decision that cannot be undone[^\n]*no answer is not a yes/,
    );
  });

  it('the consult is one trinity run, never a vote on top of it', () => {
    expect(flat(read('decision-gate'))).toMatch(/Do not add another reviewer or a vote on top of it/);
    for (const skill of ['decision-gate', 'UIAskUserQuestion', 'using-epic-tasks', 'autoz'])
      expect(read(skill), skill).not.toMatch(/3-person|3명 리뷰|majority/i);
  });

  it('z shows the plan and goes on; using-z hands over without waiting for an approval', () => {
    const z = read('z');
    expect(z).toMatch(/Show the full plan and go on\.\*\* Do not wait for an approval/);
    expect(z).not.toMatch(/stop all actions|get confirmation/i);
    expect(z).toMatch(/If one was missed, do it now, and say so/);
    expect(read('using-z')).toMatch(/\*\*트리거\*\*:[^\n]*계획 승인을 기다리지 않는다/);
    expect(read('using-ssot')).not.toMatch(/명시적 confirm|plan confirm/);
  });

  it('the approval before merge stays, in z phase4 and zcheck Step 4', () => {
    expect(read('z')).toMatch(/### phase4: Persuade & Request Approve[\s\S]*UIAskUserQuestion`으로 Approve 요청/);
    expect(read('zcheck')).toMatch(/UIAskUserQuestion`으로 approve 여부를 묻는다/);
  });

  it('zthink and using-intentfirst ask for the same cases and nothing else', () => {
    expect(read('zthink')).toMatch(/유저에게 묻는 것은 `zworkflow:decision-gate` §Core Rule이 정한 것뿐/);
    const intent = read('using-intentfirst');
    expect(intent).toMatch(/되돌릴 수 있는 일은 기다리지 않는다/);
    expect(intent).toMatch(/예외 둘 — 이것만 묻는다[^\n]*§Core Rule과 같은 기준/);
  });

  it('ztrace and zexplore settle scenarios and scope themselves, write them down and go on', () => {
    const ztrace = read('ztrace');
    expect(ztrace).toMatch(/시나리오와 도출 근거를 출력에 적고 바로 Phase 1로/);
    const zexplore = read('zexplore');
    expect(zexplore).toMatch(/고른 해석과 범위를 Brief의 `## Scope`에 적고 바로 진행한다/);
    expect(zexplore).toMatch(/^## Scope$/m);
    for (const [skill, text] of [
      ['ztrace', ztrace],
      ['zexplore', zexplore],
    ]) {
      expect(text, skill).not.toMatch(/확인 받기|확인받는다|UIAskUserQuestion/);
      expect(text, skill).toMatch(/묻는 것은 `zworkflow:decision-gate` §Core Rule이 유저에게 남긴 것뿐/);
    }
  });
});

describe('sizing', () => {
  it('z phase0 sizes the tree and picks the case, after the tree and before the dispatch', () => {
    const phase0 = read('z').split('### phase0:')[1].split('### phase0.1')[0];
    const tree = phase0.indexOf('Build SSOT-TASK-TREE');
    const size = phase0.search(/decision-gate` §Sizing on the tree once/);
    const dispatch = phase0.indexOf('**Dispatch.**');
    expect(tree).toBeGreaterThan(-1);
    expect(size).toBeGreaterThan(tree);
    expect(phase0.slice(size, dispatch)).toMatch(/using-epic-tasks` with that tier/);
    expect(dispatch).toBeGreaterThan(size);
    // Both handoff branches skip every intake step, the new one included.
    expect(phase0.match(/Skip steps 1–6 below/g)?.length).toBe(2);
  });

  it('using-z names the step where a Case C split waits', () => {
    expect(read('using-z')).toMatch(/분해 승인 대기 \(phase0 step 5\)/);
  });
});

describe('sizing the finished diff', () => {
  it('an unknown tier counts as xlarge in zwork, and using-z says so where the field is optional', () => {
    const zwork = read('zwork');
    expect(zwork).toMatch(/No tier reached this session[^\n]*count it as xlarge/);
    expect(zwork).toMatch(/\*\*xlarge, an unknown tier, or a sub-issue of an epic:\*\*/);
    expect(read('using-z')).toMatch(/tier=null[^\n]*`zwork`는 xlarge로 본다/);
  });

  it('zcheck sizes again from the real diff, for the review only, and catches up on what the estimate skipped', () => {
    const step0 = section(read('zcheck'), '## Step 0');
    expect(step0).toMatch(/실제 diff로 크기를 다시 잰다/);
    expect(step0).toMatch(/리뷰 양만 정한다/);
    expect(step0).toMatch(/기록이 없으면[^\n]*`stv:verify`[^\n]*`zworkflow:review-pr`/);
    // The size has to be known before the first step that depends on it.
    expect(step0.indexOf('다시 잰다')).toBeLessThan(step0.indexOf('zworkflow:simplify'));
    expect(read('decision-gate')).toMatch(/`zworkflow:zcheck` sizes the finished diff again/);
    expect(read('using-z')).toMatch(/나누는 크기 판정[^\n]*1회만[^\n]*`zcheck`는[^\n]*리뷰 양만 다시 잰다/);
  });
});

describe('reviews by size', () => {
  it('zwork runs the extra reviews only for xlarge or epic work', () => {
    const zwork = read('zwork');
    for (const step of [
      /\*\*\[xlarge\/epic\]\*\* Review RED-test coverage/,
      /\*\*\[xlarge\/epic\] Dispatch Spec compliance reviewer/,
      /\*\*\[xlarge\/epic\] Dispatch Code quality reviewer/,
      /\*\*\[xlarge\/epic\]\*\* Invoke `stv:verify`/,
      /\*\*\[xlarge\/epic\]\*\* Invoke `zworkflow:review-pr`/,
    ])
      expect(zwork).toMatch(step);
    expect(zwork).toMatch(/then one review before merge/);
  });

  it('below xlarge those steps are absent: no unmarked step asks for one of them', () => {
    const extra = /zworkflow:trinity|reviewer subagent|stv:verify|zworkflow:review-pr/;
    const marked = /^\s*(?:\d+|[a-z])\. \*\*\[xlarge\/epic\]/;
    const naming = (text: string, what: RegExp) => text.split('\n').filter((line) => what.test(line));
    const zworkSteps = naming(section(read('zwork'), '## Process'), extra);
    expect(zworkSteps).toHaveLength(5);
    expect(zworkSteps.filter((line) => !marked.test(line))).toEqual([]);
    const planReviews = naming(section(read('z'), '### phase1'), /zworkflow:trinity|plan review/);
    expect(planReviews).toHaveLength(1);
    expect(planReviews[0]).toMatch(marked);
    const simplify = naming(section(read('zcheck'), '## Step 0'), /zworkflow:simplify/);
    expect(simplify).toHaveLength(1);
    expect(simplify[0]).toMatch(/\*\*큰 작업이면\*\*/);
    expect(read('zwork')).toMatch(/\*\*Below xlarge:\*\*[^\n]*Nothing in between/);
  });

  it('z sends the plan to trinity only for xlarge or epic work', () => {
    expect(read('z')).toMatch(/\*\*\[xlarge\/epic\]\*\* Get the plan reviewed via the `zworkflow:trinity` chain/);
    expect(read('using-z')).toMatch(/\*\*트리거\*\*: z phase1에서 \(xlarge이거나 에픽이면\) 계획이 리뷰를 통과하고/);
    expect(read('trinity')).toMatch(/`zworkflow:z` phase1 step 4 \| 계획 리뷰 \(xlarge 또는 에픽만\)/);
    expect(read('decision-gate')).toMatch(/xlarge \|[^\n]*the plan review/);
  });

  it('that one review covers spec, bugs and over-engineering; under autoz it is the Rule 8 gate', () => {
    const step = read('zcheck').split('## Step 2.5')[1].split('\n## ')[0];
    for (const part of ['**스펙 일치**', '**버그**', '**군더더기**']) expect(step).toContain(part);
    expect(step).toMatch(/autoz`에서는 건너뛴다\*\* — autoz Rule 8 게이트가 이 리뷰다/);
    expect(read('autoz')).toMatch(/spec match, bugs and over-engineering in one pass/);
  });

  it('the autoz pre-merge gate keeps its strictness and the reason for it', () => {
    const autoz = read('autoz');
    expect(autoz).toMatch(/Mandatory review gate \(trinity chain, never empty\)/);
    expect(autoz).toMatch(
      /Runs on \*\*every\*\* autoz run — "obvious", "trivial", and security must-fix changes included/,
    );
    expect(autoz).toMatch(/require a unanimous verdict/);
    expect(autoz).toMatch(/DO NOT approve\/merge\/deploy/);
    expect(autoz).toMatch(/An \*\*empty review gate during autonomous deploy is a live hazard\*\*/);
  });
});

describe('the reviewed diff is the merged diff', () => {
  it('zcheck reuses a passed review only when the trinity chain gave it for the same diff', () => {
    const step = section(read('zcheck'), '## Step 2.5');
    expect(step).toMatch(/같은 diff를 이미 통과시킨 `zworkflow:trinity` 체인 리뷰/);
    expect(step).toMatch(/리뷰 봇이 지적 없이 지나간 것은 이 리뷰가 아니다/);
    expect(step).toMatch(/보류를 골랐으면 같은 diff라도 새로 받는다/);
  });

  it('READY names the reviewed commit, and z phase4 merges that commit and nothing else, then phase5', () => {
    expect(section(read('zcheck'), '## Step 2.5')).toMatch(/head 커밋 SHA/);
    expect(section(read('zcheck'), '## Step 4')).toMatch(/\*\*리뷰받은 커밋 SHA\*\*/);
    const phase4 = section(read('z'), '### phase4');
    expect(phase4.indexOf('Approve 요청')).toBeLessThan(phase4.indexOf('gh pr merge'));
    // The host accepts this shape; it has no `--delete-branch`.
    expect(phase4).toMatch(/`gh pr merge <번호> -R <OWNER\/REPO> --squash --match-head-commit <SHA>`[^\n]*phase5/);
    expect(phase4).not.toContain('--delete-branch');
    expect(phase4).toMatch(/head가 바뀌어[^\n]*`zworkflow:zcheck`로 돌아가/);
  });

  it('rework and hold do what the template tells the user they do', () => {
    const phase4 = section(read('z'), '### phase4');
    const template = JSON.parse(
      readFileSync(resolve(SKILLS, 'UIAskUserQuestion/templates/z-phase4-pr-approval.json'), 'utf8'),
    ) as { choices: Array<{ id: string; description: string }> };
    const says = (id: string) => template.choices.find((choice) => choice.id === id)?.description;
    expect(says('b')).toMatch(/phase2 zwork로 복귀/);
    expect(phase4).toMatch(/\*\*재작업\*\*[^\n]*phase2 `zworkflow:zwork`로 돌아가/);
    expect(says('c')).toMatch(/PR은 열어 둔 채 CI와 trinity 리뷰를 한 번 더 돌린 뒤 다시 승인을 묻는다/);
    expect(phase4).toMatch(/\*\*보류\*\*[^\n]*PR은 열어 둔 채[^\n]*다시 승인을 묻는다/);
  });

  it('a session under autoz is told who reviews and who merges, not only to stay silent', () => {
    const z = read('z');
    const handoff = z.split('\n').find((line) => line.includes('`<z-handoff type="plan-to-work">` present'));
    const turnEnd = section(z, '### Turn-End Gate');
    for (const [where, text] of [
      ['z phase0 step 0.5', handoff],
      ['z turn end', turnEnd],
      [
        'using-z Pipeline Mode',
        read('using-z')
          .split('\n')
          .find((line) => line.startsWith('- `## Pipeline Mode`')),
      ],
    ]) {
      expect(text, where).toMatch(/Rule 8/);
      expect(text, where).toMatch(/Rule 5/);
    }
    expect(handoff).toMatch(/below xlarge the only review/);
    expect(read('autoz')).toMatch(/`gh pr merge <number> --match-head-commit <the commit Rule 8 reviewed>`/);
  });
});

describe('a used-up loop', () => {
  const end = () => section(read('zwork'), '## When a loop is used up');

  it('zwork steps 4 and 6 both lead to the one end: another approach once, then stop and report', () => {
    const steps = section(read('zwork'), '## Process');
    expect(steps).toMatch(/after 3 failed tries on one task[^\n]*§When a loop is used up/);
    expect(steps).toMatch(/Invoke `stv:verify`[^\n]*at most 5 times[^\n]*§When a loop is used up/);
    expect(end()).toMatch(/\*\*One other approach\.\*\*[^\n]*`zworkflow:decision-gate`/);
    expect(end()).toMatch(/\*\*Still failing → stop and report\.\*\* Return \*\*failed\*\*/);
  });

  it('a failed task or a failed stv:verify is never passed on, and z and autoz have a place to stop', () => {
    expect(flat(end())).toMatch(/A failed task or a failed `stv:verify` is never passed on/);
    expect(section(read('z'), '### phase3')).toMatch(/\*\*failed\*\*[^\n]*멈춘다/);
    expect(section(read('z'), '### Turn-End Gate')).toMatch(/\*\*Stopped on a failure\*\*[^\n]*\*\*failed\*\*/);
    expect(section(read('autoz'), '## Hard Blockers')).toMatch(/`zworkflow:zwork` returned \*\*failed\*\*/);
  });
});

describe('reflection', () => {
  it('z calls zreflect for a correction or a repeat; a new request only updates the SSOT', () => {
    const z = read('z');
    expect(z).toMatch(/\*\*corrects or repeats\*\* an instruction → invoke `zworkflow:zreflect`/);
    expect(z).toMatch(/\*\*adds a new request\*\* → apply `zworkflow:using-ssot` Hook 2/);
    expect(read('zreflect')).toMatch(/Only for a correction or a repeated instruction/);
  });

  it('an ordinary new instruction calls zreflect nowhere: every line that does names the correction', () => {
    const newRequest = read('z')
      .split('\n')
      .find((line) => line.includes('**adds a new request**'));
    expect(newRequest).toBeDefined();
    expect(newRequest).not.toMatch(/zreflect/);
    // trinity only lists zreflect as one of its callers.
    const callers = readdirSync(SKILLS).filter(
      (skill) => !['zreflect', 'trinity'].includes(skill) && existsSync(resolve(SKILLS, skill, 'SKILL.md')),
    );
    const calls = callers.flatMap((skill) =>
      read(skill)
        .split('\n')
        .filter((line) => line.includes('zreflect'))
        .map((line) => `${skill}: ${line}`),
    );
    expect(calls.length).toBeGreaterThan(3);
    expect(calls.filter((line) => !/correct|repeat|고치거나 되풀이/.test(line))).toEqual([]);
  });
});

describe('autoz retry', () => {
  it('never names a force push as a way to retrigger a run', () => {
    const retry = read('autoz')
      .split('\n')
      .find((line) => line.includes('5-retry protocol:'));
    expect(retry).toMatch(/\(d\) alternative trigger paths \(rerun the workflow, an empty commit, PR close\+reopen\)/);
    expect(retry).toMatch(/Never a force push/);
  });
});

describe('handoff', () => {
  /** Handoff #1 as using-z spells it out, with its `## Codex Review` text replaced. */
  const planToWork = (review: string | null): Record<string, unknown> => {
    const json = read('using-z').split('### Handoff #1')[1].split('```json')[1].split('```')[0];
    const command = JSON.parse(json) as { commandId: string; params: { prompt: string } };
    const reviewSection = /## Codex Review\n[^\n]*\n/;
    expect(command.params.prompt).toMatch(reviewSection);
    command.params.prompt = command.params.prompt.replace(
      reviewSection,
      review === null ? '' : `## Codex Review\n${review}\n`,
    );
    return command;
  };

  it('says what the review field carries when no plan review ran: none, never a score', () => {
    for (const skill of ['z', 'using-z'])
      expect(read(skill), skill).toMatch(/`?score: none — no plan review \(tier=<tier>\)/);
  });

  it.each([
    ['a passed review', 'score: 100/100 — APPROVE'],
    ['no review below xlarge', 'score: none — no plan review (tier=medium)'],
    ['no such section at all', null],
  ])('the host accepts the handoff with %s', (_label, review) => {
    const command = planToWork(review);
    const checked = validateModelCommandRunArgs(command);
    if (!checked.ok) throw new Error(checked.error.message);
    const parsed = parseHandoff((command.params as { prompt: string }).prompt);
    expect(parsed.ok).toBe(true);
  });

  it('the sender always carries the SSOT sections; the receiver rebuilds them when they are missing', () => {
    const usingZ = read('using-z');
    expect(usingZ).toMatch(/\*\*항상 넣는다\*\*/);
    expect(usingZ).toMatch(/없으면 멈추지 않고[^\n]*다시 만든다/);
    expect(usingZ).not.toMatch(/required fields\*\* \(Sentinel|pending|recommended/);
  });
});
