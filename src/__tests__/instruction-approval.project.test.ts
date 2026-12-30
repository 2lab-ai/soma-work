/**
 * Who speaks in a project's task: its owner and the people the project lets in, and nobody else, whatever lets another
 * person's words into an ordinary task (an approval, trust, admin mode).
 */
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAdminUsersCache } from '../admin-utils';
import { InstructionApprovals } from '../instruction-approval';
import type { Project } from '../projects/vault';
import { openTestVault, type TestVault } from '../test-utils/project-vault';

const OWNER = 'U0OWNER1';
const OTHER = 'U0OTHER1';
const ADMIN = 'U0ADMIN1';
const KEY = 'C0WORK-100.000';

let test: TestVault;
let project: Project;
let released: string[];
const savedAdmins = process.env.ADMIN_USERS;

const session = (taskId: string, extra: object = {}) => ({
  taskId,
  ownerId: OWNER,
  channelId: 'C0WORK',
  threadTs: '100.000',
  approvedInstructors: [OTHER, ADMIN],
  ...extra,
});

function approvals(over: { postThreadNotice?: () => Promise<void> } = {}): InstructionApprovals {
  return new InstructionApprovals({
    storeFile: path.join(test.dir, 'instruction-approvals.json'),
    getSession: () => session('t-project') as never,
    saveSessions: () => {},
    // Everybody is trusted by everybody.
    isTrusted: () => true,
    trust: () => {},
    postOwnerDm: async () => ({ channel: 'D0OWNER', ts: '1' }),
    updateDm: async () => {},
    postThreadNotice: async () => {},
    release: async (request) => void released.push(request.requestId),
    broadcast: () => {},
    ...over,
  });
}

beforeEach(() => {
  process.env.ADMIN_USERS = ADMIN;
  resetAdminUsersCache();
  test = openTestVault();
  project = test.project(OWNER);
  test.join(project, 't-project');
  released = [];
});

afterEach(() => {
  if (savedAdmins === undefined) delete process.env.ADMIN_USERS;
  else process.env.ADMIN_USERS = savedAdmins;
  resetAdminUsersCache();
  test.close();
});

describe('InstructionApprovals.allows in a project’s task', () => {
  it('takes the owner’s words', () => {
    expect(approvals().allows({ sessionKey: KEY, session: session('t-project'), senderId: OWNER })).toBe(true);
  });

  it.each([
    ['someone approved for the session and trusted by the owner', { senderId: OTHER }],
    ['an admin', { senderId: ADMIN }],
    ['an admin in admin mode', { senderId: ADMIN, adminMode: true }],
  ])('refuses %s, who may speak in the same person’s ordinary task', (_who, input) => {
    const gate = approvals();
    expect(gate.allows({ sessionKey: KEY, session: session('t-project'), ...input })).toBe(false);
    expect(gate.allows({ sessionKey: KEY, session: session('t-ordinary'), ...input })).toBe(true);
  });

  it('takes the words of someone the project lets in, into the one task or into all; its session’s owner is one of them', () => {
    const gate = approvals();
    test.join(project, 't-second');
    const may = (taskId: string, extra: object = {}) =>
      gate.allows({ sessionKey: KEY, session: session(taskId, extra), senderId: OTHER });
    expect(may('t-project', { ownerId: OTHER })).toBe(false);
    test.vault.allow(project.id, { userId: OTHER, by: OWNER }, 't-project');
    expect([may('t-project'), may('t-second')]).toEqual([true, false]);
    test.vault.allow(project.id, { userId: OTHER, by: OWNER });
    expect(may('t-second')).toBe(true);
    test.vault.disallow(project.id, OTHER);
    expect([may('t-project', { ownerId: OTHER }), may('t-second')]).toEqual([false, false]);
  });

  it('refuses a message the owner approved once, when the task has gone into a project since', async () => {
    const gate = approvals();
    const { requestId } = await gate.hold({
      sessionKey: KEY,
      session: session('t-project') as never,
      senderId: OTHER,
      senderName: 'Other',
      instruction: {
        kind: 'message',
        ts: '101.000',
        text: 'deploy',
        at: 1,
        event: { user: OTHER, channel: 'C0WORK', thread_ts: '100.000', ts: '101.000', text: 'deploy' },
      },
    });
    const answer = gate.answer({ requestId, decision: 'approve', actor: OWNER, surface: 'slack' });
    expect(answer.ok).toBe(true);
    const words = { senderId: OTHER, approvalId: requestId, ts: '101.000', text: 'deploy' };
    expect(gate.allows({ sessionKey: KEY, session: session('t-project'), ...words })).toBe(false);
    expect(
      gate.allows({ sessionKey: KEY, session: session('t-ordinary', { approvedInstructors: [] }), ...words }),
    ).toBe(true);
  });

  it.each([
    ['deleted', () => void test.vault.delete(project.id)],
    ['unreadable', () => test.breakVault()],
  ])('refuses others while the project is %s too', (_state, change) => {
    change();
    const gate = approvals();
    expect(gate.allows({ sessionKey: KEY, session: session('t-project'), senderId: ADMIN, adminMode: true })).toBe(
      false,
    );
    // Nor its owner: the turn is refused with the reason where it would start.
    expect(gate.allows({ sessionKey: KEY, session: session('t-project'), senderId: OWNER })).toBe(false);
  });
});

it('words let in do not wait for a Slack that does not take the notice of it', async () => {
  let slow = false;
  const gate = approvals({ postThreadNotice: async () => (slow ? new Promise(() => {}) : undefined) });
  const { requestId } = await gate.hold({
    sessionKey: KEY,
    project: { id: project.id },
    thread: { channel: 'C0WORK', threadTs: '100.000' },
    senderId: OTHER,
    instruction: { kind: 'message', ts: '100.001', text: 'Paint it', at: 1, event: { channel: 'C0WORK' } },
  });
  slow = true;
  vi.useFakeTimers();
  try {
    const answered = gate.answer({ requestId, decision: 'approve', actor: OWNER, surface: 'dashboard' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(released).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(released).toEqual([requestId]);
    if (answered.ok) await answered.done;
    expect(gate.newTaskOnItsWay(KEY)).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});
