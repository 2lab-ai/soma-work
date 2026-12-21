/**
 * RN-10a (#1675) — the node agent puts a new bundle in place (`self-update.ts`): fetched from the main host, its size and
 * sha256 checked against the authenticated `update` frame **before** anything is written near its place, written to
 * `bin/soma-agent.next.mjs` (fsynced), run once (`version`) on this node's Node.js, then the running file kept as
 * `bin/soma-agent.prev.mjs` and the new one renamed over it — a reader sees the old bytes or the new, never a part. A
 * trial marker makes the next starts count: a new bundle that does not reach the main host within a few starts (or a
 * few minutes) is replaced by the previous one, and the rollback is reported once (`boot-failed`).
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { UpdateFrame } from '@soma/remote-node/control-frames';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type ApplyUpdateDeps,
  applyUpdate,
  bootGuard,
  fetchBundle,
  readUpdateReport,
  rollbackTrial,
  TRIAL_MAX_BOOTS,
  takeUpdateReport,
  trialPassed,
  type UpdatePaths,
  updatePaths,
} from '../self-update';

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

const OLD = Buffer.from('#!/usr/bin/env node\n// soma-agent-version: 0.5.0\nconsole.log("old");\n');
const NEW = Buffer.from('#!/usr/bin/env node\n// soma-agent-version: 0.5.1\nconsole.log("new");\n');
const OFFER: UpdateFrame = { type: 'update', version: '0.5.1', sha256: sha(NEW), size: NEW.length };

let home: string;
let paths: UpdatePaths;
let fetched: string[];
let clock: number;

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-self-update-')));
  paths = updatePaths(home);
  fs.mkdirSync(paths.bin, { recursive: true, mode: 0o700 });
  fs.writeFileSync(paths.bundle, OLD, { mode: 0o644 });
  fetched = [];
  clock = 5_000_000;
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function deps(over: Partial<ApplyUpdateDeps> = {}): ApplyUpdateDeps {
  return {
    paths,
    running: paths.bundle,
    runningSha256: sha(OLD),
    runningVersion: '0.5.0',
    mainUrl: 'https://main.example',
    fetchBundle: async (url) => {
      fetched.push(url);
      return NEW;
    },
    checkBundle: async () => 'soma-agent 0.5.1\n',
    now: () => clock,
    ...over,
  };
}

const unchanged = () => {
  expect(fs.readFileSync(paths.bundle).equals(OLD)).toBe(true);
  expect(fs.existsSync(paths.next)).toBe(false);
  expect(fs.existsSync(paths.prev)).toBe(false);
  expect(fs.existsSync(paths.trial)).toBe(false);
};

describe('RN-10a — applying an offered bundle', () => {
  it('fetches it by its hash from the main host, checks it, keeps the old one as .prev, renames the new one in', async () => {
    const before = fs.statSync(paths.bundle);
    const outcome = await applyUpdate(OFFER, new AbortController().signal, deps());
    expect(outcome).toEqual({ ok: true });
    expect(fetched).toEqual([`https://main.example/agent/bundle/${OFFER.sha256}.mjs`]);
    expect(fs.readFileSync(paths.bundle).equals(NEW)).toBe(true);
    expect(fs.readFileSync(paths.prev).equals(OLD)).toBe(true);
    expect(fs.existsSync(paths.next)).toBe(false);
    // The old file was never written: its very inode is now .prev; the new one arrived by one rename.
    expect(fs.statSync(paths.prev).ino).toBe(before.ino);
    expect(fs.statSync(paths.bundle).ino).not.toBe(before.ino);
    expect(fs.statSync(paths.bundle).mode & 0o777).toBe(0o644);
    // The next starts are a trial of it.
    expect(JSON.parse(fs.readFileSync(paths.trial, 'utf8'))).toEqual({
      version: '0.5.1',
      sha256: OFFER.sha256,
      prevVersion: '0.5.0',
      prevSha256: sha(OLD),
      startedAt: clock,
      boots: 0,
    });
  });

  it('a wrong sha256: nothing replaced, nothing written beside it — hash-mismatch', async () => {
    // The old bundle, served in place of the new: the same size, another hash.
    expect(OLD.length).toBe(NEW.length);
    const outcome = await applyUpdate(OFFER, new AbortController().signal, deps({ fetchBundle: async () => OLD }));
    expect(outcome).toEqual({ ok: false, reason: 'hash-mismatch' });
    unchanged();
    const impostor = Buffer.from(NEW.toString().replace('new', 'bad'));
    expect(impostor.length).toBe(NEW.length);
    expect(await applyUpdate(OFFER, new AbortController().signal, deps({ fetchBundle: async () => impostor }))).toEqual(
      { ok: false, reason: 'hash-mismatch' },
    );
    unchanged();
  });

  it('a wrong size (short or long): size-mismatch, nothing replaced', async () => {
    for (const bytes of [NEW.subarray(0, NEW.length - 1), Buffer.concat([NEW, Buffer.from('x')])]) {
      expect(await applyUpdate(OFFER, new AbortController().signal, deps({ fetchBundle: async () => bytes }))).toEqual({
        ok: false,
        reason: 'size-mismatch',
      });
      unchanged();
    }
  });

  it('asks the fetch for no more than the offered size (plus one byte to tell a longer answer)', async () => {
    let asked = -1;
    await applyUpdate(
      OFFER,
      new AbortController().signal,
      deps({
        fetchBundle: async (_url, maxBytes) => {
          asked = maxBytes;
          return NEW;
        },
      }),
    );
    expect(asked).toBe(NEW.length + 1);
  });

  it('a fetch that fails: download-failed, nothing replaced', async () => {
    const outcome = await applyUpdate(
      OFFER,
      new AbortController().signal,
      deps({
        fetchBundle: async () => {
          throw new Error('HTTP 404');
        },
      }),
    );
    expect(outcome).toEqual({ ok: false, reason: 'download-failed' });
    unchanged();
  });

  it('an agent that does not run from its installed bundle (a dev run): not-installed, nothing fetched', async () => {
    const elsewhere = path.join(home, 'dist-agent.mjs');
    fs.writeFileSync(elsewhere, OLD);
    expect(await applyUpdate(OFFER, new AbortController().signal, deps({ running: elsewhere }))).toEqual({
      ok: false,
      reason: 'not-installed',
    });
    expect(fetched).toEqual([]);
    unchanged();
  });

  it('a bundle that does not run here, or names another version: check-failed, nothing replaced', async () => {
    for (const checkBundle of [
      async () => {
        throw new Error('SyntaxError');
      },
      async () => 'soma-agent 0.5.2\n',
    ]) {
      expect(await applyUpdate(OFFER, new AbortController().signal, deps({ checkBundle }))).toEqual({
        ok: false,
        reason: 'check-failed',
      });
      unchanged();
    }
  });

  it('the check runs the staged file — the very bytes checked, fsynced — before it takes the bundle’s place', async () => {
    let seen: Buffer | undefined;
    await applyUpdate(
      OFFER,
      new AbortController().signal,
      deps({
        checkBundle: async (file) => {
          expect(file).toBe(paths.next);
          seen = fs.readFileSync(file);
          expect(fs.readFileSync(paths.bundle).equals(OLD)).toBe(true);
          return 'soma-agent 0.5.1\n';
        },
      }),
    );
    expect(seen?.equals(NEW)).toBe(true);
  });

  it('a turn comes meanwhile (the signal): cancelled at any step before the swap, nothing replaced', async () => {
    const during = new AbortController();
    expect(
      await applyUpdate(
        OFFER,
        during.signal,
        deps({
          fetchBundle: async () => {
            during.abort();
            return NEW;
          },
        }),
      ),
    ).toEqual({ ok: false, reason: 'cancelled' });
    unchanged();
    const atCheck = new AbortController();
    expect(
      await applyUpdate(
        OFFER,
        atCheck.signal,
        deps({
          checkBundle: async () => {
            atCheck.abort();
            return 'soma-agent 0.5.1\n';
          },
        }),
      ),
    ).toEqual({ ok: false, reason: 'cancelled' });
    unchanged();
  });

  it('a staged file it cannot write: write-failed, the bundle intact', async () => {
    fs.mkdirSync(paths.next);
    fs.writeFileSync(path.join(paths.next, 'keep'), 'x');
    expect(await applyUpdate(OFFER, new AbortController().signal, deps())).toEqual({
      ok: false,
      reason: 'write-failed',
    });
    expect(fs.readFileSync(paths.bundle).equals(OLD)).toBe(true);
    expect(fs.existsSync(paths.trial)).toBe(false);
  });

  it('a link planted at the staged name is replaced, never followed', async () => {
    const target = path.join(home, 'outside.txt');
    fs.writeFileSync(target, 'untouched');
    fs.symlinkSync(target, paths.next);
    expect(await applyUpdate(OFFER, new AbortController().signal, deps())).toEqual({ ok: true });
    expect(fs.readFileSync(target, 'utf8')).toBe('untouched');
    expect(fs.readFileSync(paths.bundle).equals(NEW)).toBe(true);
  });
});

describe('RN-10a — the boot guard (the first starts of a new bundle)', () => {
  async function applied(): Promise<void> {
    expect(await applyUpdate(OFFER, new AbortController().signal, deps())).toEqual({ ok: true });
  }

  it('no trial: a normal start', () => {
    expect(bootGuard(paths, sha(OLD), { now: () => clock })).toEqual({ kind: 'normal' });
  });

  it('each start of the new bundle counts; past the limit the previous bundle is put back and the failure kept to report', async () => {
    await applied();
    for (let boot = 1; boot <= TRIAL_MAX_BOOTS; boot++) {
      expect(bootGuard(paths, sha(NEW), { now: () => clock })).toMatchObject({ kind: 'trial', version: '0.5.1' });
      expect(JSON.parse(fs.readFileSync(paths.trial, 'utf8')).boots).toBe(boot);
    }
    expect(bootGuard(paths, sha(NEW), { now: () => clock })).toEqual({ kind: 'rolled-back' });
    expect(fs.readFileSync(paths.bundle).equals(OLD)).toBe(true);
    expect(fs.existsSync(paths.trial)).toBe(false);
    expect(readUpdateReport(paths)).toEqual({ version: '0.5.1', sha256: OFFER.sha256, reason: 'boot-failed' });
  });

  it('a trial past its time is rolled back at the next start too', async () => {
    await applied();
    expect(bootGuard(paths, sha(NEW), { now: () => clock })).toMatchObject({ kind: 'trial' });
    clock += 60 * 60_000;
    expect(bootGuard(paths, sha(NEW), { now: () => clock })).toEqual({ kind: 'rolled-back' });
    expect(fs.readFileSync(paths.bundle).equals(OLD)).toBe(true);
  });

  it('the trial’s deadline is when its first start must have reached the main host', async () => {
    await applied();
    const decision = bootGuard(paths, sha(NEW), { now: () => clock, deadlineMs: 120_000 });
    expect(decision).toEqual({ kind: 'trial', version: '0.5.1', deadlineAt: clock + 120_000 });
  });

  it('accepted by the main host: the trial ends, the new bundle stays', async () => {
    await applied();
    bootGuard(paths, sha(NEW), { now: () => clock });
    trialPassed(paths, sha(NEW));
    expect(fs.existsSync(paths.trial)).toBe(false);
    for (let i = 0; i < TRIAL_MAX_BOOTS + 2; i++)
      expect(bootGuard(paths, sha(NEW), { now: () => clock })).toEqual({ kind: 'normal' });
    expect(fs.readFileSync(paths.bundle).equals(NEW)).toBe(true);
  });

  it('rolled back in the run (its deadline passed with no acceptance)', async () => {
    await applied();
    bootGuard(paths, sha(NEW), { now: () => clock });
    expect(rollbackTrial(paths, sha(NEW))).toBe(true);
    expect(fs.readFileSync(paths.bundle).equals(OLD)).toBe(true);
    expect(readUpdateReport(paths)?.reason).toBe('boot-failed');
    // Not twice.
    expect(rollbackTrial(paths, sha(NEW))).toBe(false);
  });

  it('a marker that names another bundle than the one running (the swap never happened) is dropped', async () => {
    await applied();
    fs.writeFileSync(paths.bundle, OLD);
    expect(bootGuard(paths, sha(OLD), { now: () => clock })).toEqual({ kind: 'normal' });
    expect(fs.existsSync(paths.trial)).toBe(false);
  });

  it('no previous bundle to put back (or not the one named): the new one keeps running', async () => {
    await applied();
    fs.writeFileSync(paths.prev, 'something else');
    for (let i = 0; i < TRIAL_MAX_BOOTS; i++) bootGuard(paths, sha(NEW), { now: () => clock });
    expect(bootGuard(paths, sha(NEW), { now: () => clock })).toEqual({ kind: 'normal' });
    expect(fs.readFileSync(paths.bundle).equals(NEW)).toBe(true);
    expect(fs.existsSync(paths.trial)).toBe(false);
  });

  it('a damaged marker is dropped, never trusted', () => {
    fs.writeFileSync(paths.trial, '{not json');
    expect(bootGuard(paths, sha(OLD), { now: () => clock })).toEqual({ kind: 'normal' });
    expect(fs.existsSync(paths.trial)).toBe(false);
  });

  it('the report is taken once', async () => {
    await applied();
    for (let i = 0; i <= TRIAL_MAX_BOOTS; i++) bootGuard(paths, sha(NEW), { now: () => clock });
    expect(takeUpdateReport(paths)).toEqual({ version: '0.5.1', sha256: OFFER.sha256, reason: 'boot-failed' });
    expect(takeUpdateReport(paths)).toBeUndefined();
  });
});

describe('RN-10a — fetching a bundle', () => {
  it('reads at most the bytes asked for (a longer answer is cut — the size check then refuses it), no redirects', async () => {
    let init: RequestInit | undefined;
    const body = Buffer.alloc(10_000, 7);
    const got = await fetchBundle(
      'https://main.example/agent/bundle/x.mjs',
      4_097,
      new AbortController().signal,
      (async (_url: string, options: RequestInit) => {
        init = options;
        return new Response(body);
      }) as unknown as typeof fetch,
    );
    expect(got.length).toBe(4_097);
    expect(init?.redirect).toBe('error');
  });

  it('an answer that is not 200 fails', async () => {
    await expect(
      fetchBundle(
        'https://main.example/agent/bundle/x.mjs',
        10,
        new AbortController().signal,
        (async () => new Response('Not found', { status: 404 })) as unknown as typeof fetch,
      ),
    ).rejects.toThrow('HTTP 404');
  });
});

// Review round 1 of #1678 (F3) — everything an update writes goes into the agent home's own `bin/`: a real folder (not a
// link), the agent user's, no one else may write it, inside the home. Checked before anything is fetched or written and
// again right before the swap; otherwise the update is refused (`unsafe-folder`) and nothing lands anywhere.
describe('RN-10a (F3) — the bin folder is the agent home’s own', () => {
  function outside(): string {
    const dir = path.join(home, '..', `${path.basename(home)}-elsewhere`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  it('a bin that is a link out of the home: unsafe-folder, nothing fetched, nothing written there', async () => {
    const target = outside();
    try {
      fs.renameSync(paths.bin, path.join(target, 'real-bin'));
      fs.symlinkSync(path.join(target, 'real-bin'), paths.bin);
      const before = fs.readdirSync(path.join(target, 'real-bin')).sort();
      expect(await applyUpdate(OFFER, new AbortController().signal, deps())).toEqual({
        ok: false,
        reason: 'unsafe-folder',
      });
      expect(fetched).toEqual([]);
      expect(fs.readdirSync(path.join(target, 'real-bin')).sort()).toEqual(before);
    } finally {
      fs.rmSync(target, { recursive: true, force: true });
    }
  });

  it('a bin others may write: unsafe-folder', async () => {
    fs.chmodSync(paths.bin, 0o777);
    expect(await applyUpdate(OFFER, new AbortController().signal, deps())).toEqual({
      ok: false,
      reason: 'unsafe-folder',
    });
    fs.chmodSync(paths.bin, 0o700);
  });

  it('a bin swapped for a link while the bundle was checked: refused right before the swap, nothing lands outside', async () => {
    const target = outside();
    try {
      const outcome = await applyUpdate(
        OFFER,
        new AbortController().signal,
        deps({
          checkBundle: async () => {
            // The staged file was written in the real bin; now bin becomes a link to a folder outside the home.
            fs.renameSync(paths.bin, path.join(target, 'moved-bin'));
            fs.mkdirSync(path.join(target, 'planted'), { mode: 0o700 });
            fs.writeFileSync(path.join(target, 'planted', 'soma-agent.mjs'), OLD);
            fs.writeFileSync(path.join(target, 'planted', 'soma-agent.next.mjs'), NEW);
            fs.symlinkSync(path.join(target, 'planted'), paths.bin);
            return 'soma-agent 0.5.1\n';
          },
        }),
      );
      expect(outcome).toEqual({ ok: false, reason: 'unsafe-folder' });
      expect(fs.readdirSync(path.join(target, 'planted')).sort()).toEqual(['soma-agent.mjs', 'soma-agent.next.mjs']);
      expect(fs.readFileSync(path.join(target, 'planted', 'soma-agent.mjs')).equals(OLD)).toBe(true);
    } finally {
      fs.rmSync(target, { recursive: true, force: true });
    }
  });

  it('a bundle that is itself a link: not-installed', async () => {
    const real = path.join(home, 'real-bundle.mjs');
    fs.renameSync(paths.bundle, real);
    fs.symlinkSync(real, paths.bundle);
    expect(await applyUpdate(OFFER, new AbortController().signal, deps({ running: real }))).toEqual({
      ok: false,
      reason: 'not-installed',
    });
    expect(fetched).toEqual([]);
  });

  it('the boot guard neither counts nor rolls back through a bin that is not the home’s own', async () => {
    expect(await applyUpdate(OFFER, new AbortController().signal, deps())).toEqual({ ok: true });
    const target = outside();
    try {
      fs.renameSync(paths.bin, path.join(target, 'real-bin'));
      fs.symlinkSync(path.join(target, 'real-bin'), paths.bin);
      const marker = fs.readFileSync(path.join(target, 'real-bin', 'update-trial.json'), 'utf8');
      for (let i = 0; i <= TRIAL_MAX_BOOTS + 1; i++) {
        expect(bootGuard(paths, sha(NEW), { now: () => clock })).toEqual({ kind: 'normal' });
      }
      expect(rollbackTrial(paths, sha(NEW))).toBe(false);
      expect(fs.readFileSync(path.join(target, 'real-bin', 'update-trial.json'), 'utf8')).toBe(marker);
      expect(fs.readFileSync(path.join(target, 'real-bin', 'soma-agent.mjs')).equals(NEW)).toBe(true);
    } finally {
      fs.rmSync(target, { recursive: true, force: true });
    }
  });
});
