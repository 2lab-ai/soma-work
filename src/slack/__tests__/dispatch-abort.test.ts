/**
 * Unit tests for safe-stop on dispatch failure (#698).
 *
 * Trace: docs/archive/features/dispatch-safe-stop/trace.md (v3) §S1 —
 * DispatchAbortError construction + formatDispatchAbortMessage branch matrix.
 */

import { describe, expect, it } from 'vitest';
import type { HandoffContext } from '../../types';
import { DispatchAbortError, formatDispatchAbortMessage } from '../dispatch-abort';

function makeHandoffContext(overrides: Partial<HandoffContext> = {}): HandoffContext {
  return {
    handoffKind: 'plan-to-work',
    sourceIssueUrl: 'https://github.com/owner/repo/issues/42',
    parentEpicUrl: 'https://github.com/owner/repo/issues/10',
    escapeEligible: false,
    tier: 'medium',
    issueRequiredByUser: true,
    chainId: 'test-chain-uuid',
    hopBudget: 1,
    ...overrides,
  };
}

describe('DispatchAbortError', () => {
  it('T1.1 carries detail/workflow/handoffContext; name stable; extends Error', () => {
    const ctx = makeHandoffContext();
    const err = new DispatchAbortError('already transitioned', 'z-plan-to-work', ctx);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('DispatchAbortError');
    expect(err.detail).toBe('already transitioned');
    expect(err.workflow).toBe('z-plan-to-work');
    expect(err.handoffContext).toBe(ctx);
    expect(err.message).toContain('z-plan-to-work');
    expect(err.message).toContain('already transitioned');
  });
});

describe('formatDispatchAbortMessage', () => {
  it('T1.3 with handoffContext → includes sourceIssueUrl + chainId + parentEpicUrl', () => {
    const msg = formatDispatchAbortMessage({
      workflow: 'pr-review',
      detail: 'session missing',
      handoffContext: makeHandoffContext({
        sourceIssueUrl: 'https://github.com/owner/repo/issues/99',
        parentEpicUrl: 'https://github.com/owner/repo/issues/50',
        chainId: 'abc-def-123',
      }),
    });
    expect(msg).toContain('Dispatch 실패 — safe-stop');
    expect(msg).toContain('transition-failed');
    expect(msg).toContain('session missing');
    expect(msg).toContain('https://github.com/owner/repo/issues/99');
    expect(msg).toContain('https://github.com/owner/repo/issues/50');
    expect(msg).toContain('abc-def-123');
  });

  it('T1.4 without handoffContext → Chain shows "N/A — direct session"; Issue shows "N/A"', () => {
    const msg = formatDispatchAbortMessage({
      workflow: 'deploy',
      detail: 'session already transitioned',
      handoffContext: undefined,
    });
    expect(msg).toContain('`deploy`');
    expect(msg).toContain('N/A — direct session');
    expect(msg).toContain('Issue: N/A');
    expect(msg).toContain('Epic: N/A');
  });
});
