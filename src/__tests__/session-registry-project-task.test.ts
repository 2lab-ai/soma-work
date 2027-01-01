/**
 * A project's task stays one whatever happens to its session: closed and brought back, loaded after a restart, loaded or
 * restored under a new id. When that cannot be saved the session does not come back, and never as an ordinary task.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { projectFile } from '@soma/process-shared/projects/memory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DATA_DIR } from '../env-paths';
import { projectMembershipOf } from '../projects/turn';
import { type Project, ProjectVault, setProjectVault } from '../projects/vault';
import { type ArchivedSession, getArchiveStore } from '../session-archive';
import { __resetSessionLifecyclePolicyForTests } from '../session-lifecycle-policy';
import { SessionRegistry } from '../session-registry';
import { openTestVault, type TestVault } from '../test-utils/project-vault';

const OWNER = 'U0PROJOWN1';
const CHANNEL = 'C0PROJTASK';
const CWD = `/tmp/${OWNER}/session_1793000000000_ab12cd34`;
const DAY = 24 * 60 * 60 * 1000;
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const ARCHIVES = path.join(DATA_DIR, 'archives');

describe('SessionRegistry — a project’s task', () => {
  let vault: TestVault;
  let project: Project;
  let registry: SessionRegistry;

  function wipe() {
    for (const name of fs.readdirSync(DATA_DIR)) {
      if (/^sessions\.json/.test(name)) fs.rmSync(path.join(DATA_DIR, name), { recursive: true, force: true });
    }
    fs.rmSync(ARCHIVES, { recursive: true, force: true });
  }
  beforeEach(() => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    wipe();
    // The archive store is a process singleton that makes its folder once.
    fs.mkdirSync(ARCHIVES, { recursive: true });
    __resetSessionLifecyclePolicyForTests(path.join(DATA_DIR, 'session-lifecycle.json'));
    vault = openTestVault();
    project = vault.project(OWNER, { goal: 'ORBITAL-LANTERN goal' });
    registry = new SessionRegistry();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vault.close();
    __resetSessionLifecyclePolicyForTests();
    wipe();
  });

  /** A session that ran a turn as the project's task. */
  function task(threadTs: string) {
    const session = registry.createSession(OWNER, 'Owner', CHANNEL, threadTs);
    Object.assign(session, { sessionId: `sdk-${threadTs}`, state: 'MAIN', conversationId: `conv-${threadTs}` });
    session.sessionWorkingDir = CWD;
    const key = registry.getSessionKey(CHANNEL, threadTs);
    vault.join(project, session.taskId as string, { sessionKey: key, threadTs, channelId: CHANNEL });
    return { session, key, taskId: session.taskId as string };
  }
  const projectOf = (taskId: string | undefined) => {
    const membership = projectMembershipOf(taskId);
    return membership?.kind === 'project' ? membership.project.id : membership?.kind;
  };
  const recordOf = (taskId: string | undefined) => vault.vault.tasks(project.id).find((r) => r.taskId === taskId);
  function closed(key: string): ArchivedSession {
    expect(registry.terminateSession(key)).toBe(true);
    const archived = getArchiveStore()
      .listRecent(DAY)
      .find((a) => a.sessionKey === key);
    if (!archived) throw new Error('not archived');
    return archived;
  }
  /** The project folder as it is on disk, read anew. */
  const reopen = () => setProjectVault(new ProjectVault(vault.dir));
  const failToCarry = () =>
    vi.spyOn(vault.vault, 'carry').mockImplementation(() => {
      throw new Error('disk full');
    });

  describe('brought back from its archive', () => {
    it('is the project’s task again, no longer ended', () => {
      const { key, taskId } = task('100.001');
      const archived = closed(key);
      expect(recordOf(taskId)?.endedAt).toEqual(expect.any(Number));

      expect(registry.restoreArchivedSession(archived, CWD)).toMatchObject({ ok: true });
      expect(registry.getSessionByTaskId(taskId)).toBe(registry.getSession(CHANNEL, '100.001'));
      expect(projectOf(taskId)).toBe(project.id);
      expect(recordOf(taskId)).toMatchObject({ sessionKey: key });
      expect(recordOf(taskId)?.endedAt).toBeUndefined();
    });

    it('under a new id, when the old one is in use, it is in the same project', () => {
      const { key, taskId } = task('100.002');
      const archived = closed(key);
      const other = registry.createSession(OWNER, 'Owner', CHANNEL, '100.003');
      expect(registry.adoptTaskId(registry.getSessionKey(CHANNEL, '100.003'), taskId)).toBe(true);

      expect(registry.restoreArchivedSession(archived, CWD)).toMatchObject({ ok: true });
      const back = registry.getSession(CHANNEL, '100.002');
      expect(back?.taskId).not.toBe(taskId);
      expect(projectOf(back?.taskId)).toBe(project.id);
      expect(recordOf(back?.taskId)).toMatchObject({ sessionKey: key, threadTs: '100.002' });
      expect(other.taskId).toBe(taskId);
    });

    it('does not come back when its new id cannot be put into the project', () => {
      const { key, taskId } = task('100.004');
      const archived = closed(key);
      registry.createSession(OWNER, 'Owner', CHANNEL, '100.005');
      registry.adoptTaskId(registry.getSessionKey(CHANNEL, '100.005'), taskId);
      failToCarry();

      expect(registry.restoreArchivedSession(archived, CWD)).toEqual({
        ok: false,
        code: 'conflict',
        message: '이 작업을 프로젝트에 둔 채 되살리지 못했어요',
      });
      expect(registry.getSession(CHANNEL, '100.004')).toBeUndefined();
    });

    it.each([
      ['archived', () => void vault.vault.setArchived(project.id, true)],
      ['deleted', () => void vault.vault.delete(project.id)],
      [
        'unreadable',
        () => {
          const file = projectFile(vault.dir, project.id);
          for (const at of [file, `${file}.bak`]) fs.writeFileSync(at, 'cut off');
          reopen();
        },
      ],
    ])('does not come back while its project is %s', (_state, close) => {
      const { key } = task('100.006');
      const archived = closed(key);
      close();
      expect(registry.restoreArchivedSession(archived, CWD)).toMatchObject({ ok: false, code: 'conflict' });
      expect(registry.getSession(CHANNEL, '100.006')).toBeUndefined();
    });

    it('an ordinary task comes back whatever the projects are', () => {
      const plain = registry.createSession(OWNER, 'Owner', CHANNEL, '100.007');
      plain.sessionId = 'sdk-plain';
      const archived = closed(registry.getSessionKey(CHANNEL, '100.007'));
      vault.vault.delete(project.id);
      expect(registry.restoreArchivedSession(archived, CWD)).toMatchObject({ ok: true });
    });
  });

  describe('loaded after a restart', () => {
    it('is the project’s task, by the id it was saved with', () => {
      const { taskId } = task('200.001');
      registry.saveSessions();
      reopen();
      const after = new SessionRegistry();
      expect(after.loadSessions()).toBe(1);
      expect(after.getSession(CHANNEL, '200.001')?.taskId).toBe(taskId);
      expect(projectOf(taskId)).toBe(project.id);
    });

    /** Two saved sessions that claim one task id: the second is given its own. */
    function twoWithOneId() {
      const { taskId } = task('200.002');
      registry.saveSessions();
      const [saved] = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
      const twin = { ...saved, key: `${CHANNEL}-200.003`, threadTs: '200.003', sessionId: 'sdk-twin' };
      fs.writeFileSync(SESSIONS_FILE, JSON.stringify([saved, twin]));
      return taskId;
    }

    it('given a new id, it is in the same project', () => {
      const taskId = twoWithOneId();
      const after = new SessionRegistry();
      expect(after.loadSessions()).toBe(2);
      const twin = after.getSession(CHANNEL, '200.003');
      expect(twin?.taskId).not.toBe(taskId);
      expect(projectOf(twin?.taskId)).toBe(project.id);
    });

    it('is left out, with its file kept, when the new id cannot be put into the project; the others load', () => {
      const taskId = twoWithOneId();
      failToCarry();
      const after = new SessionRegistry();
      expect(after.loadSessions()).toBe(1);
      expect(after.getSession(CHANNEL, '200.002')?.taskId).toBe(taskId);
      expect(after.getSession(CHANNEL, '200.003')).toBeUndefined();
      const kept = fs
        .readdirSync(DATA_DIR)
        .filter((name) => name.startsWith('sessions.json.') && name !== 'sessions.json.bak');
      expect(kept.map((name) => fs.readFileSync(path.join(DATA_DIR, name), 'utf8')).join()).toContain('sdk-twin');
    });

    it('that slept too long while the bot was down is ended in the project too', () => {
      const { session, key, taskId } = task('200.004');
      session.state = 'SLEEPING';
      session.sleepStartedAt = new Date(Date.now() - 365 * DAY);
      registry.saveSessions();
      const after = new SessionRegistry();
      expect(after.loadSessions()).toBe(0);
      expect(recordOf(taskId)).toMatchObject({ sessionKey: key, endedAt: expect.any(Number) });
    });
  });

  it('a task the sweep ends after its sleep is ended in the project', async () => {
    const { session, taskId } = task('300.001');
    session.state = 'SLEEPING';
    session.sleepStartedAt = new Date(Date.now() - 365 * DAY);
    await registry.cleanupInactiveSessions();
    expect(registry.getSession(CHANNEL, '300.001')).toBeUndefined();
    expect(recordOf(taskId)?.endedAt).toEqual(expect.any(Number));
  });

  it('a new conversation of the same task stays in the project and reads it anew', () => {
    const { session, taskId } = task('300.002');
    session.projectPrompt = { projectId: 'p1', userRevision: '1.0', text: 'ORBITAL-LANTERN block' };
    expect(registry.resetSessionContext(CHANNEL, '300.002')).toBe(true);
    expect(session.projectPrompt).toBeUndefined();
    expect(session.taskId).toBe(taskId);
    expect(projectOf(taskId)).toBe(project.id);
  });

  it('what its prompt said of the project is in neither the saved sessions nor the archive', () => {
    const { session, key } = task('300.003');
    session.projectPrompt = { projectId: 'p1', userRevision: '1.0', text: 'ORBITAL-LANTERN block' };
    session.systemPrompt = 'You are…\nORBITAL-LANTERN block';
    registry.saveSessions();
    expect(fs.readFileSync(SESSIONS_FILE, 'utf8')).toContain('sdk-300.003');
    expect(fs.readFileSync(SESSIONS_FILE, 'utf8')).not.toContain('ORBITAL-LANTERN');
    expect(JSON.stringify(closed(key))).not.toContain('ORBITAL-LANTERN');
    for (const name of fs.readdirSync(ARCHIVES)) {
      expect(fs.readFileSync(path.join(ARCHIVES, name), 'utf8')).not.toContain('ORBITAL-LANTERN');
    }
  });
});
