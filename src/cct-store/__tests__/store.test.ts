import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  makeCctLegacyAttachmentSlot,
  makeCctSetupSlot,
  makeV1OAuthSlot,
  makeV1SetupSlot,
  makeV1Snapshot,
  makeV2Snapshot,
} from '../__fixtures__/snapshots';
import { migrateLegacyCooldowns } from '../migrate';
import { CctStore, LockCompromisedError, RevisionConflictError } from '../store';
import type { CctStoreSnapshot, LegacyV1Snapshot } from '../types';

async function makeTmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'cct-store-test-'));
}

describe('CctStore.load', () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await makeTmpDir();
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('creates empty v2 snapshot when file is missing', async () => {
    const store = new CctStore(path.join(tmp, 'cct-store.json'));
    const snap = await store.load();
    expect(snap).toEqual({
      version: 2,
      revision: 0,
      registry: { slots: [] },
      state: {},
    });
  });
});

describe('CctStore save/load round-trip', () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await makeTmpDir();
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('preserves both AuthKey CCT sub-arms (setup + legacy-attachment)', async () => {
    const filePath = path.join(tmp, 'cct-store.json');
    const store = new CctStore(filePath);
    const loaded = await store.load();

    const s1 = makeCctSetupSlot();
    const s2 = makeCctLegacyAttachmentSlot();
    const next: CctStoreSnapshot = {
      ...loaded,
      revision: loaded.revision + 1,
      registry: { activeKeyId: s1.keyId, slots: [s1, s2] },
      state: {
        [s1.keyId]: { authState: 'healthy', activeLeases: [] },
        [s2.keyId]: { authState: 'healthy', activeLeases: [] },
      },
    };
    await store.save(loaded.revision, next);

    const store2 = new CctStore(filePath);
    const readBack = await store2.load();
    expect(readBack.version).toBe(2);
    expect(readBack.registry.slots).toHaveLength(2);
    const [r1, r2] = readBack.registry.slots;
    expect(r1.kind).toBe('cct');
    expect(r2.kind).toBe('cct');
    if (r1.kind !== 'cct' || r2.kind !== 'cct') throw new Error('unreachable');
    expect(r1.source).toBe('setup');
    expect(r2.source).toBe('legacy-attachment');
    if (r2.source !== 'legacy-attachment') throw new Error('unreachable');
    expect(r2.oauthAttachment.accessToken).toBe('at-xyz');
    expect(r2.oauthAttachment.acknowledgedConsumerTosRisk).toBe(true);
    expect(readBack.revision).toBe(1);
  });

  it('durable write: no leftover tmp file after save', async () => {
    const filePath = path.join(tmp, 'cct-store.json');
    const store = new CctStore(filePath);
    const snap = await store.load();
    await store.save(snap.revision, { ...snap, revision: snap.revision + 1 });
    const entries = await fs.readdir(tmp);
    const leftovers = entries.filter((e) => e.startsWith('cct-store.json.tmp.'));
    expect(leftovers).toEqual([]);
  });
});

