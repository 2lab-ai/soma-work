/**
 * Step 1b for the dev-tools `gh` tool called with `account` (.prd/43 S6a · S7, .prd/44 §2.1): an environment's GitHub
 * account approves or merges one PR, nothing else. With an `account` key in the input — whatever its value — the
 * policy checks the name (`isAccountName`) and then the two forms (`classifyAccountGhArgv`), the same checks the
 * server runs again before it acts, instead of the bot classifier. A refusal is denied in every permission mode, for
 * admins too, and a call that names an account never falls back to the bot path. Whether the name is a configured
 * account is not step 1b's: step 4 (non-admins) and the server (everyone) decide that. Expected texts are computed
 * from the checks here, never written out.
 */

import {
  ACCOUNT_GH_FORMS,
  ACCOUNT_NAME_REASON,
  classifyAccountGhArgv,
} from '@soma/process-shared/dev-tools/gh-account-argv.js';
import { classifyGhArgv } from '@soma/process-shared/dev-tools/gh-argv.js';
import { describe, expect, it } from 'vitest';
import type { PermissionMode } from '../policy/permission-mode';
import { DEV_TOOLS_GH_TOOL, evaluateToolPolicy, type ToolPolicyContext } from '../policy/tool-policy';

const MODES: readonly PermissionMode[] = ['auto', 'bypass', 'legacy'];
const SHA = '0123456789abcdef0123456789abcdef01234567';
const REVIEWS = 'repos/acme/app/pulls/12/reviews';
const APPROVE = ['api', '-X', 'POST', REVIEWS, '-f', 'event=APPROVE', '-f', `commit_id=${SHA}`];
const MERGE = ['pr', 'merge', '12', '-R', 'acme/app', '--match-head-commit', SHA, '--squash'];

function makeCtx(overrides: Partial<ToolPolicyContext> = {}): ToolPolicyContext {
  return {
    user: 'U000ALICE',
    isAdmin: false,
    mode: 'auto',
    aborted: false,
    isDangerousRuleDisabled: () => false,
    handoffContext: undefined,
    checkMcpToolPermission: () => null,
    checkEnvSkillPermission: () => null,
    checkEnvPluginMcpPermission: () => null,
    ...overrides,
  };
}

/** Every mode, for a regular user and an admin. */
const CONTEXTS = MODES.flatMap((mode) => [
  { label: `${mode} / user`, ctx: makeCtx({ mode }) },
  { label: `${mode} / admin`, ctx: makeCtx({ mode, isAdmin: true, user: 'U000ADMIN' }) },
]);

function accountRefusalOf(args: unknown): string {
  const verdict = classifyAccountGhArgv(args);
  if (verdict.ok) throw new Error(`premise: ${JSON.stringify(args)} classifies as one of the two forms`);
  return verdict.reason;
}

/** S7: argvs outside the two forms, each refused by the account classifier. */
const OUT_OF_FORM: Array<[string, string[]]> = [
  ['a review through pr review', ['pr', 'review', '12', '--approve', '-R', 'acme/app']],
  ['a merge with --admin', [...MERGE, '--admin']],
  ['--repo=o/r', ['pr', 'merge', '12', '--repo=acme/app', '--match-head-commit', SHA, '--squash']],
  ['-F', ['api', '-X', 'POST', REVIEWS, '-F', 'event=APPROVE', '-f', `commit_id=${SHA}`]],
  [
    '-R o/a --repo o/b',
    ['pr', 'merge', '12', '-R', 'acme/app', '--repo', 'acme/b', '--match-head-commit', SHA, '--squash'],
  ],
  ['the same field twice', [...APPROVE, '-f', 'event=APPROVE']],
  ['an uppercase SHA', ['pr', 'merge', '12', '-R', 'acme/app', '--match-head-commit', SHA.toUpperCase(), '--squash']],
  ['a read', ['pr', 'view', '12', '-R', 'acme/app']],
  ['an api read', ['api', 'repos/acme/app/pulls/12']],
  ['no args', []],
];

/** S6a: account values that are not a name. `undefined` stands for a key that is present but unset. */
const NOT_A_NAME: Array<[string, unknown]> = [
  ['empty', ''],
  ['a number', 1],
  ['null', null],
  ['a space inside', 'a b'],
  ['undefined', undefined],
  ['an object', { name: 'acme-dev2' }],
  ['a leading dot', '.acme'],
  ['64 characters', `a${'b'.repeat(63)}`],
];

