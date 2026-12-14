/**
 * `persistent` on a model without Codex's own mode (2026-12-14, review round 1 of #1661): Codex's persistent
 * instructions end the turn's opening user message, which the SDK keeps in the conversation and replays. So the
 * handler sends the block the way Codex's world state does — once per conversation, compaction epoch and deadline
 * window — marks it when the CLI takes the turn (`system/init`), and takes it back once the session leaves the mode.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { queryMock, mode } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  mode: { current: 'off' as 'native' | 'emulated' | 'off' },
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
vi.mock('../credentials-manager', () => ({
  ensureActiveSlotAuth: vi.fn(async () => ({ heartbeat: async () => {}, release: async () => {} })),
  getCredentialStatus: () => ({}),
  NoHealthySlotError: class NoHealthySlotError extends Error {},
}));
vi.mock('../credential-alert', () => ({ sendCredentialAlert: vi.fn(async () => {}) }));
vi.mock('../token-manager', () => ({ getTokenManager: () => ({}) }));
vi.mock('../auth/llmux-tenant-keys', () => ({ ensureTenantKey: vi.fn(async () => null) }));
vi.mock('../auth/query-env-builder', () => ({ buildQueryEnv: () => ({ env: {} }) }));
vi.mock('../conversation/recorder', () => ({ markRewoundTurns: vi.fn(async () => 0) }));
vi.mock('../agent-runtime/claude-code/build-stream-options', () => ({
  buildStreamOptions: vi.fn(async ({ session }: { session?: { sessionId?: string } }) => ({
    options: { model: 'claude-test', ...(session?.sessionId ? { resume: session.sessionId } : {}) },
    getStderrBuffer: () => '',
    persistentMode: mode.current,
  })),
}));

import { encodeContextAnchor } from '@soma/slack/context-anchor';
import { ClaudeHandler } from '../claude-handler';
import type { McpManager } from '../mcp-manager';
import { PERSISTENT_OFF_NOTICE, persistentDeadline } from '../session/persistent-effort';
import { asSdkQuery } from '../test-utils/fake-sdk-query';

const SID = 'a1b2c3d4-0000-4000-8000-000000000001';
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SLACK = { user: 'U1', channel: 'C1', threadTs: '1.1' } as never;

type TurnShape = { opens?: boolean; compacts?: boolean; answers?: boolean; foreignResult?: boolean; errs?: boolean };

/**
 * One turn of a fake CLI: records the opening content; opens the turn (`system/init`) unless told not to; can compact
 * inside the turn, or stop before answering (no result echoing the opening).
 */
function installTurn(openings: string[], opts: TurnShape = {}): void {
  queryMock.mockImplementationOnce(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const inputs = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();
    const gen = (async function* () {
      const opening = (await inputs.next()).value as { uuid: string; message: { content: string } };
      openings.push(opening.message.content);
      if (opts.opens !== false)
        yield { type: 'system', subtype: 'init', session_id: SID, model: 'claude-test', tools: [] };
      if (opts.compacts) yield { type: 'system', subtype: 'compact_boundary', session_id: SID, compact_metadata: {} };
      // A result for another send (an orphan drain's): it answers nothing of this turn.
      if (opts.foreignResult) {
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: '',
          num_turns: 0,
          session_id: SID,
          uuid: U(98),
          user_message_uuid: U(97),
        };
      }
      if (opts.answers === false) throw new Error('the CLI stopped before answering');
      yield {
        type: 'result',
        subtype: opts.opens === false || opts.errs ? 'error_during_execution' : 'success',
        is_error: opts.opens === false || opts.errs === true,
        result: 'done',
        num_turns: 1,
        session_id: SID,
        uuid: U(99),
        user_message_uuid: opening.uuid,
      };
    })();
    return asSdkQuery(gen, {
      interrupt: vi.fn(async () => ({ still_queued: [], cancelled: [] })),
      cancelAsyncMessage: vi.fn(async () => true),
    });
  });
}

