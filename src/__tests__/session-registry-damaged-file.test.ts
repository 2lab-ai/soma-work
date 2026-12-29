/**
 * A damaged sessions.json costs the damaged part, not every session (stage 0 of the projects work).
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_DATA_DIR } = vi.hoisted(() => {
  const os2 = require('node:os');
  const path2 = require('node:path');
  return { TEST_DATA_DIR: path2.join(os2.tmpdir(), `soma-work-registry-damaged-test-${process.pid}`) };
});
vi.mock('../env-paths', () => ({ DATA_DIR: TEST_DATA_DIR }));

/** While on, no copy of a damaged file can be made; everything else still writes. */
const noCopies = vi.hoisted(() => ({ on: false }));
/** Which files were flushed to disk before each save took the live name. */
const disk = vi.hoisted(() => ({
  opened: new Map<number, string>(),
  flushed: new Set<string>(),
  saves: [] as boolean[],
  /** While true, no save can take the live name. */
  full: false,
}));
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  const refuse = (target: unknown) => {
    if (noCopies.on && String(target).includes('.damaged-')) throw new Error('EIO');
  };
  const guarded = {
    linkSync: (from: fs.PathLike, to: fs.PathLike) => {
      refuse(to);
      real.linkSync(from, to);
    },
    renameSync: (from: fs.PathLike, to: fs.PathLike) => {
      refuse(to);
      const save = path.basename(String(to)) === 'sessions.json';
      if (save && disk.full) throw new Error('ENOSPC');
      real.renameSync(from, to);
      if (save) disk.saves.push(disk.flushed.has(String(from)));
    },
    openSync: (file: fs.PathLike, ...rest: [fs.OpenMode, fs.Mode?]) => {
      const fd = real.openSync(file, ...rest);
      disk.opened.set(fd, String(file));
      return fd;
    },
    fsyncSync: (fd: number) => {
      real.fsyncSync(fd);
      disk.flushed.add(disk.opened.get(fd) ?? '');
    },
  };
  return { ...real, ...guarded, default: { ...real, ...guarded } };
});

// Its writes land in DATA_DIR after the test that caused them.
vi.mock('../metrics/event-emitter', () => ({
  getMetricsEmitter: () => new Proxy({}, { get: () => async () => undefined }),
}));

import { pinNodePlacement } from '../remote-node-placement';
import { SessionRegistry } from '../session-registry';
import type { ConversationSession } from '../types';

const FILE = path.join(TEST_DATA_DIR, 'sessions.json');
const rec = (i: number, extra: Record<string, unknown> = {}) => ({
  key: `C1-${1000 + i}.1`,
  ownerId: 'U1',
  userId: 'U1',
  channelId: 'C1',
  threadTs: `${1000 + i}.1`,
  sessionId: `sid${i}`,
  taskId: `task-${i}`,
  isActive: true,
  lastActivity: new Date().toISOString(),
  state: 'MAIN',
  workflow: 'default',
  title: `t${i}`,
  ...extra,
});
const many = (n: number) => Array.from({ length: n }, (_, i) => rec(i));
const pretty = (value: unknown) => JSON.stringify(value, null, 2);
const onDisk = () => JSON.parse(fs.readFileSync(FILE, 'utf-8')) as Array<{ key: string }>;
const damagedCopies = () => fs.readdirSync(TEST_DATA_DIR).filter((name) => name.includes('.damaged-'));

function boot(opts = {}) {
  const registry = new SessionRegistry();
  const loaded = registry.loadSessions(opts);
  registry.saveSessions();
  return { registry, loaded };
}