describe('evaluateToolPolicy — dev-tools gh with account (step 1b)', () => {
  for (const [label, args] of [
    ['approve', APPROVE],
    ['merge', MERGE],
  ] as const) {
    it(`leaves the ${label} form to the later steps (pass), in every mode, for users and admins`, () => {
      expect(classifyAccountGhArgv(args).ok).toBe(true);
      for (const { label: where, ctx } of CONTEXTS) {
        const result = evaluateToolPolicy(DEV_TOOLS_GH_TOOL, { account: 'acme-dev2', args }, ctx);
        expect(result, where).toEqual({ decision: 'pass', reason: 'no policy opinion' });
      }
    });
  }

  it('the forms are not the bot classifier’s: a merge the bot may make is refused here when it is no form', () => {
    expect(evaluateToolPolicy(DEV_TOOLS_GH_TOOL, { account: 'acme-dev2', args: MERGE }, makeCtx()).decision).toBe(
      'pass',
    );
    const botOnly = [...MERGE, '--subject', 'Merge it'];
    expect(classifyGhArgv(botOnly).ok).toBe(true);
    for (const { label, ctx } of CONTEXTS) {
      const result = evaluateToolPolicy(DEV_TOOLS_GH_TOOL, { account: 'acme-dev2', args: botOnly }, ctx);
      expect(result.reason, label).toBe(`devops-secret: ${accountRefusalOf(botOnly)}`);
    }
  });

  for (const [label, args] of OUT_OF_FORM) {
    it(`S7 denies ${label} in every mode, for users and admins, and shows the two forms`, () => {
      const reason = accountRefusalOf(args);
      expect(reason).toContain(ACCOUNT_GH_FORMS);
      for (const { label: where, ctx } of CONTEXTS) {
        const result = evaluateToolPolicy(DEV_TOOLS_GH_TOOL, { account: 'acme-dev2', args }, ctx);
        expect(result, where).toEqual({
          decision: 'deny',
          reason: `devops-secret: ${reason}`,
          denyMessage: `Blocked: ${reason}`,
        });
      }
    });
  }

  it('S7: a read the bot may make is still refused once an account is named — no fallback to the bot', () => {
    const read = ['pr', 'view', '12', '-R', 'acme/app'];
    expect(classifyGhArgv(read).ok).toBe(true);
    for (const { label, ctx } of CONTEXTS) {
      expect(evaluateToolPolicy(DEV_TOOLS_GH_TOOL, { account: 'acme-dev2', args: read }, ctx).decision, label).toBe(
        'deny',
      );
    }
  });

  for (const [label, account] of NOT_A_NAME) {
    it(`S6a denies an account that is not a name (${label}), with the name refusal, users and admins`, () => {
      for (const { label: where, ctx } of CONTEXTS) {
        for (const args of [APPROVE, MERGE]) {
          const result = evaluateToolPolicy(DEV_TOOLS_GH_TOOL, { account, args }, ctx);
          expect(result, where).toEqual({
            decision: 'deny',
            reason: `devops-secret: ${ACCOUNT_NAME_REASON}`,
            denyMessage: `Blocked: ${ACCOUNT_NAME_REASON}`,
          });
        }
      }
    });
  }

  it('S6a: the approve form with a bad name is not a bot review either (the bot classifier would allow it)', () => {
    expect(classifyGhArgv(APPROVE).ok).toBe(true);
    for (const { label, ctx } of CONTEXTS) {
      expect(evaluateToolPolicy(DEV_TOOLS_GH_TOOL, { account: '', args: APPROVE }, ctx).reason, label).toBe(
        `devops-secret: ${ACCOUNT_NAME_REASON}`,
      );
    }
  });

  it('checks the name before the argv', () => {
    const result = evaluateToolPolicy(DEV_TOOLS_GH_TOOL, { account: 'a b', args: ['auth', 'token'] }, makeCtx());
    expect(result.reason).toBe(`devops-secret: ${ACCOUNT_NAME_REASON}`);
  });

  it('runs before step 4: a refused call never asks for the grant, an allowed one does (non-admins only)', () => {
    const asked: string[] = [];
    const checkMcpToolPermission = (name: string) => {
      asked.push(name);
      return 'no active grant';
    };
    const refused = evaluateToolPolicy(
      DEV_TOOLS_GH_TOOL,
      { account: 'acme-dev2', args: [...MERGE, '--admin'] },
      makeCtx({ checkMcpToolPermission }),
    );
    expect(refused.reason).toMatch(/^devops-secret: /);
    expect(asked).toEqual([]);
    const allowed = evaluateToolPolicy(
      DEV_TOOLS_GH_TOOL,
      { account: 'acme-dev2', args: MERGE },
      makeCtx({ checkMcpToolPermission }),
    );
    expect(allowed).toEqual({ decision: 'deny', reason: 'mcp-permission: no active grant' });
    expect(asked).toEqual([DEV_TOOLS_GH_TOOL]);
    const admin = evaluateToolPolicy(
      DEV_TOOLS_GH_TOOL,
      { account: 'acme-dev2', args: MERGE },
      makeCtx({ isAdmin: true, checkMcpToolPermission }),
    );
    expect(admin.decision).toBe('pass');
    expect(asked).toEqual([DEV_TOOLS_GH_TOOL]);
  });

  it('a name the policy cannot see configured is not refused here (step 4 and the server decide)', () => {
    const result = evaluateToolPolicy(DEV_TOOLS_GH_TOOL, { account: 'no-such-server', args: APPROVE }, makeCtx());
    expect(result.decision).toBe('pass');
  });

  it('only an own `account` key selects the account path, the way the server tells it', () => {
    // An inherited property is not a key of the input: the bot classifier decides, as without account.
    const inherited = Object.create({ account: 'acme-dev2' }) as Record<string, unknown>;
    // A read: the bot may make it, and it is neither of the account forms.
    inherited.args = ['pr', 'view', '12', '-R', 'acme/app'];
    expect(evaluateToolPolicy(DEV_TOOLS_GH_TOOL, inherited, makeCtx()).decision).toBe('pass');
    const own = { account: 'acme-dev2', args: inherited.args };
    expect(evaluateToolPolicy(DEV_TOOLS_GH_TOOL, own, makeCtx()).decision).toBe('deny');
  });
});
