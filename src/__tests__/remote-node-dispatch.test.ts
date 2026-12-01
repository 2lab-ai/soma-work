/**
 * #1534 (RN-5, V5.4 · R2) — the dispatch switch `remoteNodes.dispatch` (config.json, default false):
 *
 * - off (or on without registration): a placed card gets no node-turn port — the builder refuses it, no real node
 *   gets a spawn, and nothing of the remote code is loaded to decide that;
 * - on: only a placement an admin made (`placedBy` an admin) goes to the node — a placement anyone else made, or one
 *   that names no maker, is refused the same way. A card with no placement is never touched (golden).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetAdminUsersCache } from '../admin-utils';
import type { NodeTurnsPort } from '../agent-runtime/node-placement';
import { resolveNodeDispatch } from '../remote-node-dispatch';
import { parseRemoteNodesConfig, setRemoteNodesConfig } from '../remote-nodes-config';

const ADMIN = 'U0ADMIN1534';
const USER = 'U0USER01534';
const PORT: NodeTurnsPort = { prepare: vi.fn() as never };

const placed = (placedBy?: string) => ({
  ownerId: ADMIN,
  nodePlacement: { nodeId: 'node_a', workDir: '/Users/admin/soma-work/s1', ...(placedBy ? { placedBy } : {}) },
});

function switches(raw: unknown): void {
  setRemoteNodesConfig(parseRemoteNodesConfig(raw, () => undefined));
}

afterEach(() => {
  switches(undefined);
  delete process.env.ADMIN_USERS;
  resetAdminUsersCache();
});

describe('remoteNodes.dispatch (V5.4)', () => {
  it('is read with registration: on only when both are on', () => {
    const warnings: string[] = [];
    const on = parseRemoteNodesConfig(
      { registration: true, dispatch: true, publicUrl: 'https://soma.example.com' },
      (m) => warnings.push(m),
    );
    expect(on).toMatchObject({ registration: true, dispatch: true });
    expect(warnings).toEqual([]);
    const alone = parseRemoteNodesConfig({ dispatch: true }, (m) => warnings.push(m));
    expect(alone.dispatch).toBe(false);
    expect(warnings.join('\n')).toMatch(/dispatch.*registration/);
    expect(parseRemoteNodesConfig({ registration: true, publicUrl: 'https://s.example.com' }).dispatch).toBe(false);
    expect(parseRemoteNodesConfig({ registration: true, dispatch: 'yes', publicUrl: 'https://s.example.com' }).dispatch).toBe(
      false,
    );
  });

  it('off: a placed card gets no port, and the remote code is not loaded to say so', async () => {
    process.env.ADMIN_USERS = ADMIN;
    resetAdminUsersCache();
    const load = vi.fn(async () => PORT);
    switches({ registration: true, publicUrl: 'https://soma.example.com' });
    const decision = await resolveNodeDispatch(placed(ADMIN), { load });
    expect(decision).toMatchObject({ kind: 'refused' });
    expect(load).not.toHaveBeenCalled();
  });

  it('on: an admin’s placement goes to the node; anyone else’s, or an unsigned one, is refused', async () => {
    process.env.ADMIN_USERS = ADMIN;
    resetAdminUsersCache();
    const load = vi.fn(async () => PORT);
    switches({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' });
    expect(await resolveNodeDispatch(placed(ADMIN), { load })).toEqual({ kind: 'node', port: PORT });
    expect(await resolveNodeDispatch(placed(USER), { load })).toMatchObject({ kind: 'refused' });
    expect(await resolveNodeDispatch(placed(undefined), { load })).toMatchObject({ kind: 'refused' });
  });

  it('a card with no placement is never touched: local, whatever the switches', async () => {
    const load = vi.fn(async () => PORT);
    for (const raw of [undefined, { registration: true, dispatch: true, publicUrl: 'https://soma.example.com' }]) {
      switches(raw);
      expect(await resolveNodeDispatch({ ownerId: USER }, { load })).toEqual({ kind: 'local' });
      expect(await resolveNodeDispatch(undefined, { load })).toEqual({ kind: 'local' });
    }
    expect(load).not.toHaveBeenCalled();
  });
});
