/**
 * Conformance of `evaluateToolPolicy` with its Lean model, over every combination of
 * primitive results.
 *
 * `verification/lean/SomaVerify/ToolPolicy/Model.lean` transcribes the policy with the guard
 * primitives (`isSshCommand`, the sensitive-path checks, the devops-secret checks,
 * `isCrossUserAccess`, `checkMcpToolPermission`, `handlePrIssuePrecondition`,
 * `bypassBashPermissionDecision`) as inputs. `Proofs.lean` proves the documented invariants of the
 * phase-1 policy (`ModelOriginal.lean`), `Simplification.lean` proves `Model.lean` returns the
 * phase-1 result wherever its devops-secret step stays silent, and `ProofsDevops.lean` proves the
 * invariants for `Model.lean` with that step. This suite ties the model to the
 * code: it mocks every primitive module the policy imports, and for each vector row feeds the
 * row's primitive results to the REAL `evaluateToolPolicy`, once per call of the row, requiring
 * the model's result exactly. The `table` rows are the full truth table: every mode, context
 * flag and primitive result, for every path through the policy's tool-name tests. The `incident`
 * rows are the only ones with `ctx.incidentReadOnly` set: allowlists, near misses of them and
 * every deny condition, in every mode, for admins and non-admins (`ProofsIncident.lean` proves
 * what the incident tier does). The `native-write` rows are the only ones with
 * `ctx.checkNativeWrite` set, answering every call with the row's value; the replay fails when
 * the policy asks it about a tool outside `NATIVE_WRITE_TOOLS` (`ProofsNativeWrite.lean` proves
 * what the boundary does). The `plan-pending` rows are the only ones with `ctx.checkPlanPending`
 * set (`ProofsPlan.lean` proves what step 6c does). The `env-plugin-mcp` rows are the only ones
 * whose `ctx.checkEnvPluginMcpPermission` answers with a value; the replay fails when the policy asks
 * it about a tool outside the `mcp__plugin_` prefix or for an admin (`ProofsEnvMcp.lean` proves what
 * step 6d does). The `dev-tools-gh` rows are the only ones whose `classifyGhArgv` (the dev-tools gh arm of
 * step 1b) refuses; the replay fails when the policy asks it about another tool or another argument, or
 * does not ask it when the model says it does (`ProofsDevToolsGh.lean` proves what the arm does).
 * The `node-card` rows (#1532) are the only ones with `ctx.nodeTurn.stage` set: the hook, or an
 * endpoint whose lookup answers with the row's value (`ProofsNodeCard.lean` proves what the node-card case does).
 *
 * The sensitive-path and devops-secret checks are held to their arguments as well: each call
 * carries the check and arguments the model says the policy passes (`sensitiveCall`,
 * `devopsCall`), and the mocked checks answer only that exact call, throwing on any other check or
 * argument list. A slip in how the policy picks those arguments from the tool input therefore
 * fails the replay.
 *
 * Real inputs through the real primitives are replayed by
 * `tool-policy.concrete.lean-conformance.test.ts` (`vi.mock` is file-scoped, hence two files).
 * The vector file is regenerated and drift-checked by the "Lean Verify" workflow
 * (`scripts/verification/lean-verify.sh --check`).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../dangerous-command-filter', () => ({
  bypassBashPermissionDecision: vi.fn(),
  isCrossUserAccess: vi.fn(),
  isSshCommand: vi.fn(),
}));
vi.mock('../../sensitive-path-filter', () => ({
  checkBashSensitivePaths: vi.fn(),
  checkSensitiveGlob: vi.fn(),
  checkSensitivePath: vi.fn(),
}));
vi.mock('../../hooks/pr-issue-guard', () => ({
  handlePrIssuePrecondition: vi.fn(),
}));
vi.mock('../policy/devops-secret-guard', () => ({
  checkDevopsSecretCommand: vi.fn(),
  checkDevopsSecretGlob: vi.fn(),
  checkDevopsSecretPath: vi.fn(),
}));
vi.mock('@soma/process-shared/dev-tools/gh-argv.js', () => ({
  classifyGhArgv: vi.fn(),
}));

import { classifyGhArgv } from '@soma/process-shared/dev-tools/gh-argv.js';
import {
  type BypassBashPermissionResult,
  bypassBashPermissionDecision,
  isCrossUserAccess,
  isSshCommand,
} from '../../dangerous-command-filter';
import { handlePrIssuePrecondition, type PrIssueGuardResult } from '../../hooks/pr-issue-guard';
import {
  checkBashSensitivePaths,
  checkSensitiveGlob,
  checkSensitivePath,
  type SensitivePathResult,
} from '../../sensitive-path-filter';
import type { HandoffContext } from '../../types';
import { checkDevopsSecretCommand, checkDevopsSecretGlob, checkDevopsSecretPath } from '../policy/devops-secret-guard';
import { NATIVE_WRITE_TOOLS } from '../policy/native-write-boundary';
import type { PermissionMode } from '../policy/permission-mode';
import {
  ENV_GATED_TOOLS,
  evaluateToolPolicy,
  type IncidentReadOnlyContext,
  type ToolPolicyContext,
} from '../policy/tool-policy';

const repoRoot = path.resolve(__dirname, '../../..');

interface Primitives {
  ssh: boolean;
  sensitive: SensitivePathResult;
  crossUser: boolean;
  mcpDenied: string | null;
  /** The model treats `reason` as an opaque string; a boundary vector uses `''`. */
  prIssue: { blocked: boolean; reason?: string; message?: string };
  bash: BypassBashPermissionResult;
  /** The devops-secret check's value: a reason, or null. */
  devopsSecret: string | null;
  /** `ctx.checkEnvSkillPermission`'s value (phase 4): a reason, or null. */
  envSkillDenied: string | null;
  /** `ctx.checkEnvPluginMcpPermission`'s value (step 6d): a reason, or null. */
  envMcpDenied: string | null;
  /** `classifyGhArgv`'s refusal for the dev-tools gh arm of step 1b: a reason, or null for an allowed argv. */
  ghArgv: string | null;
}

