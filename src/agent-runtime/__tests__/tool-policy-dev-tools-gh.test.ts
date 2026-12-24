/**
 * Step 1b for the dev-tools MCP server's `gh` tool (`mcp__dev-tools__gh`, input `{ args: string[] }`).
 *
 * The tool runs gh as the bot outside the sandbox, so its argv is checked by the same classifier the
 * server runs before it spawns gh (`@soma/process-shared/dev-tools/gh-argv`). A refused argv is denied
 * in every permission mode, for admins too, with the classifier's sentence surfaced to the model; an
 * allowed one gets no policy opinion (`pass`), like every other MCP tool. Expected texts are computed
 * from the classifier here, never written out: its sentences are its own contract.
 */

import { classifyGhArgv } from '@soma/process-shared/dev-tools/gh-argv.js';
import { describe, expect, it } from 'vitest';
import type { HandoffContext } from '../../types';
import type { PermissionMode } from '../policy/permission-mode';
import { checkPlanPendingCall } from '../policy/plan-pending-guard';
import {
  DEV_TOOLS_GH_TOOL,
  evaluateToolPolicy,
  PLAN_PENDING_DENY_MESSAGE,
  type ToolPolicyContext,
} from '../policy/tool-policy';

/** The tool name as the model calls it; `DEV_TOOLS_GH_TOOL` must be exactly this. */
const TOOL = 'mcp__dev-tools__gh';

const MODES: readonly PermissionMode[] = ['auto', 'bypass', 'legacy'];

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

const RESOLVE_THREAD = [
  'api',
  'graphql',
  '-f',
  'query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}',
  '-f',
  'id=PRRT_x',
];

const ALLOWED: string[][] = [
  ['pr', 'view', '5', '-R', 'acme/widgets'],
  ['issue', 'create', '-R', 'acme/widgets', '--title', 'Bug', '--body', 'Steps'],
  ['pr', 'close', '5', '-R', 'acme/widgets'],
  RESOLVE_THREAD,
];

/** An allowed PR create with this body, in each spelling the tool takes. */
const CREATE_PR = ['pr', 'create', '-R', 'acme/widgets', '--head', 'feature/x', '--title', 't'];
const createPr = (body: string): string[][] => [
  [...CREATE_PR, '--body', body],
  [...CREATE_PR, `--body=${body}`],
  [...CREATE_PR, '-b', body],
];

const REFUSED: string[][] = [
  // S2: a mutation outside the allowlist.
  ['api', 'graphql', '-f', 'query=mutation{mergePullRequest(input:{pullRequestId:"x"}){clientMutationId}}'],
  // S3: a body read from a file.
  ['issue', 'create', '-R', 'o/r', '--body-file', '/etc/passwd'],
  ['pr', 'merge', '5', '-R', 'acme/widgets'],
  // A PR create without --head: gh would read the checkout, and there is none.
  ['pr', 'create', '-R', 'acme/widgets', '--title', 't', '--body', 'b'],
  ['api', '-X', 'POST', 'repos/acme/widgets/pulls', '-f', 'title=t', '-f', 'head=x', '-f', 'base=main'],
  ['auth', 'token'],
  ['api', '-X', 'PUT', 'repos/acme/widgets/pulls/5/merge'],
];

/** Inputs whose `args` is missing or not an argv: the classifier refuses each. */
const INVALID_INPUTS: Array<Record<string, unknown> | undefined> = [
  undefined,
  {},
  { args: 'pr view 5 -R acme/widgets' },
  { args: [] },
  { args: [5] },
  { args: null },
  { command: 'gh pr view 5 -R acme/widgets' },
];

function refusalOf(args: unknown): string {
  const verdict = classifyGhArgv(args);
  if (verdict.ok) throw new Error(`premise: ${JSON.stringify(args)} classifies as allowed`);
  return verdict.reason;
}