async function turn(
  handler: ClaudeHandler,
  session: any,
  m: typeof mode.current,
  openings: string[],
  shape: boolean | TurnShape = true,
) {
  mode.current = m;
  const turnShape = typeof shape === 'boolean' ? { opens: shape } : shape;
  installTurn(openings, turnShape);
  // Only a turn asked to fail may fail: any other error fails the test (review round 4 of #1661).
  const failing = turnShape.opens === false || turnShape.answers === false || turnShape.errs === true;
  try {
    for await (const _ of handler.streamQuery('hi', session, undefined, undefined, SLACK, 'C1:1.1')) {
      // consume
    }
  } catch (error) {
    if (!failing) throw error;
  }
}

const newSession = (): any => ({ ownerId: 'U1', channelId: 'C1', threadTs: '1.1', compactionCount: 0 });
const handler = () => new ClaudeHandler({ getPluginManager: () => null } as unknown as McpManager);

// A fixed clock: a run that crossed 00:00 or 12:00 UTC would move the deadline between two turns (review round 3).
const NOW = Date.parse('2026-12-14T13:54:00Z');

describe('ClaudeHandler — the persistent block, by conversation state', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    queryMock.mockReset();
    mode.current = 'off';
  });

  it('sends it once, keeps quiet while the conversation holds it, takes it back once on leaving the mode', async () => {
    const h = handler();
    const session = newSession();
    const openings: string[] = [];
    await turn(h, session, 'emulated', openings);
    expect(openings[0].startsWith('hi\n\n<persistent_mode>\n# Instructions')).toBe(true);
    expect(openings[0]).toContain(`The task deadline is ${persistentDeadline(NOW)}.`);
    // Marked when the CLI opened the turn, for the conversation it opened.
    expect(session.persistentNotice).toEqual({ deadline: persistentDeadline(NOW), sessionId: SID, epoch: 0 });

    await turn(h, session, 'emulated', openings);
    expect(openings[1]).toBe('hi');

    // The owner switched to `high`: the next turn takes the block back — once.
    await turn(h, session, 'off', openings);
    expect(openings[2]).toBe(`hi\n\n${PERSISTENT_OFF_NOTICE}`);
    expect(session.persistentNotice).toEqual({ sessionId: SID, epoch: 0 });
    await turn(h, session, 'off', openings);
    expect(openings[3]).toBe('hi');
  });

  // Review round 2 of #1661.
  it('an off note the CLI never took is sent again on the next turn', async () => {
    const h = handler();
    const session = newSession();
    const openings: string[] = [];
    await turn(h, session, 'emulated', openings);
    await turn(h, session, 'off', openings, false);
    expect(openings[1]).toBe(`hi\n\n${PERSISTENT_OFF_NOTICE}`);
    expect(session.persistentNotice.deadline).toBe(persistentDeadline(NOW));
    await turn(h, session, 'off', openings);
    expect(openings[2]).toBe(`hi\n\n${PERSISTENT_OFF_NOTICE}`);
  });

  it('emulated, then Codex mode (the catalog came to list it), then off: our block is still taken back', async () => {
    const h = handler();
    const session = newSession();
    const openings: string[] = [];
    await turn(h, session, 'emulated', openings);
    await turn(h, session, 'native', openings);
    expect(openings[1]).toBe('hi');
    await turn(h, session, 'off', openings);
    expect(openings[2]).toBe(`hi\n\n${PERSISTENT_OFF_NOTICE}`);
  });

  it('a rollback that may have kept the block, on the turn that leaves the mode: taken back', async () => {
    const h = handler();
    const anchorOf = (n: number) => encodeContextAnchor({ sid: SID, epoch: 0, uuid: U(n) });
    const session: any = {
      ...newSession(),
      sessionId: SID,
      persistentNotice: { deadline: persistentDeadline(NOW), sessionId: SID, epoch: 0 },
      contextAnchor: anchorOf(9),
      pendingRewind: { anchor: anchorOf(5), label: '입력 직전', requestedAt: 500, requestedBy: 'U1', source: 'input' },
    };
    const openings: string[] = [];
    await turn(h, session, 'off', openings);
    expect(queryMock.mock.calls[0][0].options.resumeSessionAt).toBe(U(5));
    expect(openings[0]).toBe(`hi\n\n${PERSISTENT_OFF_NOTICE}`);
  });

  it('after a compaction the block goes again (the summary may have dropped it)', async () => {
    const h = handler();
    const session = newSession();
    const openings: string[] = [];
    await turn(h, session, 'emulated', openings);
    session.compactionCount = 1;
    await turn(h, session, 'emulated', openings);
    expect(openings[1]).toContain('<persistent_mode>');
    expect(session.persistentNotice.epoch).toBe(1);
  });

  it('a rollback applied to the turn sends it again (the cut may have dropped it)', async () => {
    const h = handler();
    const anchorOf = (n: number) => encodeContextAnchor({ sid: SID, epoch: 0, uuid: U(n) });
    const session: any = {
      ...newSession(),
      sessionId: SID,
      persistentNotice: { deadline: persistentDeadline(NOW), sessionId: SID, epoch: 0 },
      contextAnchor: anchorOf(9),
      pendingRewind: { anchor: anchorOf(3), label: '입력 직전', requestedAt: 500, requestedBy: 'U1', source: 'input' },
    };
    const openings: string[] = [];
    await turn(h, session, 'emulated', openings);
    expect(queryMock.mock.calls[0][0].options.resumeSessionAt).toBe(U(3));
    expect(openings[0]).toContain('<persistent_mode>');
  });

  it('a turn the CLI never opened leaves no mark: the next turn sends the block', async () => {
    const h = handler();
    const session = newSession();
    const openings: string[] = [];
    await turn(h, session, 'emulated', openings, false);
    expect(session.persistentNotice).toBeUndefined();
    await turn(h, session, 'emulated', openings);
    expect(openings[1]).toContain('<persistent_mode>');
  });

  // Review round 4 of #1661: after the block was taken back, a rollback or a compaction may cut the note.
  const rollingBackTo = (session: any, n: number) => {
    const anchorOf = (k: number) => encodeContextAnchor({ sid: SID, epoch: session.compactionCount ?? 0, uuid: U(k) });
    session.contextAnchor = anchorOf(9);
    session.pendingRewind = {
      anchor: anchorOf(n),
      label: '입력 직전',
      requestedAt: 500,
      requestedBy: 'U1',
      source: 'input',
    };
  };

  it('taken back, then a rollback on a Codex-mode turn: the next off turn takes the block back again', async () => {
    const h = handler();
    const session = newSession();
    const openings: string[] = [];
    await turn(h, session, 'emulated', openings);
    await turn(h, session, 'off', openings);
    expect(openings[1]).toBe(`hi\n\n${PERSISTENT_OFF_NOTICE}`);
    rollingBackTo(session, 4);
    await turn(h, session, 'native', openings);
    expect(openings[2]).toBe('hi');
    expect(session.persistentNotice.stale).toBe(true);
    await turn(h, session, 'off', openings);
    expect(openings[3]).toBe(`hi\n\n${PERSISTENT_OFF_NOTICE}`);
    await turn(h, session, 'off', openings);
    expect(openings[4]).toBe('hi');
  });

  it('taken back, then a rollback while off: the off note again, then quiet', async () => {
    const h = handler();
    const session = newSession();
    const openings: string[] = [];
    await turn(h, session, 'emulated', openings);
    await turn(h, session, 'off', openings);
    rollingBackTo(session, 4);
    await turn(h, session, 'off', openings);
    expect(openings[2]).toBe(`hi\n\n${PERSISTENT_OFF_NOTICE}`);
    await turn(h, session, 'off', openings);
    expect(openings[3]).toBe('hi');
  });

  it('taken back, then a compaction while off: the off note again, then quiet', async () => {
    const h = handler();
    const session = newSession();
    const openings: string[] = [];
    await turn(h, session, 'emulated', openings);
    await turn(h, session, 'off', openings);
    session.compactionCount = 1;
    await turn(h, session, 'off', openings);
    expect(openings[2]).toBe(`hi\n\n${PERSISTENT_OFF_NOTICE}`);
    await turn(h, session, 'off', openings);
    expect(openings[3]).toBe('hi');
  });

  // Review round 3 of #1661: the mark is set when the CLI answers the opening message, at the epoch it was sent in.
  // Review round 5 of #1661: once the CLI opened the turn the block may be recorded even if it never answers — a
  // possible block (stale) is taken back by an off turn and sent again by a persistent one.
  it('a turn the CLI opened but never answered leaves a possible block: the next persistent turn sends it again', async () => {
    const h = handler();
    const session = newSession();
    const openings: string[] = [];
    await turn(h, session, 'emulated', openings, { answers: false });
    expect(session.persistentNotice).toEqual({
      deadline: persistentDeadline(NOW),
      sessionId: SID,
      epoch: 0,
      stale: true,
    });
    await turn(h, session, 'emulated', openings);
    expect(openings[1]).toContain('<persistent_mode>');
    expect(session.persistentNotice).toEqual({ deadline: persistentDeadline(NOW), sessionId: SID, epoch: 0 });
  });

  it('a turn the CLI opened but never answered, then the owner switches off: the block is taken back', async () => {
    const h = handler();
    const session = newSession();
    const openings: string[] = [];
    await turn(h, session, 'emulated', openings, { answers: false });
    await turn(h, session, 'off', openings);
    expect(openings[1]).toBe(`hi\n\n${PERSISTENT_OFF_NOTICE}`);
    await turn(h, session, 'off', openings);
    expect(openings[2]).toBe('hi');
  });

  it('an error result echoing the opening does not confirm the block (review round 6)', async () => {
    const h = handler();
    const session = newSession();
    const openings: string[] = [];
    await turn(h, session, 'emulated', openings, { errs: true });
    expect(session.persistentNotice.stale).toBe(true);
    await turn(h, session, 'emulated', openings);
    expect(openings[1]).toContain('<persistent_mode>');
    expect(session.persistentNotice.stale).toBeUndefined();
  });

  it('a result answering another send does not confirm the block', async () => {
    const h = handler();
    const session = newSession();
    const openings: string[] = [];
    await turn(h, session, 'emulated', openings, { foreignResult: true, answers: false });
    expect(session.persistentNotice.stale).toBe(true);
    await turn(h, session, 'emulated', openings);
    expect(openings[1]).toContain('<persistent_mode>');
  });

  it('a turn the CLI never opened leaves nothing at all', async () => {
    const h = handler();
    const session = newSession();
    const openings: string[] = [];
    await turn(h, session, 'emulated', openings, false);
    expect(session.persistentNotice).toBeUndefined();
  });

  it('a compaction inside the turn that carried the block: the next turn sends it again', async () => {
    const h = handler();
    const session = newSession();
    const openings: string[] = [];
    await turn(h, session, 'emulated', openings, { compacts: true });
    expect(session.compactionCount).toBe(1);
    expect(session.persistentNotice.epoch).toBe(0);
    await turn(h, session, 'emulated', openings);
    expect(openings[1]).toContain('<persistent_mode>');
  });

  it("Codex's own mode sends nothing — llmux adds Codex's instructions to every request", async () => {
    const h = handler();
    const session = newSession();
    const openings: string[] = [];
    await turn(h, session, 'native', openings);
    expect(openings[0]).toBe('hi');
    expect(session.persistentNotice).toBeUndefined();
  });
});