/** A sensitive-path check call: the check and its arguments. */
interface SensitiveCall {
  fn: 'checkBashSensitivePaths' | 'checkSensitivePath' | 'checkSensitiveGlob';
  /** A Glob base path that is `undefined` is written `null`. */
  args: Array<string | null>;
}

/** A devops-secret check call: the check and its arguments. */
interface DevopsCall {
  fn: 'checkDevopsSecretCommand' | 'checkDevopsSecretPath' | 'checkDevopsSecretGlob';
  args: string[];
}

interface MockedCall {
  tool: string;
  /** `null` stands for an undefined `toolInput`. */
  input: Record<string, unknown> | null;
  /** The sensitive-path call the model says the policy makes; `null`: none. */
  sensitiveCall: SensitiveCall | null;
  /** The devops-secret call the model says the policy makes; `null`: none. */
  devopsCall: DevopsCall | null;
  /** Set when the model says the policy calls `classifyGhArgv` (with the call's `input.args`). */
  ghArgvCall?: true;
  expect: Record<string, unknown>;
}

interface MockedRow {
  kind:
    | 'table'
    | 'tool-names'
    | 'boundary'
    | 'arguments'
    | 'incident'
    | 'native-write'
    | 'plan-pending'
    | 'env-plugin-mcp'
    | 'node-turn'
    | 'node-boundary'
    | 'node-card'
    | 'dev-tools-gh';
  mode: PermissionMode;
  isAdmin: boolean;
  aborted: boolean;
  handoff: boolean;
  prims: Primitives;
  /** Present only on `incident` rows; absent means `ctx.incidentReadOnly` stays undefined. */
  incidentReadOnly?: IncidentReadOnlyContext;
  /**
   * Present only on `native-write` rows: what `ctx.checkNativeWrite` returns. Absent means the
   * property stays undefined.
   */
  checkNativeWrite?: string | null;
  /**
   * Present only on `plan-pending` rows: what `ctx.checkPlanPending` returns. Absent means the
   * property stays undefined.
   */
  checkPlanPending?: string | null;
  /**
   * Present only on `node-turn` rows (#1531), `node-boundary` rows (#1534, with `checkNativeWrite`) and `node-card`
   * rows (#1532, with `stage`): `ctx.nodeTurn`. An endpoint stage's `cleared` is what its lookup returns; a hook stage's
   * `ownerTurn` (#1534) whether the speaker is the node's owner. Absent means the property stays undefined.
   */
  nodeTurn?: {
    nodeId: string;
    stage?: { at: 'hook'; ownerTurn: boolean } | { at: 'endpoint'; turnAlive: boolean; cleared: string | null };
  };
  calls: MockedCall[];
}

