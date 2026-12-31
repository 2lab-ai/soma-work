/**
 * RED tests for the server-side pending permission-request store.
 *
 * Buttons in the permission prompt carry ONLY a requestId; the authoritative
 * request data (operation, requester, owner, skill, channel, originalText) is
 * read back from here (codex review: don't trust forgeable button fields).
 * Requests dedupe by (owner, skill, requester, operation) so a re-dispatch
 * after a partial grant doesn't spam B with duplicate prompts, and are marked
 * handled to prevent replay.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let tempDir: string;

vi.mock('../env-paths', () => ({
  get DATA_DIR() {
    return tempDir;
  },
  IS_DEV: true,
}));

vi.mock('../logger', () => ({
  Logger: class {
    debug() {}
    info() {}
    warn() {}
    error() {}
  },
}));

describe('skill-permission-request-store', () => {
  let store: typeof import('../skill-permission-request-store');

  const base = {
    operation: 'invoke' as const,
    requesterId: 'U0A',
    ownerId: 'U0B',
    skillName: 'deploy',
    channel: 'C1',
    threadTs: '171.1',
    originalText: '$<@U0B>:deploy',
  };

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-permreq-'));
    vi.resetModules();
    store = await import('../skill-permission-request-store');
  });

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it('creates a request with a requestId and round-trips it', () => {
    const req = store.createPermissionRequest(base);
    expect(req.requestId).toBeTruthy();
    const got = store.getPermissionRequest(req.requestId);
    expect(got).not.toBeNull();
    expect(got?.skillName).toBe('deploy');
    expect(got?.ownerId).toBe('U0B');
    expect(got?.originalText).toBe('$<@U0B>:deploy');
    expect(got?.handled).toBe(false);
  });

  it('dedupes an identical (owner, skill, requester, operation) request', () => {
    const a = store.createPermissionRequest(base);
    const b = store.createPermissionRequest(base);
    expect(b.requestId).toBe(a.requestId);
  });

  it('one meant for another task of the thread is another request', () => {
    const a = store.createPermissionRequest({ ...base, meantFor: { task: 'task_a' } });
    const b = store.createPermissionRequest({ ...base, meantFor: { task: 'task_b' } });
    expect(b.requestId).not.toBe(a.requestId);
    expect(b.meantFor).toEqual({ task: 'task_b' });
    const step = store.createPermissionRequest({ ...base, meantFor: { task: 'task_b', after: 'turn-1' } });
    const next = store.createPermissionRequest({ ...base, meantFor: { task: 'task_b', after: 'turn-2' } });
    expect(new Set([b, step, next].map(({ requestId }) => requestId)).size).toBe(3);
    expect(store.createPermissionRequest({ ...base, meantFor: { task: 'task_b' } }).requestId).toBe(b.requestId);
  });

  it('does NOT dedupe across different operations', () => {
    const inv = store.createPermissionRequest(base);
    const view = store.createPermissionRequest({ ...base, operation: 'view' });
    expect(view.requestId).not.toBe(inv.requestId);
  });

  it('marks a request handled to prevent replay', () => {
    const req = store.createPermissionRequest(base);
    store.markRequestHandled(req.requestId);
    expect(store.getPermissionRequest(req.requestId)?.handled).toBe(true);
    // A handled request no longer dedupes — a fresh attempt creates a new one.
    const again = store.createPermissionRequest(base);
    expect(again.requestId).not.toBe(req.requestId);
  });

  it('persists across a fresh module load', async () => {
    const req = store.createPermissionRequest(base);
    vi.resetModules();
    const reloaded = await import('../skill-permission-request-store');
    expect(reloaded.getPermissionRequest(req.requestId)?.skillName).toBe('deploy');
  });

  it('treats an expired request as absent', () => {
    const req = store.createPermissionRequest({ ...base, ttlMs: -1 });
    expect(store.getPermissionRequest(req.requestId)).toBeNull();
  });

  it('says whether it reused a pending ask', () => {
    expect(store.createPermissionRequest(base).reused).toBe(false);
    expect(store.createPermissionRequest(base).reused).toBe(true);
  });

  // Environment-skill requests: owner = the reserved ENV_SKILL_GRANT_OWNER, approved by any admin.
  describe('environment-skill requests', () => {
    const env = {
      operation: 'invoke' as const,
      requesterId: 'U0A',
      ownerId: 'env-skills',
      skillName: 'acme-env:post-deploy',
      channel: 'C1',
      threadTs: '171.1',
      originalText: 'continue',
    };

    it('dedupe per thread: the same ask from another thread is a new request', () => {
      const first = store.createPermissionRequest(env);
      expect(store.createPermissionRequest(env).requestId).toBe(first.requestId);
      const other = store.createPermissionRequest({ ...env, threadTs: '999.9' });
      expect(other.requestId).not.toBe(first.requestId);
      expect(other.reused).toBe(false);
    });

    it('record where each admin prompt went, and never persist the reused flag', () => {
      const req = store.createPermissionRequest(env);
      store.setRequestPrompts(req.requestId, [
        { channel: 'D1', ts: '1.1' },
        { channel: 'D2', ts: '2.2' },
      ]);
      const read = store.getPermissionRequest(req.requestId);
      expect(read?.prompts).toEqual([
        { channel: 'D1', ts: '1.1' },
        { channel: 'D2', ts: '2.2' },
      ]);
      expect(read && 'reused' in read).toBe(false);
      store.setRequestPrompts('missing', []); // no-op, no throw
    });
  });
});