describe('CctStore CAS', () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await makeTmpDir();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('save throws RevisionConflictError when expected revision mismatches', async () => {
    const filePath = path.join(tmp, 'cct-store.json');
    const store = new CctStore(filePath);
    const snap = await store.load();

    // First writer commits revision 1
    await store.save(snap.revision, { ...snap, revision: snap.revision + 1 });

    // Second writer with stale expected=0 fails
    await expect(store.save(0, { ...snap, revision: 1 })).rejects.toBeInstanceOf(RevisionConflictError);
  });

  it('concurrent mutate: loser retries and sees winner edit', async () => {
    const filePath = path.join(tmp, 'cct-store.json');
    const store = new CctStore(filePath);
    // seed with two slots
    const s1 = makeCctSetupSlot();
    const s2 = makeCctSetupSlot({ keyId: '01HZZZAAAA0000000000000099', name: 'cct9' });
    const initial = await store.load();
    await store.save(initial.revision, {
      ...initial,
      revision: initial.revision + 1,
      registry: { slots: [s1, s2] },
      state: {
        [s1.keyId]: { authState: 'healthy', activeLeases: [] },
        [s2.keyId]: { authState: 'healthy', activeLeases: [] },
      },
    });

    // Two concurrent mutations — both set cooldown on a different slot.
    const [result1, result2] = await Promise.all([
      store.mutate((s) => {
        s.state[s1.keyId].cooldownUntil = '2026-04-19T00:00:00.000Z';
      }),
      store.mutate((s) => {
        s.state[s2.keyId].cooldownUntil = '2026-04-20T00:00:00.000Z';
      }),
    ]);
    expect(result1).toBeUndefined();
    expect(result2).toBeUndefined();

    const final = await new CctStore(filePath).load();
    expect(final.state[s1.keyId].cooldownUntil).toBe('2026-04-19T00:00:00.000Z');
    expect(final.state[s2.keyId].cooldownUntil).toBe('2026-04-20T00:00:00.000Z');
    // Two successive commits after seed: revisions 2 and 3 (seed left us at 1).
    expect(final.revision).toBe(3);
  });

  it('mutate retries up to 5 on CAS conflict then rethrows', async () => {
    const filePath = path.join(tmp, 'cct-store.json');
    const store = new CctStore(filePath);
    await store.load();

    // Force RevisionConflictError on every save by stubbing save to always throw.
    const saveSpy = vi.spyOn(store, 'save').mockImplementation(async (expected: number) => {
      throw new RevisionConflictError(expected, expected + 1);
    });
    let callCount = 0;
    await expect(
      store.mutate((_s) => {
        callCount++;
      }),
    ).rejects.toBeInstanceOf(RevisionConflictError);
    // 1 initial + 5 retries = 6 attempts.
    expect(callCount).toBe(6);
    expect(saveSpy).toHaveBeenCalledTimes(6);
    saveSpy.mockRestore();
  });

  it('writers sharing an instance never compete for the file lock, and a failed write does not stop the next', async () => {
    const store = new CctStore(path.join(tmp, 'cct-store.json'));
    const realLock = lockfile.lock.bind(lockfile);
    let holding = 0;
    let mostAtOnce = 0;
    vi.spyOn(lockfile, 'lock').mockImplementation(async (...args) => {
      mostAtOnce = Math.max(mostAtOnce, ++holding);
      const release = await realLock(...args);
      return async () => {
        await release();
        holding--;
      };
    });

    // A save queues when it is called, so this one fails ahead of all the others.
    const failing = store.save(99, makeV2Snapshot({ revision: 100, slots: [] }));
    const writers = Array.from({ length: 20 }, (_, i) =>
      store.mutate((snap) => {
        snap.state[`k${i}`] = { authState: 'healthy', activeLeases: [] };
      }),
    );

    await expect(failing).rejects.toBeInstanceOf(RevisionConflictError);
    await Promise.all(writers);
    expect(mostAtOnce).toBe(1);
    const final = await store.load();
    expect(Object.keys(final.state)).toHaveLength(20);
    expect(final.revision).toBe(20);
  });

  it('direct saves are written in call order, even when the first is slow to start', async () => {
    const store = new CctStore(path.join(tmp, 'cct-store.json'));
    const realMkdir = fs.mkdir.bind(fs);
    vi.spyOn(fs, 'mkdir').mockImplementationOnce(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return realMkdir(...args);
    });

    const first = store.save(0, makeV2Snapshot({ revision: 1, slots: [] }));
    const second = store.save(1, makeV2Snapshot({ revision: 2, slots: [] }));

    await expect(Promise.all([first, second])).resolves.toBeDefined();
    expect((await store.load()).revision).toBe(2);
  });
});