interface VectorFile {
  module: string;
  generator: string;
  lean: string;
  count: number;
  cases: Array<{ kind: string }>;
}

const vectors = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'verification/vectors/tool-policy.json'), 'utf8'),
) as VectorFile;

const MOCKED_KINDS = [
  'table',
  'tool-names',
  'boundary',
  'arguments',
  'incident',
  'native-write',
  'plan-pending',
  'env-plugin-mcp',
  'node-turn',
  'node-boundary',
  'node-card',
  'dev-tools-gh',
];
const rows = vectors.cases.filter((c) => MOCKED_KINDS.includes(c.kind)) as MockedRow[];

/**
 * Any defined context works: the PR-issue primitive is mocked, and the policy only tests
 * `ctx.handoffContext` for presence.
 */
const HANDOFF: HandoffContext = {
  handoffKind: 'plan-to-work',
  sourceIssueUrl: null,
  escapeEligible: false,
  tier: null,
  issueRequiredByUser: false,
  parentEpicUrl: null,
  chainId: 'chain-vectors',
  hopBudget: 1,
};

/**
 * The sensitive-path checks answer only `expected`, with `value`, and throw on any other check or
 * argument list, so the policy's choice of arguments is replayed along with its logic.
 */
function mockSensitiveChecks(expected: SensitiveCall | null, value: SensitivePathResult): void {
  const answer = (fn: SensitiveCall['fn'], args: Array<string | undefined>): SensitivePathResult => {
    if (
      expected !== null &&
      expected.fn === fn &&
      isDeepStrictEqual(
        args,
        expected.args.map((a) => a ?? undefined),
      )
    ) {
      return value;
    }
    throw new Error(`unexpected ${fn}(${JSON.stringify(args)}); the model calls ${JSON.stringify(expected)}`);
  };
  vi.mocked(checkBashSensitivePaths).mockImplementation((command) => answer('checkBashSensitivePaths', [command]));
  vi.mocked(checkSensitivePath).mockImplementation((filePath) => answer('checkSensitivePath', [filePath]));
  vi.mocked(checkSensitiveGlob).mockImplementation((pattern, basePath) =>
    answer('checkSensitiveGlob', [pattern, basePath]),
  );
}

/** The devops-secret checks answer only `expected`, with `value`, and throw on any other call. */
function mockDevopsChecks(expected: DevopsCall | null, value: string | null): void {
  const answer = (fn: DevopsCall['fn'], args: string[]): string | null => {
    if (expected !== null && expected.fn === fn && isDeepStrictEqual(args, expected.args)) return value;
    throw new Error(`unexpected ${fn}(${JSON.stringify(args)}); the model calls ${JSON.stringify(expected)}`);
  };
  vi.mocked(checkDevopsSecretCommand).mockImplementation((command) => answer('checkDevopsSecretCommand', [command]));
  vi.mocked(checkDevopsSecretPath).mockImplementation((filePath) => answer('checkDevopsSecretPath', [filePath]));
  vi.mocked(checkDevopsSecretGlob).mockImplementation((pattern, basePath) =>
    answer('checkDevopsSecretGlob', [pattern, basePath]),
  );
}

/** How many times the policy asked `classifyGhArgv` during the current call. */
let ghArgvAsks = 0;

/**
 * `classifyGhArgv` answers only a call the model says the policy makes, with that call's `input.args`
 * (`toolInput ?? {}`), and throws on any other: a refusal with `value` as its reason, or an allowed argv.
 */