describe('a damaged sessions.json', () => {
  beforeEach(() => {
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(path.join(TEST_DATA_DIR, 'archives'), { recursive: true }); // the archive store makes it once per process
  });
  afterEach(() => {
    noCopies.on = false;
    disk.full = false;
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  });

  it('is not written over while no copy of it can be kept', () => {
    const text = pretty(many(5)).slice(0, -20);
    fs.writeFileSync(FILE, text);
    noCopies.on = true;
    const { registry, loaded } = boot();
    expect(loaded).toBe(4);
    expect(() => registry.saveSessionsOrThrow()).toThrow('no copy');
    expect(fs.readFileSync(FILE, 'utf-8')).toBe(text);

    noCopies.on = false;
    registry.saveSessionsOrThrow();
    expect(onDisk()).toHaveLength(4);
    expect(fs.readFileSync(path.join(TEST_DATA_DIR, damagedCopies()[0]), 'utf-8')).toBe(text);
  });

  it('nor is one whose text is whole but holds a damaged record', () => {
    const text = pretty([rec(0), rec(1, { sourceWorkingDirs: { not: 'a list' } })]);
    fs.writeFileSync(FILE, text);
    noCopies.on = true;
    boot();
    expect(fs.readFileSync(FILE, 'utf-8')).toBe(text);
  });

  it('cut at the end, with no backup yet: only the cut record is lost, and the file is kept', () => {
    const text = pretty(many(50)).slice(0, -20);
    fs.writeFileSync(FILE, text);
    const { loaded } = boot();
    expect(loaded).toBe(49);
    expect(onDisk().map((s) => s.key)).toEqual(many(49).map((s) => s.key));
    expect(damagedCopies()).toHaveLength(1);
    expect(fs.readFileSync(path.join(TEST_DATA_DIR, damagedCopies()[0]), 'utf-8')).toBe(text);
  });

  it('emptied after a save: every session comes back from the backup', () => {
    fs.writeFileSync(FILE, pretty(many(50)));
    boot();
    fs.writeFileSync(FILE, '');
    const { loaded } = boot();
    expect(loaded).toBe(50);
    expect(onDisk().map((s) => s.key)).toEqual(many(50).map((s) => s.key));
  });

  it('one null record costs nothing else, and the original is kept', () => {
    const records: unknown[] = many(50);
    records.splice(10, 0, null);
    fs.writeFileSync(FILE, pretty(records));
    const { loaded } = boot();
    expect(loaded).toBe(50);
    expect(onDisk().map((s) => s.key)).toEqual(many(50).map((s) => s.key));
    expect(damagedCopies()).toHaveLength(1);
  });

  it('one record whose restore throws is left out, the ones after it load', () => {
    const records = many(5);
    records[2] = rec(2, { sourceWorkingDirs: { not: 'a list' } });
    fs.writeFileSync(FILE, pretty(records));
    const { loaded, registry } = boot();
    expect(loaded).toBe(4);
    expect(registry.getSession('C1', '1004.1')?.title).toBe('t4');
    expect(damagedCopies()).toHaveLength(1);
  });

  it('a halted session whose record cannot be restored stays locked', () => {
    const halt = { atMs: Date.now(), reason: 'flagged', category: 'cyber' };
    fs.writeFileSync(FILE, pretty([rec(0), rec(1, { safeguardHalt: halt, sourceWorkingDirs: { not: 'a list' } })]));
    const { registry } = boot();
    const { registry: afterRestart } = boot();
    expect(registry.createSession('U1', 'User', 'C1', '1001.1').safeguardHalt).toBeTruthy();
    expect(afterRestart.createSession('U1', 'User', 'C1', '1001.1').safeguardHalt).toBeTruthy();
  });

  it('so does one whose thread cannot be read, by the key it was saved under', () => {
    fs.writeFileSync(FILE, pretty([rec(0), rec(1, { safeguardHalt: { atMs: 1 }, channelId: '' })]));
    for (const { registry } of [boot(), boot()]) {
      expect(registry.createSession('U1', 'User', 'C1', '1001.1').safeguardHalt).toMatchObject({ atMs: 1 });
    }
  });

  it('so does one whose halt cannot be read either', () => {
    for (const safeguardHalt of [{}, { atMs: 'x' }, 'flagged', [], '', 0, false, null]) {
      fs.writeFileSync(FILE, pretty([rec(0), rec(1, { safeguardHalt, sourceWorkingDirs: { not: 'a list' } })]));
      for (const { registry } of [boot(), boot()]) {
        const halt = registry.createSession('U1', 'User', 'C1', '1001.1').safeguardHalt;
        expect(halt, JSON.stringify(safeguardHalt)).toMatchObject({ detail: expect.stringContaining('unreadable') });
      }
      fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
      fs.mkdirSync(TEST_DATA_DIR);
    }
  });

  it.each([
    [{ attempt_id: 'A1' }],
    [false],
  ])('an incident thread whose record cannot be restored is locked, not opened without its restrictions (%j)', (incidentRequest) => {
    const incident = { incidentRequest, sourceWorkingDirs: { not: 'a list' } };
    fs.writeFileSync(FILE, pretty([rec(0), rec(1, incident)]));
    const { registry, loaded } = boot();
    const { registry: afterRestart } = boot();
    expect(loaded).toBe(1);
    expect(registry.createSession('U1', 'User', 'C1', '1001.1').safeguardHalt).toBeTruthy();
    expect(afterRestart.createSession('U1', 'User', 'C1', '1001.1').safeguardHalt).toBeTruthy();
  });

  it.each([
    ['lastActivity', { lastActivity: '2026-12-2\uFFFDT00:00:00Z' }],
    ['no lastActivity', { lastActivity: undefined }],
    ['sleepStartedAt', { state: 'SLEEPING', sleepStartedAt: 'x' }],
    ['an empty sleepStartedAt', { state: 'SLEEPING', sleepStartedAt: '' }],
  ])('a date that does not parse (%s) stops no later save', (_name, damage) => {
    fs.writeFileSync(FILE, pretty([rec(0), rec(1, damage), rec(2)]));
    const { registry, loaded } = boot();
    expect(loaded).toBe(3);
    expect(() => registry.saveSessionsOrThrow()).not.toThrow();
    expect(onDisk()).toHaveLength(3);
  });

  it('starts no turn on its own from a damaged file: a cut turn waits for a person', () => {
    fs.writeFileSync(FILE, pretty([rec(0, { activityState: 'working' }), rec(1), rec(2)]).slice(0, -20));
    const { registry } = boot({ autoResumeAfterUncleanExit: true });
    expect(registry.isResumeHeldAfterUncleanExit()).toBe(true);
    expect(registry.getCrashRecoveredSessions()).toEqual([
      expect.objectContaining({
        sessionKey: expect.stringContaining('1000.1'),
        shouldAutoResume: false,
        resumeHeld: true,
      }),
    ]);
  });

  // A whole list with one bad record in it: that record may be the turn that was cut, or one that took over from it.
  it.each([
    ['null', null],
    ['one whose restore throws', rec(1, { sourceWorkingDirs: { not: 'a list' } })],
  ])('nor from a file with a record that is of no use (%s), which is rewritten without it at once', (_name, bad) => {
    const stopped = { shutdownNotificationSent: true, wasWorkingAtShutdown: false, activityState: 'idle' };
    const cut = { ...stopped, wasWorkingAtShutdown: true, activityState: 'working' };
    fs.writeFileSync(FILE, pretty([rec(0, cut), bad, rec(2, stopped)]));
    const registry = new SessionRegistry();
    expect(registry.loadSessions()).toBe(2);
    expect(registry.isResumeHeldAfterUncleanExit()).toBe(true);
    expect(registry.getCrashRecoveredSessions()).toEqual([
      expect.objectContaining({
        sessionKey: expect.stringContaining('1000.1'),
        shouldAutoResume: false,
        resumeHeld: true,
      }),
    ]);
    expect(registry.getSession('C1', '1000.1')).toMatchObject({
      activityState: 'idle',
      resumeHeldAt: expect.any(Number),
    });
    expect(onDisk().map((record) => record.key)).toEqual(['C1-1000.1', 'C1-1002.1']);
  });

  it.each([
    ['lastActivity', { lastActivity: '2026-12-2\uFFFDT00:00:00Z' }],
    ['sleepStartedAt', { state: 'SLEEPING', sleepStartedAt: 'x' }],
    ['an empty sleepStartedAt', { state: 'SLEEPING', sleepStartedAt: '' }],
    ['a null sleepStartedAt', { state: 'SLEEPING', sleepStartedAt: null }],
    // What `new Date` takes for a day in 1970, long expired.
    ['a sleepStartedAt that is false', { state: 'SLEEPING', sleepStartedAt: false }],
    ['a lastActivity that is 0', { lastActivity: 0 }],
  ])('nor from a file with a date that does not parse (%s), which is kept as it was', (_name, damage) => {
    const text = pretty([rec(0, { activityState: 'working' }), rec(1, damage)]);
    fs.writeFileSync(FILE, text);
    const { registry } = boot();
    expect(registry.isResumeHeldAfterUncleanExit()).toBe(true);
    expect(registry.getCrashRecoveredSessions()).toEqual([
      expect.objectContaining({ sessionKey: expect.stringContaining('1000.1'), shouldAutoResume: false }),
    ]);
    expect(onDisk()).toHaveLength(2);
    expect(fs.readFileSync(path.join(TEST_DATA_DIR, damagedCopies()[0]), 'utf-8')).toBe(text);
  });

  it('nor from a backup that was written at a graceful stop', () => {
    const stamped = { shutdownNotificationSent: true, wasWorkingAtShutdown: true, activityState: 'working' };
    fs.writeFileSync(`${FILE}.bak`, pretty([rec(0, stamped)]));
    fs.writeFileSync(FILE, '');
    const { registry } = boot();
    expect(registry.getCrashRecoveredSessions()).toEqual([
      expect.objectContaining({ shouldAutoResume: false, resumeHeld: true }),
    ]);
  });

  it('an idle session stamped by that stop is not told it waits for a person', () => {
    const idle = { shutdownNotificationSent: true, wasWorkingAtShutdown: false, activityState: 'idle' };
    fs.writeFileSync(FILE, pretty([rec(0, idle), rec(1, idle), rec(2, idle)]).slice(0, -20));
    expect(boot().registry.getCrashRecoveredSessions()).toEqual([]);
  });

  it('a file whose mode cannot be read is saved all the same, for its owner alone', () => {
    fs.writeFileSync(FILE, pretty(many(2)));
    const { registry } = boot();
    fs.rmSync(FILE);
    fs.symlinkSync(FILE, FILE); // ELOOP, not ENOENT
    expect(() => registry.saveSessionsOrThrow()).not.toThrow();
    expect(onDisk()).toHaveLength(2);
    expect(fs.statSync(FILE).mode & 0o777).toBe(0o600);
  });

  it('a whole file still resumes its cut turn, and keeps no damaged copy', () => {
    fs.writeFileSync(FILE, pretty([rec(0, { activityState: 'working' })]));
    const { registry } = boot();
    expect(registry.isResumeHeldAfterUncleanExit()).toBe(false);
    expect(registry.getCrashRecoveredSessions()[0].shouldAutoResume).toBe(true);
    expect(damagedCopies()).toEqual([]);
  });

  // The process that could not write it, or was not there to see it break, is gone.
  it.each([
    ['none yet', undefined],
    ['one older than the file', pretty(many(1))],
    ['a broken one', pretty(many(3)).slice(0, -20)],
  ])('a load leaves a backup of the file it read, before anything else is saved (there was %s)', (_name, before) => {
    if (before !== undefined) fs.writeFileSync(`${FILE}.bak`, before);
    fs.writeFileSync(FILE, pretty(many(3)));
    new SessionRegistry().loadSessions();
    expect(JSON.parse(fs.readFileSync(`${FILE}.bak`, 'utf-8'))).toHaveLength(3);
  });

  // Each change is made by the code that makes it, which leaves the save to its caller.
  const halt = (registry: SessionRegistry) => registry.haltSafeguardByKey('C1-1000.1', { atMs: 1 });
  const place = (_registry: SessionRegistry, session: ConversationSession) => {
    session.nodePlacement = { nodeId: 'n1' } as ConversationSession['nodePlacement'];
  };
  const pin = (_registry: SessionRegistry, session: ConversationSession) => pinNodePlacement(session, 1);
  const incident = { incidentRequest: { attempt_id: 'A1' } };
  const mark =
    (name: 'incidentAttemptFinishedId' | 'incidentAttemptPublishedId' | 'incidentResultOwedId') =>
    (_registry: SessionRegistry, session: ConversationSession) => {
      session[name] = 'A2'; // the load itself marks A1 finished and owed
    };
  it.each([
    ['a finished incident attempt', incident, mark('incidentAttemptFinishedId'), { incidentAttemptFinishedId: 'A2' }],
    ['a published one', incident, mark('incidentAttemptPublishedId'), { incidentAttemptPublishedId: 'A2' }],
    ['one whose result is owed', incident, mark('incidentResultOwedId'), { incidentResultOwedId: 'A2' }],
    ['a halt', {}, halt, { safeguardHalt: { atMs: 1 } }],
    ['a halt on an incident thread', incident, halt, { safeguardHalt: { atMs: 1 } }],
    ['a node placement', {}, place, { nodePlacement: { nodeId: 'n1' } }],
    ['a node pin', { nodePlacement: { nodeId: 'n1' } }, pin, { nodePlacement: { nodeId: 'n1', pinnedAt: 1 } }],
  ])('%s is in the backup with the save that follows it', (_name, before, change, after) => {
    fs.writeFileSync(FILE, pretty([rec(0, before), rec(1)]));
    const { registry } = boot();
    const session = registry.getSession('C1', '1000.1');
    if (!session) throw new Error('not loaded');
    change(registry, session);
    registry.saveSessions();
    const backup = JSON.parse(fs.readFileSync(`${FILE}.bak`, 'utf-8')) as unknown[];
    expect(backup).toContainEqual(expect.objectContaining(after));
  });

  it('a session a person ended does not come back from the backup', () => {
    fs.writeFileSync(FILE, pretty(many(3)));
    const { registry } = boot();
    registry.terminateSession('C1-1001.1');
    fs.writeFileSync(FILE, fs.readFileSync(FILE, 'utf-8').slice(0, -20));
    const { registry: next, loaded } = boot();
    expect(loaded).toBe(2);
    expect(next.getSession('C1', '1001.1')).toBeUndefined();
  });

  it('nor one that expired while the bot was down, though the backup still has it', () => {
    const expired = rec(1, { state: 'SLEEPING', sleepStartedAt: '2020-01-01T00:00:00Z' });
    fs.writeFileSync(FILE, pretty([rec(0), expired, rec(2)]));
    boot();
    expect(onDisk()).toHaveLength(2);
    fs.writeFileSync(`${FILE}.bak`, pretty([rec(0), expired, rec(2)]));
    fs.writeFileSync(FILE, '');
    const { registry, loaded } = boot();
    expect(loaded).toBe(2);
    expect(registry.getSession('C1', '1001.1')).toBeUndefined();
  });

  it('nor from one that could not be renewed when it ended, unless it was revived since', () => {
    fs.writeFileSync(FILE, pretty(many(3)));
    const { lastActivity } = rec(1);
    boot().registry.terminateSession('C1-1001.1');
    // With a time that cannot be read it is left out too: its archive has it, and can be revived.
    const later = new Date(Date.now() + 60_000).toISOString();
    for (const stale of [{ lastActivity }, { lastActivity: 'x' }, { lastActivity: [later] }]) {
      fs.writeFileSync(`${FILE}.bak`, pretty([rec(0), rec(1, stale), rec(2)]));
      fs.writeFileSync(FILE, '');
      const { registry, loaded } = boot();
      expect(loaded).toBe(2);
      expect(registry.getSession('C1', '1001.1')).toBeUndefined();
    }

    const revived = rec(1, { lastActivity: new Date(Date.now() + 1000).toISOString() });
    fs.writeFileSync(`${FILE}.bak`, pretty([rec(0), revived]));
    fs.writeFileSync(FILE, '');
    expect(boot().loaded).toBe(2);
  });

  // A power loss can tear only a file that was not flushed: with no backup to fall back on, this one is.
  it('is flushed itself before it is saved while its backup cannot be written', () => {
    fs.mkdirSync(path.join(`${FILE}.bak`, 'in the way'), { recursive: true });
    fs.writeFileSync(FILE, pretty(many(2)));
    const { registry } = boot();
    disk.saves = [];
    registry.terminateSession('C1-1001.1');
    expect(onDisk()).toHaveLength(1);
    expect(disk.saves).toEqual([true]);

    fs.rmSync(`${FILE}.bak`, { recursive: true });
    registry.saveSessions();
    registry.saveSessions();
    expect(disk.saves).toEqual([true, true, false]);
  });

  // A whole file is read without a look at its backup: an older one left by a power loss would bring the session back.
  it('is flushed when its backup is renewed, and only then', () => {
    fs.writeFileSync(FILE, pretty(many(3)));
    const { registry } = boot();
    disk.saves = [];
    registry.saveSessions();
    registry.terminateSession('C1-1001.1');
    registry.saveSessions();
    expect(disk.saves).toEqual([false, true, false]);
  });

  it('a save that fails leaves the file and its backup at the last one that did not, and the next is flushed', () => {
    fs.writeFileSync(FILE, pretty(many(3)));
    const { registry } = boot();
    const both = () => [FILE, `${FILE}.bak`].map((file) => fs.readFileSync(file, 'utf-8'));
    const before = both();
    disk.full = true;
    registry.terminateSession('C1-1001.1');
    expect(both()).toEqual(before);
    disk.full = false;
    disk.saves = [];
    registry.saveSessions();
    expect(disk.saves).toEqual([true]);
    expect(both().map((text) => JSON.parse(text).length)).toEqual([2, 2]);
  });
});