describe('CctStore.mutate deep-clone safety', () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await makeTmpDir();
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('takes a synchronous callback; an async one does not type-check', async () => {
    const store = new CctStore(path.join(tmp, 'cct-store.json'));
    // Never called. A callback that awaited another mutate of the same store
    // would wait for itself forever.
    const refused = () => {
      // @ts-expect-error async callback
      void store.mutate(async () => {});
      // @ts-expect-error callback that returns a promise
      void store.mutate(() => Promise.resolve(1));
    };
    expect(refused).toBeTypeOf('function');
    await expect(store.mutate(() => 1)).resolves.toBe(1);
  });

  it('callback cannot corrupt store by retaining snap ref after mutate returns', async () => {
    const filePath = path.join(tmp, 'cct-store.json');
    const store = new CctStore(filePath);

    const s1 = makeCctSetupSlot();
    await store.mutate((snap) => {
      snap.registry.slots.push(s1);
      snap.state[s1.keyId] = { authState: 'healthy', activeLeases: [] };
    });

    // Grab a ref and mutate it after mutate returned — must not affect disk.
    let escaped: CctStoreSnapshot | undefined;
    await store.mutate((snap) => {
      escaped = snap;
    });
    if (!escaped) throw new Error('escaped ref missing');
    escaped.registry.slots[0].name = 'HACKED';
    escaped.state[s1.keyId].cooldownUntil = '9999-01-01T00:00:00.000Z';

    const fresh = await new CctStore(filePath).load();
    expect(fresh.registry.slots[0].name).toBe('cct1');
    expect(fresh.state[s1.keyId].cooldownUntil).toBeUndefined();
  });
});

describe('migrateLegacyCooldowns', () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await makeTmpDir();
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('matches legacy entries by name, warns on orphans, renames source', async () => {
    const legacyPath = path.join(tmp, 'token-cooldowns.json');
    const entries = [
      { name: 'cct1', cooldownUntil: '2026-04-20T12:00:00.000Z' },
      { name: 'ghost', cooldownUntil: '2026-04-20T12:00:00.000Z' },
    ];
    await fs.writeFile(legacyPath, JSON.stringify({ entries }), 'utf8');

    const s1 = makeCctSetupSlot({ name: 'cct1' });
    const snap = makeV2Snapshot({ slots: [s1] });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await migrateLegacyCooldowns(snap, tmp);
    expect(result.didRename).toBe(true);
    const after = result.snapshot;
    expect(after.state[s1.keyId].cooldownUntil).toBe('2026-04-20T12:00:00.000Z');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("orphan legacy cooldown 'ghost'"));
    warnSpy.mockRestore();

    // Source renamed.
    await expect(fs.stat(legacyPath)).rejects.toThrow();
    const siblings = await fs.readdir(tmp);
    const renamed = siblings.find((e) => e.startsWith('token-cooldowns.json.migrated.'));
    expect(renamed).toBeTruthy();
  });

  it('is a no-op when legacy file does not exist', async () => {
    const snap = makeV2Snapshot();
    const result = await migrateLegacyCooldowns(snap, tmp);
    expect(result.didRename).toBe(false);
    expect(result.snapshot).toBe(snap);
  });
});