function mockGhArgv(call: MockedCall, value: string | null): void {
  vi.mocked(classifyGhArgv).mockImplementation((args) => {
    ghArgvAsks += 1;
    if (call.ghArgvCall !== true || !isDeepStrictEqual(args, call.input?.args)) {
      throw new Error(`unexpected classifyGhArgv(${JSON.stringify(args)}) for ${JSON.stringify(call.tool)}`);
    }
    return value === null
      ? { ok: true, kind: 'read', summary: 'vector' }
      : { ok: false, code: 'internal-error', reason: value };
  });
}

function mockPrimitives(prims: Primitives): void {
  vi.mocked(isSshCommand).mockReturnValue(prims.ssh);
  vi.mocked(isCrossUserAccess).mockReturnValue(prims.crossUser);
  vi.mocked(handlePrIssuePrecondition).mockReturnValue(prims.prIssue as PrIssueGuardResult);
  vi.mocked(bypassBashPermissionDecision).mockReturnValue(prims.bash);
}

/** The tools the policy asked `ctx.checkNativeWrite` about during the current call. */
let nativeWriteAsks: string[] = [];
/** The tools the policy asked `ctx.checkEnvPluginMcpPermission` about during the current call. */
let envMcpAsks: string[] = [];

function contextOf(row: MockedRow): ToolPolicyContext {
  return {
    user: 'U0VECTOR01',
    isAdmin: row.isAdmin,
    mode: row.mode,
    aborted: row.aborted,
    isDangerousRuleDisabled: () => false,
    handoffContext: row.handoff ? HANDOFF : undefined,
    checkMcpToolPermission: () => row.prims.mcpDenied,
    checkEnvSkillPermission: () => row.prims.envSkillDenied,
    checkEnvPluginMcpPermission: (toolName: string) => {
      envMcpAsks.push(toolName);
      return row.prims.envMcpDenied;
    },
    ...(row.incidentReadOnly ? { incidentReadOnly: row.incidentReadOnly } : {}),
    ...('checkNativeWrite' in row
      ? {
          checkNativeWrite: (toolName: string) => {
            nativeWriteAsks.push(toolName);
            return row.checkNativeWrite ?? null;
          },
        }
      : {}),
    ...('checkPlanPending' in row ? { checkPlanPending: () => row.checkPlanPending ?? null } : {}),
    ...(row.nodeTurn ? { nodeTurn: nodeTurnOf(row.nodeTurn) } : {}),
  };
}

/** The row's `ctx.nodeTurn`: an endpoint stage's lookup answers every call with the row's value. */
function nodeTurnOf(nodeTurn: NonNullable<MockedRow['nodeTurn']>): NonNullable<ToolPolicyContext['nodeTurn']> {
  const { stage } = nodeTurn;
  if (!stage) return { nodeId: nodeTurn.nodeId };
  if (stage.at === 'hook') return { nodeId: nodeTurn.nodeId, stage: { at: 'hook', ownerTurn: stage.ownerTurn } };
  return {
    nodeId: nodeTurn.nodeId,
    stage: { at: 'endpoint', turnAlive: stage.turnAlive, cleared: () => stage.cleared },
  };
}