describe('evaluateToolPolicy — dev-tools gh (step 1b)', () => {
  it('names the dev-tools gh tool exactly', () => {
    expect(DEV_TOOLS_GH_TOOL).toBe(TOOL);
  });

  for (const args of [...ALLOWED, ...createPr('b')]) {
    it(`leaves an allowed argv to the SDK (pass) in every mode: ${args.slice(0, 3).join(' ')}`, () => {
      expect(classifyGhArgv(args).ok).toBe(true);
      for (const { label, ctx } of CONTEXTS) {
        const result = evaluateToolPolicy(TOOL, { args }, ctx);
        expect(result.decision, label).toBe('pass');
        expect(result.reason, label).toBe('no policy opinion');
        expect(result.denyMessage, label).toBeUndefined();
      }
    });
  }

  for (const args of REFUSED) {
    it(`denies a refused argv in every mode, for users and admins: ${args.slice(0, 3).join(' ')}`, () => {
      const reason = refusalOf(args);
      for (const { label, ctx } of CONTEXTS) {
        const result = evaluateToolPolicy(TOOL, { args }, ctx);
        expect(result.decision, label).toBe('deny');
        expect(result.reason, label).toBe(`devops-secret: ${reason}`);
        expect(result.denyMessage, label).toBe(`Blocked: ${reason}`);
      }
    });
  }

  for (const input of INVALID_INPUTS) {
    it(`denies a call without a valid args array: ${JSON.stringify(input)}`, () => {
      const reason = refusalOf(input?.args);
      for (const { label, ctx } of CONTEXTS) {
        const result = evaluateToolPolicy(TOOL, input, ctx);
        expect(result.decision, label).toBe('deny');
        expect(result.reason, label).toBe(`devops-secret: ${reason}`);
      }
    });
  }

  it('denies a refused argv inside an incident READ-ONLY session that allow-lists the tool', () => {
    const ctx = makeCtx({ isAdmin: true, incidentReadOnly: { allowedMcpTools: [TOOL] } });
    expect(evaluateToolPolicy(TOOL, { args: ['pr', 'merge', '5', '-R', 'acme/widgets'] }, ctx)).toEqual(
      expect.objectContaining({ decision: 'deny', reason: expect.stringMatching(/^devops-secret: /) }),
    );
  });

  it('leaves near-miss tool names to the other steps', () => {
    const args = ['pr', 'merge', '5', '-R', 'acme/widgets'];
    for (const tool of [
      'mcp__dev-tools__gh2',
      'mcp__dev-tools__GH',
      'mcp__dev_tools__gh',
      'mcp__dev-tools__gh ',
      'mcp__plugin_x_dev-tools__gh',
      'dev-tools__gh',
    ]) {
      for (const { label, ctx } of CONTEXTS) {
        expect(evaluateToolPolicy(tool, { args }, ctx).reason, `${tool} ${label}`).not.toMatch(/^devops-secret/);
      }
    }
  });

  it('keeps the plan gate (6c): while the plan is not started a gh read runs and a gh write waits', () => {
    for (const { label, ctx } of CONTEXTS) {
      const planning = { ...ctx, checkPlanPending: checkPlanPendingCall };
      const read = evaluateToolPolicy(TOOL, { args: ['pr', 'view', '5', '-R', 'acme/widgets'] }, planning);
      expect(read.decision, label).toBe('pass');
      for (const args of [...createPr('Closes #7'), ['pr', 'close', '5', '-R', 'acme/widgets'], RESOLVE_THREAD]) {
        const write = evaluateToolPolicy(TOOL, { args }, planning);
        expect(write.decision, label).toBe('deny');
        expect(write.reason, label).toMatch(/^plan-pending: /);
        expect(write.denyMessage, label).toBe(PLAN_PENDING_DENY_MESSAGE);
      }
      // A refused argv is reported by step 1b, which runs first.
      const merge = evaluateToolPolicy(TOOL, { args: ['pr', 'merge', '5', '-R', 'acme/widgets'] }, planning);
      expect(merge.reason, label).toMatch(/^devops-secret: /);
    }
  });

  describe('the PR-issue precondition (step 6)', () => {
    // A handoff that requires a linked source issue: a PR create without `Closes #7` is blocked.
    const HANDOFF: HandoffContext = {
      handoffKind: 'plan-to-work',
      sourceIssueUrl: 'https://github.com/acme/widgets/issues/7',
      escapeEligible: false,
      tier: null,
      issueRequiredByUser: false,
      parentEpicUrl: null,
      chainId: 'chain-dev-tools',
      hopBudget: 3,
    };

    it('premise: the same handoff blocks a Bash gh pr create', () => {
      const r = evaluateToolPolicy(
        'Bash',
        { command: 'gh pr create -R acme/widgets --title t --body "no marker"' },
        makeCtx({ handoffContext: HANDOFF }),
      );
      expect(r.reason).toMatch(/^pr-issue: /);
    });

    it('gh pr create through dev-tools without the link is denied in every mode, for users and admins', () => {
      for (const args of [...createPr('no marker'), ...createPr('Closes #8')]) {
        expect(classifyGhArgv(args).ok, args.join(' ')).toBe(true);
        for (const { label, ctx } of CONTEXTS) {
          const r = evaluateToolPolicy(TOOL, { args }, { ...ctx, handoffContext: HANDOFF });
          expect(r.decision, label).toBe('deny');
          expect(r.reason, label).toMatch(/^pr-issue: (?:missing-closes-issue|wrong-issue-number)$/);
          expect(r.denyMessage, label).toContain(`Tool: ${TOOL}`);
        }
      }
    });

    it('gh pr create through dev-tools with the right link runs', () => {
      for (const args of createPr('Summary\n\nCloses #7')) {
        for (const { label, ctx } of CONTEXTS) {
          expect(evaluateToolPolicy(TOOL, { args }, { ...ctx, handoffContext: HANDOFF }).decision, label).toBe('pass');
        }
      }
    });

    it('a session without a handoff is not asked for a link', () => {
      for (const args of createPr('no marker')) {
        for (const { label, ctx } of CONTEXTS) {
          expect(evaluateToolPolicy(TOOL, { args }, ctx).decision, label).toBe('pass');
        }
      }
    });

    it('a refused argv is reported by step 1b, which runs first', () => {
      const args = ['pr', 'create', '-R', 'acme/widgets', '--title', 't', '--body', 'no marker'];
      for (const { label, ctx } of CONTEXTS) {
        const r = evaluateToolPolicy(TOOL, { args }, { ...ctx, handoffContext: HANDOFF });
        expect(r.reason, label).toBe(`devops-secret: ${refusalOf(args)}`);
      }
    });

    it('an allowed dev-tools gh call in a handoff session is not a PR create', () => {
      for (const args of ALLOWED) {
        for (const { label, ctx } of CONTEXTS) {
          const r = evaluateToolPolicy(TOOL, { args }, { ...ctx, handoffContext: HANDOFF });
          expect(r.decision, label).toBe('pass');
        }
      }
    });
  });
});