// ─────────────────────────────────────────────────────────────────────
// PR-A: load() persists v1 → v2 migration
// ─────────────────────────────────────────────────────────────────────
describe('CctStore.load — v1 → v2 migration on first read', () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await makeTmpDir();
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('upgrades a v1 file on disk: returned snapshot + on-disk file are both v2', async () => {
    const filePath = path.join(tmp, 'cct-store.json');
    const v1: LegacyV1Snapshot = makeV1Snapshot({
      revision: 7,
      activeSlotId: 'k-1',
      slots: [makeV1SetupSlot({ slotId: 'k-1' }), makeV1OAuthSlot({ slotId: 'k-2' })],
    });
    await fs.writeFile(filePath, JSON.stringify(v1, null, 2), 'utf8');

    const store = new CctStore(filePath);
    const loaded = await store.load();
    expect(loaded.version).toBe(2);
    expect(loaded.registry.activeKeyId).toBe('k-1');
    expect(loaded.registry.slots.map((s) => s.keyId)).toEqual(['k-1', 'k-2']);

    // Round-trip: re-reading the raw file must show v2 (persistence worked).
    const diskRaw = JSON.parse(await fs.readFile(filePath, 'utf8'));
    expect(diskRaw.version).toBe(2);
    expect(diskRaw.registry.activeKeyId).toBe('k-1');
    expect('activeSlotId' in diskRaw.registry).toBe(false);
  });

  it('v2 file is not re-written on load (no-op load preserves file mtime bytes)', async () => {
    const filePath = path.join(tmp, 'cct-store.json');
    const snap = makeV2Snapshot({ revision: 3, slots: [makeCctSetupSlot({ keyId: 'k-a' })] });
    await fs.writeFile(filePath, JSON.stringify(snap, null, 2), 'utf8');
    const before = await fs.readFile(filePath, 'utf8');

    const store = new CctStore(filePath);
    const loaded = await store.load();
    expect(loaded.version).toBe(2);
    expect(loaded.revision).toBe(3);

    const after = await fs.readFile(filePath, 'utf8');
    expect(after).toBe(before);
  });

  it('race: concurrent load on a fresh v1 file produces a single consistent v2 on disk', async () => {
    const filePath = path.join(tmp, 'cct-store.json');
    const v1 = makeV1Snapshot({ slots: [makeV1SetupSlot({ slotId: 'k-z' })] });
    await fs.writeFile(filePath, JSON.stringify(v1, null, 2), 'utf8');

    const results = await Promise.all([
      new CctStore(filePath).load(),
      new CctStore(filePath).load(),
      new CctStore(filePath).load(),
    ]);
    for (const r of results) {
      expect(r.version).toBe(2);
      expect(r.registry.slots[0].keyId).toBe('k-z');
    }
    const disk = JSON.parse(await fs.readFile(filePath, 'utf8'));
    expect(disk.version).toBe(2);
  });

  it('legacy-cooldown migration on a v1 snapshot is folded in and persisted as v2', async () => {
    const filePath = path.join(tmp, 'cct-store.json');
    const v1 = makeV1Snapshot({
      slots: [makeV1SetupSlot({ slotId: 'k-c', name: 'cctC' })],
    });
    await fs.writeFile(filePath, JSON.stringify(v1, null, 2), 'utf8');
    const legacyPath = path.join(tmp, 'token-cooldowns.json');
    await fs.writeFile(
      legacyPath,
      JSON.stringify({ entries: [{ name: 'cctC', cooldownUntil: '2026-04-30T00:00:00.000Z' }] }),
      'utf8',
    );

    const store = new CctStore(filePath);
    const loaded = await store.load();
    expect(loaded.version).toBe(2);
    expect(loaded.state['k-c'].cooldownUntil).toBe('2026-04-30T00:00:00.000Z');

    // The on-disk file must also reflect v2 + folded cooldown.
    const disk = JSON.parse(await fs.readFile(filePath, 'utf8'));
    expect(disk.version).toBe(2);
    expect(disk.state['k-c'].cooldownUntil).toBe('2026-04-30T00:00:00.000Z');
    // Legacy file renamed.
    await expect(fs.stat(legacyPath)).rejects.toThrow();
  });

  it('load() is safe when only the legacy cooldown file is present (no main v1 file)', async () => {
    const filePath = path.join(tmp, 'cct-store.json');
    const legacyPath = path.join(tmp, 'token-cooldowns.json');
    // No slot named 'ghostly' exists — the migrator warns but does not throw.
    await fs.writeFile(
      legacyPath,
      JSON.stringify({ entries: [{ name: 'ghostly', cooldownUntil: '2026-05-01T00:00:00.000Z' }] }),
      'utf8',
    );

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new CctStore(filePath);
    const loaded = await store.load();
    expect(loaded.version).toBe(2);
    expect(loaded.registry.slots).toEqual([]);
    warnSpy.mockRestore();
  });
});