/** Replays every call of `selected`; returns the mismatches and how many calls ran. */
function replay(selected: MockedRow[]): { mismatches: string[]; calls: number } {
  const mismatches: string[] = [];
  let calls = 0;
  for (const row of selected) {
    mockPrimitives(row.prims);
    const ctx = contextOf(row);
    for (const call of row.calls) {
      calls += 1;
      mockSensitiveChecks(call.sensitiveCall, row.prims.sensitive);
      mockDevopsChecks(call.devopsCall, row.prims.devopsSecret);
      mockGhArgv(call, row.prims.ghArgv);
      ghArgvAsks = 0;
      nativeWriteAsks = [];
      envMcpAsks = [];
      let actual: unknown;
      try {
        // A JSON round trip drops `undefined` properties, which the vector file cannot hold.
        actual = JSON.parse(JSON.stringify(evaluateToolPolicy(call.tool, call.input ?? undefined, ctx)));
      } catch (error) {
        actual = { threw: error instanceof Error ? error.message : String(error) };
      }
      if (call.ghArgvCall === true && ghArgvAsks !== 1) {
        mismatches.push(`tool=${JSON.stringify(call.tool)}: classifyGhArgv asked ${ghArgvAsks} times, the model once`);
      }
      const strayAsks = nativeWriteAsks.filter((tool) => !NATIVE_WRITE_TOOLS.includes(tool));
      if (strayAsks.length > 0) {
        mismatches.push(`tool=${JSON.stringify(call.tool)}: checkNativeWrite asked about ${JSON.stringify(strayAsks)}`);
      }
      const strayMcpAsks = envMcpAsks.filter((tool) => row.isAdmin || !tool.startsWith('mcp__plugin_'));
      if (strayMcpAsks.length > 0) {
        mismatches.push(
          `tool=${JSON.stringify(call.tool)} isAdmin=${row.isAdmin}: checkEnvPluginMcpPermission asked about ${JSON.stringify(strayMcpAsks)}`,
        );
      }
      if (!isDeepStrictEqual(actual, call.expect)) {
        const { calls: _calls, ...context } = row;
        mismatches.push(
          `${JSON.stringify(context)} tool=${JSON.stringify(call.tool)} input=${JSON.stringify(call.input)}: ` +
            `model ${JSON.stringify(call.expect)}, code ${JSON.stringify(actual)}`,
        );
      }
    }
  }
  return { mismatches, calls };
}

function rowsOf(kind: MockedRow['kind']): MockedRow[] {
  return rows.filter((row) => row.kind === kind);
}

function callCount(selected: MockedRow[]): number {
  return selected.reduce((sum, row) => sum + row.calls.length, 0);
}

