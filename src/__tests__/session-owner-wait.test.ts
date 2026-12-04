import { describe, expect, it } from 'vitest';
import { waitsOnOwner } from '../session-owner-wait';

/**
 * 응답 대기 아카이브 (Z 2026-12-01) — one rule for "this session waits on its owner", read from what the session holds:
 * the sleeping card's mark on the board and the flag its archive keeps when the sleep runs out.
 */

function goal(overrides: Record<string, unknown> = {}) {
  return {
    goalId: 'g1',
    objective: 'ship the release',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    createdBy: 'U1',
    continuationCount: 1,
    maxContinuations: 10,
    epoch: 1,
    ...overrides,
  };
}

const QUESTION = { type: 'user_choice', question: 'prod 먼저 배포할까요?', choices: [] };

describe('waitsOnOwner', () => {
  it('its state waits', () => {
    expect(waitsOnOwner({ activityState: 'waiting' } as any)).toBe(true);
  });

  it('a question stays on its panel though its state reads idle (a restart that put it to sleep reset the state)', () => {
    expect(waitsOnOwner({ activityState: 'idle', actionPanel: { pendingQuestion: QUESTION } } as any)).toBe(true);
  });

  it('its plan waits to start; not while a turn works on it', () => {
    expect(waitsOnOwner({ activityState: 'idle', taskPlan: { state: 'awaiting' } } as any)).toBe(true);
    expect(waitsOnOwner({ activityState: 'working', taskPlan: { state: 'awaiting' } } as any)).toBe(false);
  });

  it('its goal asks (the cap question) or the loop stopped it; a person’s stop is no question', () => {
    expect(
      waitsOnOwner({ goal: goal({ continuationCount: 10, capDmPendingAt: 4242, capDecisionId: 'r1' }) } as any),
    ).toBe(true);
    expect(waitsOnOwner({ goal: goal({ phase: { kind: 'stopped', why: 'judge-failed', at: 9 } }) } as any)).toBe(true);
    expect(waitsOnOwner({ goal: goal({ phase: { kind: 'stopped', why: 'person-stopped', at: 9 } }) } as any)).toBe(
      false,
    );
  });

  it('nothing to answer: idle, working, or a goal that simply runs', () => {
    expect(waitsOnOwner({} as any)).toBe(false);
    expect(waitsOnOwner({ activityState: 'idle' } as any)).toBe(false);
    expect(waitsOnOwner({ activityState: 'working' } as any)).toBe(false);
    expect(waitsOnOwner({ activityState: 'idle', goal: goal() } as any)).toBe(false);
  });
});
