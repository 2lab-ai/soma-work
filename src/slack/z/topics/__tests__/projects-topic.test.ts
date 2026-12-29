/**
 * `/z projects`: the per-user switch for the dashboard's projects. Off by default; only an accepted user can change it.
 */
import { describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({
  users: {} as Record<string, { accepted?: boolean; projects?: boolean }>,
  fail: false,
}));

vi.mock('../../../../user-settings-store', () => ({
  userSettingsStore: {
    getUserSettings: (u: string) => store.users[u],
    getUserProjects: (u: string) => store.users[u]?.projects === true,
    setUserProjects: (u: string, v: boolean) => {
      if (store.fail) throw new Error('disk full');
      store.users[u] = { ...(store.users[u] ?? { accepted: true }), projects: v };
    },
  },
}));

import { ProjectsHandler } from '../../../commands/projects-handler';
import { applyProjects, createProjectsTopicBinding, renderProjectsCard } from '../projects-topic';

const actionIds = (blocks: any[]) =>
  blocks.filter((b) => b.type === 'actions').flatMap((b) => b.elements.map((e: any) => e.action_id));

describe('projects topic', () => {
  it('the card shows the state with on/off buttons; off by default', async () => {
    store.users = { U1: { accepted: true } };
    const off = await renderProjectsCard({ userId: 'U1', issuedAt: 1 });
    expect(off.text).toContain('OFF');
    expect(actionIds(off.blocks)).toEqual(
      expect.arrayContaining(['z_setting_projects_set_on', 'z_setting_projects_set_off']),
    );
    store.users.U1.projects = true;
    expect((await renderProjectsCard({ userId: 'U1', issuedAt: 2 })).text).toContain('ON');
  });

  it('an accepted user turns it on and off; an unknown or pending one is refused and nothing is made', async () => {
    store.users = { U1: { accepted: true }, UP: { accepted: false } };
    expect(await applyProjects({ userId: 'U1', value: 'on' })).toMatchObject({ ok: true });
    expect(store.users.U1.projects).toBe(true);
    expect(await applyProjects({ userId: 'U1', value: 'off' })).toMatchObject({ ok: true });
    expect(store.users.U1.projects).toBe(false);
    expect(await applyProjects({ userId: 'UNEW', value: 'on' })).toMatchObject({ ok: false });
    expect(store.users.UNEW).toBeUndefined();
    expect(await applyProjects({ userId: 'UP', value: 'on' })).toMatchObject({ ok: false });
    expect(store.users.UP.projects).toBeUndefined();
  });

  it('a bad value is refused; a failed save is reported', async () => {
    store.users = { U1: { accepted: true } };
    expect(await applyProjects({ userId: 'U1', value: 'maybe' })).toMatchObject({ ok: false });
    store.fail = true;
    try {
      expect(await applyProjects({ userId: 'U1', value: 'on' })).toMatchObject({
        ok: false,
        description: 'disk full',
      });
    } finally {
      store.fail = false;
    }
  });

  it('the binding is the projects topic', () => {
    expect(createProjectsTopicBinding().topic).toBe('projects');
  });
});

describe('ProjectsHandler — `projects on|off`', () => {
  const h = new ProjectsHandler();
  const ctx = (text: string) =>
    ({ user: 'U1', text, threadTs: '1.1', channel: 'C1', say: vi.fn(async () => ({})) }) as any;

  it('takes projects, its status, on/off and the `/z` set form — nothing else', () => {
    for (const t of ['projects', 'projects status', 'projects on', 'PROJECTS OFF', '/projects on', 'projects set on']) {
      expect(h.canHandle(t), t).toBe(true);
    }
    for (const t of ['projects on now', 'projects are late', 'project on', 'please projects on']) {
      expect(h.canHandle(t), t).toBe(false);
    }
  });

  it('on saves and acks; bare shows the card; a refusal is said and nothing saved', async () => {
    store.users = { U1: { accepted: true } };
    const on = ctx('projects on');
    expect(await h.execute(on)).toEqual({ handled: true });
    expect(store.users.U1.projects).toBe(true);
    expect(on.say).toHaveBeenCalledWith({ text: expect.stringContaining('ON'), thread_ts: '1.1' });
    const bare = ctx('projects');
    await h.execute(bare);
    expect(bare.say.mock.calls[0][0].blocks.length).toBeGreaterThan(0);
    store.users = {};
    const refused = ctx('projects on');
    await h.execute(refused);
    expect(store.users.U1).toBeUndefined();
    expect(refused.say).toHaveBeenCalledWith({ text: expect.stringContaining('관리자 승인'), thread_ts: '1.1' });
  });
});