describe('tool-policy Lean conformance vectors (mocked primitives)', () => {
  it('carry exactly the cases they declare, each of a known kind', () => {
    expect(vectors.module).toBe('tool-policy');
    expect(vectors.count).toBe(vectors.cases.length);
    const known = [...MOCKED_KINDS, 'constants', 'concrete'];
    expect(vectors.cases.filter((c) => !known.includes(c.kind)).map((c) => c.kind)).toEqual([]);
  });

  it('were generated by the pinned Lean toolchain', () => {
    const toolchain = fs.readFileSync(path.join(repoRoot, 'verification/lean/lean-toolchain'), 'utf8').trim();
    expect(toolchain).toBe(`leanprover/lean4:v${vectors.lean}`);
  });

  it('hold the full truth table: 3 modes × 2^10 flag and primitive combinations, no repeats', () => {
    const table = rowsOf('table');
    expect(table).toHaveLength(3072);
    const combinations = new Set(table.map(({ calls: _calls, ...context }) => JSON.stringify(context)));
    expect(combinations.size).toBe(3072);
    // One call per path through the policy's tool-name tests, the same nine in every row.
    const tools = JSON.stringify(table[0].calls.map((c) => [c.tool, c.input]));
    expect(table.every((row) => JSON.stringify(row.calls.map((c) => [c.tool, c.input])) === tools)).toBe(true);
    expect(table[0].calls).toHaveLength(9);
  });

  it('set incidentReadOnly on every incident row and otherwise only on native-write, plan-pending, env-plugin-mcp and node-turn rows', () => {
    expect(rows.filter((row) => row.kind === 'incident' && row.incidentReadOnly === undefined)).toEqual([]);
    expect(
      rows.filter(
        (row) =>
          row.incidentReadOnly !== undefined &&
          row.kind !== 'incident' &&
          row.kind !== 'native-write' &&
          row.kind !== 'plan-pending' &&
          row.kind !== 'env-plugin-mcp' &&
          row.kind !== 'node-turn' &&
          row.kind !== 'node-boundary' &&
          row.kind !== 'node-card' &&
          row.kind !== 'dev-tools-gh',
      ),
    ).toEqual([]);
    const incident = rowsOf('incident');
    expect(new Set(incident.map((row) => `${row.mode}/${row.isAdmin}`)).size).toBe(6);
    // The incident tier only allows or denies, and the rows reach both outcomes.
    const decisions = new Set(incident.flatMap((row) => row.calls.map((call) => call.expect.decision)));
    expect([...decisions].sort()).toEqual(['allow', 'deny']);
  });

  it('set checkNativeWrite on exactly the native-write rows, in every mode, for admins and non-admins', () => {
    expect(
      rows.filter((row) => 'checkNativeWrite' in row !== (row.kind === 'native-write' || row.kind === 'node-boundary')),
    ).toEqual([]);
    const nativeWrite = rowsOf('native-write');
    expect(
      new Set(nativeWrite.map((row) => `${row.mode}/${row.isAdmin}/${row.incidentReadOnly !== undefined}`)).size,
    ).toBe(12);
    expect(new Set(nativeWrite.map((row) => row.checkNativeWrite))).toEqual(new Set([null, 'outside-reason', '']));
    // The rows reach the boundary's denial and leave other calls to the other steps.
    const reasons = nativeWrite.flatMap((row) => row.calls.map((call) => String(call.expect.reason)));
    expect(reasons.some((reason) => reason === 'write-boundary: outside-reason')).toBe(true);
    expect(reasons.some((reason) => reason === 'write-boundary: ')).toBe(true);
    expect(reasons.some((reason) => !reason.startsWith('write-boundary: '))).toBe(true);
  });

  it('set checkPlanPending on exactly the plan-pending rows, in every mode, for admins and non-admins (step 6c)', () => {
    expect(rows.filter((row) => 'checkPlanPending' in row !== (row.kind === 'plan-pending'))).toEqual([]);
    const plan = rowsOf('plan-pending');
    expect(new Set(plan.map((row) => `${row.mode}/${row.isAdmin}/${row.incidentReadOnly !== undefined}`)).size).toBe(
      12,
    );
    expect(new Set(plan.map((row) => row.checkPlanPending))).toEqual(new Set([null, 'plan-reason', '']));
    // A reason denies every call, admins and bypass included; with the check clear, other steps decide.
    for (const row of plan.filter((r) => typeof r.checkPlanPending === 'string')) {
      expect(row.calls.filter((call) => call.expect.decision !== 'deny')).toEqual([]);
    }
    const reasons = plan.flatMap((row) => row.calls.map((call) => String(call.expect.reason)));
    expect(reasons.some((reason) => reason === 'plan-pending: plan-reason')).toBe(true);
    expect(reasons.some((reason) => reason === 'plan-pending: ')).toBe(true);
    expect(reasons.some((reason) => !reason.startsWith('plan-pending: '))).toBe(true);
  });

  it('set envMcpDenied only on env-plugin-mcp rows, in every mode, for admins and non-admins (step 6d)', () => {
    expect(rows.filter((row) => row.prims.envMcpDenied !== null && row.kind !== 'env-plugin-mcp')).toEqual([]);
    const envMcp = rowsOf('env-plugin-mcp');
    expect(new Set(envMcp.map((row) => `${row.mode}/${row.isAdmin}/${row.incidentReadOnly !== undefined}`)).size).toBe(
      12,
    );
    expect(new Set(envMcp.map((row) => row.prims.envMcpDenied))).toEqual(new Set([null, 'acme-env', '']));
  });

  it('set nodeTurn on exactly the node rows; without the write boundary Write, Edit and NotebookEdit are always denied (step 0, #1531)', () => {
    expect(
      rows.filter(
        (row) =>
          (row.nodeTurn !== undefined) !==
          (row.kind === 'node-turn' || row.kind === 'node-boundary' || row.kind === 'node-card'),
      ),
    ).toEqual([]);
    const node = rowsOf('node-turn');
    expect(new Set(node.map((row) => `${row.mode}/${row.isAdmin}/${row.incidentReadOnly !== undefined}`)).size).toBe(
      12,
    );
    for (const row of node) {
      for (const call of row.calls.filter((c) => ['Write', 'Edit', 'NotebookEdit'].includes(c.tool))) {
        expect(call.expect.decision, call.tool).toBe('deny');
        expect(String(call.expect.reason).startsWith(`node-turn: ${call.tool} on node `)).toBe(true);
      }
    }
    // Other calls are left to the other steps (some allowed, some denied by them).
    const others = node.flatMap((row) => row.calls.filter((c) => !['Write', 'Edit', 'NotebookEdit'].includes(c.tool)));
    expect(others.some((call) => !String(call.expect.reason).startsWith('node-turn: '))).toBe(true);
    expect(others.filter((call) => String(call.expect.reason).startsWith('node-turn: '))).toEqual([]);
  });

  it('on node-boundary rows the write boundary decides the writers, as for any session, admins too (#1534, D7)', () => {
    const bounded = rowsOf('node-boundary');
    expect(new Set(bounded.map((row) => `${row.mode}/${row.isAdmin}/${row.checkNativeWrite}`)).size).toBe(18);
    const writes = bounded.flatMap((row) =>
      row.calls
        .filter((c) => ['Write', 'Edit', 'NotebookEdit'].includes(c.tool) && c.input)
        .map((call) => ({ row, call })),
    );
    // Step 0 is silent with the boundary; the boundary's refusal is the write-boundary deny.
    expect(writes.filter(({ call }) => String(call.expect.reason).startsWith('node-turn: '))).toEqual([]);
    expect(
      writes.some(
        ({ row, call }) =>
          row.checkNativeWrite === 'outside-reason' && call.expect.reason === 'write-boundary: outside-reason',
      ),
    ).toBe(true);
    expect(writes.some(({ row, call }) => row.checkNativeWrite === null && call.expect.decision === 'allow')).toBe(
      true,
    );
  });

  it('set nodeTurn.stage on exactly the node-card rows: no pass at the hook, only allow or deny at an endpoint (#1532)', () => {
    expect(rows.filter((row) => (row.nodeTurn?.stage !== undefined) !== (row.kind === 'node-card'))).toEqual([]);
    const card = rowsOf('node-card');
    expect(
      new Set(
        card.map(
          (row) =>
            `${JSON.stringify(row.nodeTurn?.stage)}/${row.mode}/${row.isAdmin}/${row.incidentReadOnly !== undefined}`,
        ),
      ).size,
    ).toBe(6 * 12);
    const decisions = new Set<string>();
    for (const row of card) {
      const stage = row.nodeTurn?.stage;
      for (const call of row.calls) {
        decisions.add(`${stage?.at}:${call.expect.decision}`);
        if (stage?.at === 'hook') expect(call.expect.decision).not.toBe('pass');
        if (stage?.at === 'endpoint') {
          expect(['allow', 'deny']).toContain(call.expect.decision);
          // An endpoint allow names the row's record exactly when the lookup found one.
          if (call.expect.decision === 'allow') expect(call.expect.clearance ?? null).toBe(stage.cleared);
          if (!stage.turnAlive) expect(call.expect.decision).toBe('deny');
        }
      }
    }
    // Every outcome is reached: the hook asks, allows and denies; an endpoint allows and denies.
    for (const seen of ['hook:ask', 'hook:allow', 'hook:deny', 'hook:classify', 'endpoint:allow', 'endpoint:deny']) {
      expect(decisions, seen).toContain(seen);
    }
    // #1534 — a listed MCP tool the tiers pass is allowed at the hook only on the owner's own turn.
    for (const row of card.filter((r) => r.nodeTurn?.stage?.at === 'hook')) {
      const stage = row.nodeTurn?.stage as { at: 'hook'; ownerTurn: boolean };
      for (const call of row.calls.filter((c) => c.tool === 'mcp__model-command__list')) {
        if (String(call.expect.reason).startsWith('node-card: ') && call.expect.decision === 'allow') {
          expect(stage.ownerTurn).toBe(true);
        }
        if (!stage.ownerTurn) expect(call.expect.decision).not.toBe('allow');
      }
    }
  });

  it('fire the environment plugin MCP step (6d) on non-admin `mcp__plugin_` calls only, outside incidents', () => {
    const denials = rows.flatMap((row) =>
      row.calls
        .filter((call) => String(call.expect.reason).startsWith('env-plugin-mcp:'))
        .map((call) => ({ row, call })),
    );
    expect(denials.length).toBeGreaterThan(0);
    expect(denials.some(({ call }) => call.expect.reason === `env-plugin-mcp: acme-env (${call.tool})`)).toBe(true);
    expect(denials.some(({ call }) => call.expect.reason === `env-plugin-mcp:  (${call.tool})`)).toBe(true);
    for (const { row, call } of denials) {
      expect(call.tool.startsWith('mcp__plugin_')).toBe(true);
      expect(row.isAdmin).toBe(false);
      expect(row.incidentReadOnly).toBeUndefined();
      expect(row.prims.envMcpDenied).not.toBeNull();
    }
    // Some env-plugin-mcp calls reach the step, others are decided first or pass it.
    const envMcpReasons = rowsOf('env-plugin-mcp').flatMap((row) => row.calls.map((c) => String(c.expect.reason)));
    expect(envMcpReasons.some((reason) => !reason.startsWith('env-plugin-mcp:'))).toBe(true);
  });

  it('fire the environment-skill step (phase 4) on non-admin ENV_GATED_TOOLS calls only', () => {
    const envDenials = rows.flatMap((row) =>
      row.calls.filter((call) => String(call.expect.reason).startsWith('env-skill:')).map((call) => ({ row, call })),
    );
    expect(envDenials.length).toBeGreaterThan(0);
    expect(envDenials.some(({ call }) => call.tool === 'Skill')).toBe(true);
    expect(envDenials.some(({ call }) => call.tool === 'Read')).toBe(true);
    for (const { row, call } of envDenials) {
      expect(ENV_GATED_TOOLS).toContain(call.tool);
      expect(row.isAdmin).toBe(false);
      expect(row.incidentReadOnly).toBeUndefined();
      expect(row.prims.envSkillDenied).not.toBeNull();
    }
  });

  it('set ghArgv only on dev-tools-gh rows, in every mode, for admins and non-admins (step 1b, dev-tools gh)', () => {
    expect(rows.filter((row) => row.prims.ghArgv !== null && row.kind !== 'dev-tools-gh')).toEqual([]);
    const gh = rowsOf('dev-tools-gh');
    expect(new Set(gh.map((row) => `${row.mode}/${row.isAdmin}/${row.incidentReadOnly !== undefined}`)).size).toBe(12);
    expect(new Set(gh.map((row) => row.prims.ghArgv))).toEqual(new Set([null, 'gh-reason', '']));
  });

  it('ask the classifier for the dev-tools gh tool only, and deny its refusal everywhere', () => {
    const asked = rows.flatMap((row) => row.calls.filter((call) => call.ghArgvCall === true));
    expect(asked.length).toBeGreaterThan(0);
    expect(new Set(asked.map((call) => call.tool))).toEqual(new Set(['mcp__dev-tools__gh']));
    // Every call of the tool asks it, whatever the row.
    expect(
      rows.flatMap((row) => row.calls.filter((c) => c.tool === 'mcp__dev-tools__gh' && c.ghArgvCall !== true)),
    ).toEqual([]);
    // A refusal denies in every mode, for admins, in incident sessions, with the message the model sees.
    for (const row of rowsOf('dev-tools-gh').filter((r) => r.prims.ghArgv !== null)) {
      for (const call of row.calls.filter((c) => c.ghArgvCall === true)) {
        expect(call.expect).toEqual({
          decision: 'deny',
          reason: `devops-secret: ${row.prims.ghArgv}`,
          denyMessage: `Blocked: ${row.prims.ghArgv}`,
        });
      }
    }
  });

  for (const kind of MOCKED_KINDS as MockedRow['kind'][]) {
    it(`agree with evaluateToolPolicy on every ${kind} call`, () => {
      const selected = rowsOf(kind);
      expect(selected.length).toBeGreaterThan(0);
      const { mismatches, calls } = replay(selected);
      expect(mismatches).toEqual([]);
      expect(calls).toBe(callCount(selected));
    });
  }

  it('agree on every mocked call in the file, all kinds together', () => {
    const { mismatches, calls } = replay(rows);
    expect(mismatches).toEqual([]);
    expect(calls).toBe(callCount(rows));
    expect(calls).toBeGreaterThan(13824);
  });
});