describe('CctStore.load — malformed v2 recovery', () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await makeTmpDir();
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('reinterprets "version:2 with v1 body" as v1 and re-runs migration', async () => {
    const filePath = path.join(tmp, 'cct-store.json');
    // Shape observed on a production dev host: version was flipped to 2 but
    // slots/registry are still v1-shaped and `state` is absent entirely.
    const malformed = {
      version: 2,
      revision: 5135,
      registry: {
        slots: [
          {
            slotId: '01KPG2HKB3DXZY74QWVMBNC2X9',
            name: 'ai2',
            kind: 'setup_token',
            value: 'sk-ant-oat01-aaa',
            createdAt: '2026-04-18T10:35:21.827Z',
          },
          {
            slotId: '01KPG2HKBZJDTF9QPN0H19WHS5',
            name: 'ai3',
            kind: 'setup_token',
            value: 'sk-ant-oat01-bbb',
            createdAt: '2026-04-18T10:35:21.855Z',
          },
        ],
        activeSlotId: '01KPG2HKB3DXZY74QWVMBNC2X9',
      },
    };
    await fs.writeFile(filePath, JSON.stringify(malformed, null, 2), 'utf8');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new CctStore(filePath);
    const loaded = await store.load();

    // The in-memory snapshot is valid v2.
    expect(loaded.version).toBe(2);
    expect(loaded.revision).toBe(5135);
    expect(loaded.registry.activeKeyId).toBe('01KPG2HKB3DXZY74QWVMBNC2X9');
    expect(loaded.registry.slots).toHaveLength(2);
    for (const slot of loaded.registry.slots) {
      expect(slot.kind).toBe('cct');
      if (slot.kind !== 'cct') throw new Error('unreachable');
      expect(slot.source).toBe('setup');
      if (slot.source !== 'setup') throw new Error('unreachable');
      expect(typeof slot.keyId).toBe('string');
      expect(slot.keyId.length).toBeGreaterThan(0);
      expect(typeof slot.setupToken).toBe('string');
    }
    expect(loaded.state).toEqual({});

    // Disk is rewritten as proper v2.
    const disk = JSON.parse(await fs.readFile(filePath, 'utf8'));
    expect(disk.version).toBe(2);
    expect(disk.registry.activeKeyId).toBe('01KPG2HKB3DXZY74QWVMBNC2X9');
    expect('activeSlotId' in disk.registry).toBe(false);
    expect(disk.registry.slots[0]).toMatchObject({ kind: 'cct', source: 'setup' });
    expect(disk.registry.slots[0].setupToken).toBe('sk-ant-oat01-aaa');
    expect('slotId' in disk.registry.slots[0]).toBe(false);
    expect('value' in disk.registry.slots[0]).toBe(false);
    expect(disk.state).toEqual({});

    // We surface a single warning so operators notice the repair.
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('defaults missing `state` to {} on an otherwise valid v2 file', async () => {
    const filePath = path.join(tmp, 'cct-store.json');
    const missingStateV2 = {
      version: 2,
      revision: 1,
      registry: {
        activeKeyId: 'k-only',
        slots: [
          {
            kind: 'cct',
            source: 'setup',
            keyId: 'k-only',
            name: 'only',
            setupToken: 'sk-ant-oat01-solo',
            createdAt: '2026-04-18T00:00:00.000Z',
          },
        ],
      },
    };
    await fs.writeFile(filePath, JSON.stringify(missingStateV2, null, 2), 'utf8');

    const store = new CctStore(filePath);
    const loaded = await store.load();
    expect(loaded.version).toBe(2);
    // In-memory repair: subsequent `snap.state[keyId]` reads are safe.
    expect(loaded.state).toEqual({});

    // The first write after a repaired read persists the normalised shape.
    await store.mutate((snap) => {
      snap.state[snap.registry.slots[0].keyId] = { authState: 'healthy', activeLeases: [] };
    });
    const disk = JSON.parse(await fs.readFile(filePath, 'utf8'));
    expect(disk.state['k-only']).toEqual({ authState: 'healthy', activeLeases: [] });
  });
});

describe('CctStore — a store lock lost while it is held', () => {
  let tmp: string;
  let filePath: string;
  let uncaught: unknown[];
  let warnSpy: ReturnType<typeof vi.spyOn>;
  const onUncaught = (err: unknown): void => {
    uncaught.push(err);
  };
  const realLock = lockfile.lock.bind(lockfile);
  const realOpen = fs.open.bind(fs);
  const realRename = fs.rename.bind(fs);

  beforeEach(async () => {
    tmp = await makeTmpDir();
    filePath = path.join(tmp, 'cct-store.json');
    uncaught = [];
    process.on('uncaughtException', onUncaught);
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Only the lock library's 5 s refresh timer has to run ahead; file I/O stays real.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.now() });
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.off('uncaughtException', onUncaught);
    await fs.rm(tmp, { recursive: true, force: true });
  });

  /** Let the fake clock and the real file I/O move together until `work` settles. */
  async function drive<T>(work: Promise<T>): Promise<T> {
    let settled = false;
    const settle = (): void => {
      settled = true;
    };
    work.then(settle, settle);
    while (!settled) {
      await vi.advanceTimersByTimeAsync(10);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return work;
  }

  /**
   * Take the held lock away as a competitor does with one it finds stale
   * (remove its directory), then run the holder's refresh timer until the
   * library has reported the loss.
   */
  async function loseLock(competitor?: () => Promise<unknown>): Promise<void> {
    await fs.rmdir(`${filePath}.lock`);
    await competitor?.();
    const reported = (): boolean =>
      uncaught.length > 0 ||
      warnSpy.mock.calls.some((call: unknown[]) =>
        String(call[0]).startsWith('cct-store: lost the store lock while holding it'),
      );
    await vi.advanceTimersByTimeAsync(5_000);
    for (let turn = 0; turn < 2_000 && !reported(); turn++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(reported()).toBe(true);
  }

  /** Run `hook` in the first writer after its revision check and before its commit. */
  function beforeFirstCommit(hook: () => Promise<void>): void {
    let first = true;
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (first && String(args[0]).startsWith(`${filePath}.tmp.`)) {
        first = false;
        await hook();
      }
      return realOpen(...args);
    });
  }

  /** Renames onto the store file, i.e. committed writes. `hook` runs after the first one. */
  function countCommits(hook?: () => Promise<void>): { count: number } {
    const commits = { count: 0 };
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      await realRename(from, to);
      if (to !== filePath) return;
      commits.count++;
      if (commits.count === 1) await hook?.();
    });
    return commits;
  }

  async function seed(revision: number): Promise<void> {
    await fs.writeFile(filePath, JSON.stringify(makeV2Snapshot({ revision, slots: [] })), 'utf8');
  }

  async function onDisk(): Promise<CctStoreSnapshot> {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  }

  /** A change that leaves its own mark in the store. */
  const mark = (key: string) => (snap: CctStoreSnapshot) => {
    snap.state[key] = { authState: 'healthy', activeLeases: [] };
    return 'done';
  };

  it('retries the mutate and applies it once when the lock directory disappears', async () => {
    await seed(1);
    const commits = countCommits();
    const lockSpy = vi.spyOn(lockfile, 'lock');
    beforeFirstCommit(() => loseLock());

    const [outcome] = await Promise.allSettled([drive(new CctStore(filePath).mutate(mark('a')))]);

    // An uncaught exception here is what ended the whole bot process.
    expect(uncaught).toEqual([]);
    expect(outcome).toEqual({ status: 'fulfilled', value: 'done' });
    expect(lockSpy).toHaveBeenCalledTimes(2);
    expect(commits.count).toBe(1);
    expect(await onDisk()).toMatchObject({ revision: 2, state: { a: { authState: 'healthy' } } });
    // The abandoned attempt leaves no copy of the credentials behind.
    expect((await fs.readdir(tmp)).filter((name) => name.includes('.tmp.'))).toEqual([]);
  });

  it('gives up with LockCompromisedError, writing nothing, when every attempt loses its lock', async () => {
    await seed(1);
    const commits = countCommits();
    const lockSpy = vi.spyOn(lockfile, 'lock').mockImplementation(async (file, options) => {
      const release = await realLock(file, options);
      options?.onCompromised?.(Object.assign(new Error('lost'), { code: 'ECOMPROMISED' }));
      return release;
    });

    await expect(drive(new CctStore(filePath).mutate(mark('a')))).rejects.toBeInstanceOf(LockCompromisedError);

    // 1 initial + 5 retries, like a revision conflict.
    expect(lockSpy).toHaveBeenCalledTimes(6);
    expect(commits.count).toBe(0);
    expect(await onDisk()).toMatchObject({ revision: 1, state: {} });
  });

  it('fails a direct save that loses its lock, writes nothing, and lets the next write through', async () => {
    await seed(1);
    const store = new CctStore(filePath);
    beforeFirstCommit(() => loseLock());

    const next = makeV2Snapshot({ revision: 2, slots: [] });
    await expect(drive(store.save(1, next))).rejects.toBeInstanceOf(LockCompromisedError);
    expect((await onDisk()).revision).toBe(1);

    await expect(drive(store.mutate(mark('later')))).resolves.toBe('done');
    expect(await onDisk()).toMatchObject({ revision: 2, state: { later: { authState: 'healthy' } } });
  });

  it('still retries when the abandoned temp file cannot be removed', async () => {
    await seed(1);
    beforeFirstCommit(() => loseLock());
    vi.spyOn(fs, 'rm').mockRejectedValueOnce(new Error('EPERM'));

    await expect(drive(new CctStore(filePath).mutate(mark('a')))).resolves.toBe('done');

    expect((await onDisk()).revision).toBe(2);
  });

  it('keeps both changes when a second store writes after taking over the lock', async () => {
    await seed(1);
    const loser = new CctStore(filePath);
    const winner = new CctStore(filePath);
    beforeFirstCommit(() => loseLock(() => winner.mutate(mark('winner'))));

    await drive(loser.mutate(mark('loser')));

    expect(uncaught).toEqual([]);
    const disk = await onDisk();
    expect(Object.keys(disk.state).sort()).toEqual(['loser', 'winner']);
    expect(disk.revision).toBe(3);
  });

  it('retries a migration write and keeps the legacy cooldown it folded in', async () => {
    const v1 = makeV1Snapshot({ revision: 7, slots: [makeV1SetupSlot({ slotId: 'k-m', name: 'cctM' })] });
    await fs.writeFile(filePath, JSON.stringify(v1), 'utf8');
    await fs.writeFile(
      path.join(tmp, 'token-cooldowns.json'),
      JSON.stringify({ entries: [{ name: 'cctM', cooldownUntil: '2026-04-30T00:00:00.000Z' }] }),
      'utf8',
    );
    const commits = countCommits();
    beforeFirstCommit(() => loseLock());

    const loaded = await drive(new CctStore(filePath).load());

    expect(uncaught).toEqual([]);
    expect(commits.count).toBe(1);
    expect(loaded).toMatchObject({ version: 2, revision: 7 });
    expect(loaded.state['k-m'].cooldownUntil).toBe('2026-04-30T00:00:00.000Z');
    expect(await onDisk()).toEqual(loaded);
  });

  it('returns the result, without a second write, when the lock is lost after the commit', async () => {
    await seed(1);
    const commits = countCommits(() => loseLock());
    const change = vi.fn(mark('a'));

    await expect(drive(new CctStore(filePath).mutate(change))).resolves.toBe('done');

    expect(uncaught).toEqual([]);
    expect(change).toHaveBeenCalledTimes(1);
    expect(commits.count).toBe(1);
    expect((await onDisk()).revision).toBe(2);
  });

  it('reports the original error, not the failed release, when the lock is lost', async () => {
    await seed(4);
    vi.spyOn(lockfile, 'lock').mockImplementation(async (...args) => {
      const release = await realLock(...args);
      await loseLock();
      return release;
    });

    const stale = makeV2Snapshot({ revision: 2, slots: [] });
    await expect(drive(new CctStore(filePath).save(1, stale))).rejects.toBeInstanceOf(RevisionConflictError);

    expect(uncaught).toEqual([]);
    expect((await onDisk()).revision).toBe(4);
  });
});
