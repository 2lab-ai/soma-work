/**
 * A closed task of a project is opened again, by its page's button and by the host itself (`reopenProjectTask`): the
 * same conversation, under the same task id, with what its project had kept of it. The real registry, archive and
 * vault; a transcript on disk proves the conversation, as for the board's 살리기.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DATA_DIR } from '../env-paths';
import { projectBoard } from '../projects/board';
import { setTaskSessions } from '../projects/lifecycle';
import { reopenProjectTask, setTaskReviver } from '../projects/reopen';
import { joinNewCard, recordProjectTask } from '../projects/task';
import type { Project } from '../projects/vault';
import { restoreArchivedCard } from '../session-archive';
import { __resetSessionLifecyclePolicyForTests } from '../session-lifecycle-policy';
import { SessionRegistry } from '../session-registry';
import { openTestVault, type TestVault } from '../test-utils/project-vault';

const OWNER = 'U0REOPEN01';
const GUEST = 'U0REOPEN02';
const OTHER = 'U0REOPEN03';
const CHANNEL = 'C0REOPEN';
const PR = 'https://github.com/acme/a/pull/7';

describe('reopenProjectTask', () => {
  let vault: TestVault;
  let project: Project;
  let registry: SessionRegistry;
  let configDir: string;

  function wipe() {
    for (const name of fs.readdirSync(DATA_DIR)) {
      if (/^(sessions\.json|archives)/.test(name))
        fs.rmSync(path.join(DATA_DIR, name), { recursive: true, force: true });
    }
  }
  beforeEach(() => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    wipe();
    // The archive store is a process singleton that makes its folder once.
    fs.mkdirSync(path.join(DATA_DIR, 'archives'), { recursive: true });
    __resetSessionLifecyclePolicyForTests(path.join(DATA_DIR, 'session-lifecycle.json'));
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reopen-claude-'));
    vault = openTestVault();
    project = vault.project(OWNER);
    registry = new SessionRegistry();
    const keyOf = (taskId: string) => {
      const session = registry.getSessionByTaskId(taskId);
      return session && registry.getSessionKey(session.channelId, session.threadTs);
    };
    setTaskSessions({ keyOf, halt: () => undefined });
    setTaskReviver({
      revive: (key) => registry.reviveSession(key),
      restore: (archived) =>
        restoreArchivedCard(archived, { configDir }, (cwd) => registry.restoreArchivedSession(archived, cwd)),
      taskIdAt: (key) => registry.getSessionByKey(key)?.taskId,
    });
  });
  afterEach(() => {
    setTaskReviver(undefined);
    setTaskSessions(undefined);
    vault.close();
    __resetSessionLifecyclePolicyForTests();
    fs.rmSync(configDir, { recursive: true, force: true });
    wipe();
  });

  /** A task that did its work, and whose conversation is on disk. */
  function task(threadTs: string, speaker = OWNER, request = 'List the coupons') {
    const session = registry.createSession(speaker, 'Someone', CHANNEL, threadTs);
    const key = registry.getSessionKey(CHANNEL, threadTs);
    expect(joinNewCard(session, key, { projectId: project.id, speaker, request })).toBeUndefined();
    const sid = randomUUID();
    const cwd = `/tmp/${speaker}/session_1793000000000_ab12cd34`;
    const dir = path.join(configDir, 'projects', `/private${cwd}`.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sid}.jsonl`), `${JSON.stringify({ type: 'user', cwd: `/private${cwd}` })}\n`);
    Object.assign(session, {
      sessionId: sid,
      state: 'MAIN',
      conversationId: `conv-${session.taskId}`,
      sessionWorkingDir: cwd,
      title: 'Coupons',
      executiveSummary: { tldr: ['Listed 7 coupons'] },
      taskUsage: { costUsd: 2, inputTokens: 1, outputTokens: 1, cacheCreateTokens: 1, cacheReadTokens: 1 },
      linkHistory: { issues: [], prs: [{ url: PR, type: 'pr', provider: 'github', status: 'open' }], docs: [] },
      codeChanges: { prs: [{ url: PR, state: 'open', additions: 40, deletions: 2 }], layers: {} },
    });
    recordProjectTask(session, key);
    return { session, key, sid, taskId: session.taskId as string };
  }
  const recordOf = (taskId: string) => vault.vault.tasks(project.id).find((r) => r.taskId === taskId);
  const now = () => vault.vault.get(project.id) as Project;

  it('a closed one: the same conversation under the same id, and its record goes on', async () => {
    const { key, sid, taskId } = task('100.001');
    const before = recordOf(taskId);
    registry.terminateSession(key);
    expect(recordOf(taskId)?.endedAt).toEqual(expect.any(Number));

    expect(await reopenProjectTask(project.id, taskId, OWNER)).toEqual({
      ok: true,
      taskId,
      sessionKey: key,
      reopened: true,
    });
    expect(registry.getSessionByKey(key)).toMatchObject({ sessionId: sid, taskId, activityState: 'idle' });
    expect(vault.vault.tasks(project.id)).toHaveLength(1);
    const { lastActivityAt: _at, ...kept } = before as NonNullable<typeof before>;
    expect(recordOf(taskId)).toMatchObject(kept);
    expect(recordOf(taskId)?.endedAt).toBeUndefined();
  });

  it('one that is open already is answered as it is, asleep it wakes, and out of the bin it is on the board again', async () => {
    const { key, session, taskId } = task('100.002');
    const open = { ok: true, taskId, sessionKey: key };
    expect(await reopenProjectTask(project.id, taskId, OWNER)).toEqual({ ...open, reopened: false });
    session.state = 'SLEEPING';
    expect(await reopenProjectTask(project.id, taskId, OWNER)).toEqual({ ...open, reopened: true });
    expect(session.state).toBe('MAIN');
    registry.trashSession(key);
    expect(await reopenProjectTask(project.id, taskId, OWNER)).toEqual({ ...open, reopened: true });
    expect(session.trashed).toBeFalsy();
  });

  it('its number is in use: it comes back under a new one, and what the project kept goes with it', async () => {
    const { key, taskId } = task('100.003');
    vault.vault.allow(project.id, { userId: OTHER, by: OWNER }, taskId);
    const before = recordOf(taskId);
    registry.terminateSession(key);
    // Its number went on with another thread meanwhile.
    registry.createSession(OWNER, 'Owner', CHANNEL, '100.004');
    expect(registry.adoptTaskId(registry.getSessionKey(CHANNEL, '100.004'), taskId)).toBe(true);
    // Asked for by the closed card, not by the one that has the number now.
    const outcome = await restoreOf(taskId);

    const back = registry.getSessionByKey(key)?.taskId as string;
    expect(outcome).toMatchObject({ ok: true, sessionKey: key });
    expect(back).not.toBe(taskId);
    expect(recordOf(back)).toMatchObject({
      title: 'Coupons',
      request: 'List the coupons',
      result: 'Listed 7 coupons',
      costUsd: 2,
      links: before?.links,
      work: before?.work,
      joinedAt: before?.joinedAt,
      conversationId: before?.conversationId,
    });
    expect(vault.vault.mayInstruct(now(), OTHER, back)).toBe(true);
  });

  it('its thread took another card since: the id of either opens the last one, and the page has one row', async () => {
    const first = task('100.005');
    registry.terminateSession(first.key);
    const second = task('100.005', OWNER, 'And the expired ones');
    expect(second.taskId).not.toBe(first.taskId);
    expect(await reopenProjectTask(project.id, first.taskId, OWNER)).toMatchObject({
      taskId: second.taskId,
      reopened: false,
    });
    registry.terminateSession(second.key);
    expect(await reopenProjectTask(project.id, first.taskId, OWNER)).toMatchObject({
      ok: true,
      taskId: second.taskId,
      sessionKey: second.key,
      reopened: true,
    });
    expect(registry.getSessionByKey(second.key)?.sessionId).toBe(second.sid);
    expect(projectBoard(now(), () => undefined).tasks).toHaveLength(1);
  });

  it('someone who was let into it may, and nobody else; the task stays its owner’s', async () => {
    const { key, taskId } = task('100.006');
    registry.terminateSession(key);
    for (const by of [GUEST, OTHER, '']) {
      expect(await reopenProjectTask(project.id, taskId, by)).toMatchObject({ ok: false, code: 'not-allowed' });
    }
    expect(registry.getSessionByKey(key)).toBeUndefined();
    vault.vault.allow(project.id, { userId: GUEST, by: OWNER }, taskId);
    expect(await reopenProjectTask(project.id, taskId, GUEST)).toMatchObject({ ok: true, reopened: true });
    expect(registry.getSessionByKey(key)?.ownerId).toBe(OWNER);
  });

  it('whoever may not instruct the thread’s last card opens it by no earlier one’s id', async () => {
    const first = task('100.008');
    vault.vault.allow(project.id, { userId: GUEST, by: OWNER }, first.taskId);
    registry.terminateSession(first.key);
    // Started on the project's page: the owner lets nobody into this one.
    const second = task('100.008', OWNER, 'And the expired ones');
    registry.terminateSession(second.key);
    for (const id of [first.taskId, second.taskId]) {
      expect(await reopenProjectTask(project.id, id, GUEST)).toMatchObject({ ok: false, code: 'not-allowed' });
    }
    expect(registry.getSessionByKey(second.key)).toBeUndefined();

    // Let into it, and taken back: from every card of the thread, which is one row on the page.
    vault.vault.allow(project.id, { userId: GUEST, by: OWNER }, second.taskId);
    expect(vault.vault.disallow(project.id, GUEST, second.taskId)).toMatchObject({ ok: true });
    for (const { taskId } of [first, second]) expect(vault.vault.mayInstruct(now(), GUEST, taskId)).toBe(false);
  });

  it('two at once open it once', async () => {
    const { key, taskId } = task('100.007');
    registry.terminateSession(key);
    const both = await Promise.all([1, 2].map(() => reopenProjectTask(project.id, taskId, OWNER)));
    expect(both).toEqual([
      { ok: true, taskId, sessionKey: key, reopened: true },
      { ok: true, taskId, sessionKey: key, reopened: false },
    ]);
  });

  describe('says why it cannot, and opens nothing', () => {
    it('a task of another project, of none, or that never was', async () => {
      const { key, taskId } = task('200.001');
      registry.terminateSession(key);
      const another = vault.project(OWNER, { name: 'Billing' });
      for (const [projectId, id] of [
        [another.id, taskId],
        [project.id, 'task-nowhere'],
        ['p-0123456789abcdef', taskId],
      ]) {
        expect(await reopenProjectTask(projectId, id, OWNER)).toMatchObject({ ok: false, code: 'missing' });
      }
      expect(registry.getSessionByKey(key)).toBeUndefined();
    });

    it('its project is archived', async () => {
      const { key, taskId } = task('200.002');
      registry.terminateSession(key);
      vault.vault.setArchived(project.id, true);
      expect(await reopenProjectTask(project.id, taskId, OWNER)).toMatchObject({ ok: false, code: 'archived' });
      expect(registry.getSessionByKey(key)).toBeUndefined();
    });

    it('nothing is left of its conversation', async () => {
      const { key, sid, taskId } = task('200.003');
      registry.terminateSession(key);
      const dirs = path.join(configDir, 'projects');
      for (const dir of fs.readdirSync(dirs)) fs.rmSync(path.join(dirs, dir, `${sid}.jsonl`));
      expect(await reopenProjectTask(project.id, taskId, OWNER)).toMatchObject({
        ok: false,
        code: 'transcript_missing',
        message: expect.any(String),
      });
      vault.join(project, 'task-never-ran', { sessionKey: 'work:C0REOPEN:9.9', channelId: CHANNEL, endedAt: 1 });
      expect(await reopenProjectTask(project.id, 'task-never-ran', OWNER)).toMatchObject({
        ok: false,
        code: 'no_conversation',
      });
      expect(registry.getAllSessions().size).toBe(0);
    });

    it('another person’s card runs in its thread', async () => {
      const { key, taskId } = task('200.004');
      registry.terminateSession(key);
      registry.createSession(OTHER, 'Other', CHANNEL, '200.004');
      expect(await reopenProjectTask(project.id, taskId, OWNER)).toMatchObject({ ok: false, code: 'forbidden' });
      expect(registry.getSessionByKey(key)?.ownerId).toBe(OTHER);
    });
  });

  /** The closed card of the thread itself, as the board's 살리기 brings it back. */
  async function restoreOf(taskId: string) {
    const { getArchiveStore } = await import('../session-archive');
    const archived = getArchiveStore().latestByTaskId(taskId);
    if (!archived) throw new Error('not archived');
    return restoreArchivedCard(archived, { configDir }, (cwd) => registry.restoreArchivedSession(archived, cwd));
  }
});
