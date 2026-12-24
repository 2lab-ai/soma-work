/**
 * A2tService — Whisper runs only while it is used. Against a stand-in for python3 (fake-python.ts) and a fake clock.
 *
 *   D1  a new service can transcribe, and runs no process until it is asked to
 *   D2  after idleUnloadMs without a request the process is gone; the next request starts it again
 *   D3  warmUp() loads it ahead of the first window; the window's time limit does not count the load
 *   D4  a start that fails: the reason, isReady() false, no second try on every window, then tried again
 *   D5  a crash or a shutdown at any point leaves no process behind
 *   D6  check(): cheap, loads nothing, says why it could not start here
 *   D8  the model's files are fetched by the check, never by a load: until they are here nothing is accepted that would
 *       have to wait for them, and a fetch that fails is made again
 *   D7  voice notes and live dictation have a process each
 */

import { chmodSync, rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  A2tService,
  type A2tServiceDeps,
  getA2tService,
  getDictationA2tService,
  initA2tService,
  initDictationA2tService,
  shutdownA2tService,
  shutdownDictationA2tService,
} from '../a2t-service';
import type { A2tConfig } from '../types';
import { fakePython, isRunning } from './fake-python';

// Each test starts real (small) processes; a loaded machine takes its time over them.
vi.setConfig({ testTimeout: 30_000 });

const PCM = new Int16Array([1, 2]);
const services: A2tService[] = [];
afterEach(() => {
  for (const s of services.splice(0)) s.shutdown();
  shutdownA2tService();
  shutdownDictationA2tService();
});

function fakeClock() {
  let time = 0;
  const timers = new Set<{ at: number; fn: () => void }>();
  return {
    now: () => time,
    after: (ms: number, fn: () => void) => {
      const t = { at: time + ms, fn };
      timers.add(t);
      return () => void timers.delete(t);
    },
    advance(ms: number) {
      time += ms;
      for (const t of [...timers]) if (t.at <= time && timers.delete(t)) t.fn();
    },
  };
}

function setup(config: A2tConfig, deps: A2tServiceDeps = {}) {
  const clock = fakeClock();
  const service = new A2tService({ minMemoryMb: 1, ...config }, { clock, ...deps });
  services.push(service);
  return { service, clock };
}
const gone = (pid: number) => vi.waitFor(() => expect(isRunning(pid)).toBe(false), 20_000);

describe('D1 — nothing runs before it is needed', () => {
  it('ready to transcribe with no process; the first request starts one', async () => {
    const python = fakePython();
    const { service } = setup({ pythonPath: python.path });
    expect(service.isReady()).toBe(true);
    expect(service.getStatus()).toEqual({ state: 'unloaded', model: 'large-v3-turbo' });
    expect(service.getStatusMessage()).toBe('A2T ready (model: large-v3-turbo, loads on the next request)');
    expect(python.workers()).toEqual([]);

    const answers = Promise.all([service.transcribePcm(PCM), service.transcribe('/tmp/a.wav')]);
    await vi.waitFor(() => expect(service.getStatus().state).toBe('initializing'));
    expect(service.isReady()).toBe(true);
    expect((await answers)[1].text).toBe('ok');
    expect(python.workers()).toHaveLength(1);
    expect(service.getStatus()).toEqual({ state: 'ready', model: 'large-v3-turbo', device: 'mps' });
    expect(service.getStatusMessage()).toBe('A2T ready (model: large-v3-turbo, device: mps)');
  });
});

describe('D2 — idle', () => {
  it('unloads after five minutes by default, and loads again for the next request', async () => {
    const python = fakePython();
    const { service, clock } = setup({ pythonPath: python.path });
    await service.transcribePcm(PCM);
    const [pid] = python.workers();
    clock.advance(5 * 60_000 - 1);
    expect(isRunning(pid)).toBe(true);
    expect(service.getStatus().state).toBe('ready');
    clock.advance(1);
    await gone(pid);
    expect(service.getStatus().state).toBe('unloaded');
    expect(service.isReady()).toBe(true);
    expect(await service.transcribePcm(PCM)).toBe('ok');
    expect(python.workers()).toHaveLength(2);
  });

  it('idleUnloadMs sets the wait; 0 keeps it loaded', async () => {
    const short = setup({ pythonPath: fakePython().path, idleUnloadMs: 1000 });
    await short.service.transcribePcm(PCM);
    short.clock.advance(1000);
    expect(short.service.getStatus().state).toBe('unloaded');

    const kept = setup({ pythonPath: fakePython().path, idleUnloadMs: 0 });
    await kept.service.transcribePcm(PCM);
    kept.clock.advance(24 * 3600_000);
    expect(kept.service.getStatus().state).toBe('ready');
  });
});

describe('D3 — warm-up', () => {
  it('a window sent while the model loads waits for it, past the window’s own time limit', async () => {
    const python = fakePython({
      onStart: `when('loaded', () => send({ type: 'ready', model: 'm', device: 'd' }));`,
    });
    const { service, clock } = setup({ pythonPath: python.path });
    const warm = service.warmUp();
    const text = service.transcribePcm(PCM);
    await vi.waitFor(() => expect(python.workers()).toHaveLength(1), 20_000);
    clock.advance(60_000);
    python.go('loaded');
    await warm;
    expect(await text).toBe('ok');
    expect(python.workers()).toHaveLength(1);
  });

  it('a window the loaded worker never answers fails after 20 s, and the next one gets a new worker', async () => {
    const python = fakePython({
      onRequest: `if (Buffer.from(r.pcm, 'base64').readInt16LE(0) !== 7) send({ type: 'result', text: 'ok' });`,
    });
    const { service, clock } = setup({ pythonPath: python.path });
    await service.warmUp();
    const stuck = expect(service.transcribePcm(new Int16Array([7]))).rejects.toThrow('timed out');
    await new Promise((r) => setImmediate(r));
    clock.advance(20_000);
    await stuck;
    expect(service.isReady()).toBe(true);
    expect(await service.transcribePcm(PCM)).toBe('ok');
    expect(python.workers()).toHaveLength(2);
    await gone(python.workers()[0]);
  });
});

describe('D4 — a start that fails', () => {
  it('low memory: today’s message, not tried on every window, tried again after a short wait', async () => {
    const python = fakePython();
    let mb = 1200;
    const availableMb = vi.fn(() => mb);
    const { service, clock } = setup({ pythonPath: python.path, minMemoryMb: 4000 }, { availableMb });
    const why = 'Insufficient free memory for A2T: 1200MB available, 4000MB required';
    await expect(service.transcribePcm(PCM)).rejects.toThrow(why);
    expect(service.isReady()).toBe(false);
    expect(service.getStatus()).toEqual({ state: 'error', error: why });
    expect(service.getStatusMessage()).toBe(`A2T service error: ${why}`);
    await expect(service.transcribePcm(PCM)).rejects.toThrow(why);
    await expect(service.warmUp()).rejects.toThrow(why);
    expect(availableMb).toHaveBeenCalledTimes(1);

    mb = 8000;
    clock.advance(30_000);
    expect(service.isReady()).toBe(true);
    expect(await service.transcribePcm(PCM)).toBe('ok');
    expect(service.getStatus().state).toBe('ready');
  });

  it('no Python: says how to enable it', async () => {
    const { service } = setup({ pythonPath: '/nonexistent/python3_does_not_exist' });
    await expect(service.transcribe('/tmp/a.wav')).rejects.toThrow(
      "Python not found at '/nonexistent/python3_does_not_exist'. Install Python 3 and faster-whisper to enable A2T.",
    );
    expect(service.isReady()).toBe(false);
  });

  it('the worker’s own reason comes through', async () => {
    const python = fakePython({
      onStart: `send({ type: 'error', error: "faster-whisper not installed: No module named 'faster_whisper'" }); process.exitCode = 1; process.stdin.destroy();`,
    });
    const { service } = setup({ pythonPath: python.path });
    await expect(service.warmUp()).rejects.toThrow('faster-whisper not installed');
  });
});

describe('D5 — crash and shutdown', () => {
  it('a crash during a request fails it; the service stays usable and the next request starts a new worker', async () => {
    const python = fakePython({
      onRequest: `if (r.type === 'transcribe') process.exit(3); else send({ type: 'result', text: 'ok' });`,
    });
    const { service } = setup({ pythonPath: python.path });
    await expect(service.transcribe('/tmp/a.wav')).rejects.toThrow('Worker exited (code 3)');
    expect(service.isReady()).toBe(true);
    expect(await service.transcribePcm(PCM)).toBe('ok');
    expect(python.workers()).toHaveLength(2);
  });

  it('shutdown during a load: the waiting request is told, the process is gone, nothing starts again', async () => {
    const python = fakePython({ onStart: '' });
    const { service } = setup({ pythonPath: python.path });
    const waiting = expect(service.transcribePcm(PCM)).rejects.toThrow();
    await vi.waitFor(() => expect(python.workers()).toHaveLength(1), 20_000);
    service.shutdown();
    await waiting;
    await gone(python.workers()[0]);
    expect(service.isReady()).toBe(false);
    await expect(service.transcribePcm(PCM)).rejects.toThrow('A2T service shut down.');
    expect(python.workers()).toHaveLength(1);
  });
});

describe('D6 — check()', () => {
  it('starts no worker, and once it has passed does not run again', async () => {
    const python = fakePython();
    const { service } = setup({ pythonPath: python.path });
    expect(await Promise.all([service.check(), service.check()])).toEqual([true, true]);
    expect(await service.check()).toBe(true);
    expect(python.checks()).toHaveLength(1);
    expect(python.workers()).toEqual([]);
    expect(service.getStatus().state).toBe('unloaded');
  });

  it('no backend, no Python or too little memory: not ready, and why', async () => {
    const python = fakePython({ onCheck: `send({ type: 'error', error: 'faster-whisper not installed' });` });
    const bare = setup({ pythonPath: python.path });
    expect(await bare.service.check()).toBe(false);
    expect(bare.service.isReady()).toBe(false);
    expect(bare.service.getStatus()).toEqual({ state: 'error', error: 'faster-whisper not installed' });

    const none = setup({ pythonPath: '/nonexistent/python3_does_not_exist' });
    expect(await none.service.check()).toBe(false);
    expect(none.service.getStatusMessage()).toContain('Python not found');

    const low = setup({ pythonPath: fakePython().path, minMemoryMb: 4000 }, { availableMb: () => 1 });
    expect(await low.service.check()).toBe(false);
    expect(low.service.getStatusMessage()).toContain('Insufficient free memory');
  });

  it('after a failure it is made again, at most once per wait: a server without Whisper keeps saying so', async () => {
    const python = fakePython({ onCheck: `send({ type: 'error', error: 'faster-whisper not installed' });` });
    const { service, clock } = setup({ pythonPath: python.path });
    expect(await service.check()).toBe(false);
    expect(await service.check()).toBe(false);
    expect(python.checks()).toHaveLength(1);
    clock.advance(30_000);
    expect(await Promise.all([service.check(), service.check()])).toEqual([false, false]);
    expect(python.checks()).toHaveLength(2);
  });

  it('a check that ends without an answer is a failure like any other: known, and made again', async () => {
    const python = fakePython({
      onCheck: `if (require('fs').existsSync(__filename + '.fixed')) found(); else process.stdout.write('?');`,
    });
    const { service, clock } = setup({ pythonPath: python.path });
    expect(await service.check()).toBe(false);
    expect(service.getStatusMessage()).toContain('The Whisper check failed (code 0)');
    python.go('fixed');
    clock.advance(30_000);
    expect(await service.transcribePcm(PCM)).toBe('ok');
  });

  it('a check that cannot be run, or fails: its reason', async () => {
    const locked = fakePython();
    chmodSync(locked.path, 0o644);
    const denied = setup({ pythonPath: locked.path });
    expect(await denied.service.check()).toBe(false);
    expect(denied.service.getStatusMessage()).toContain('EACCES');

    const crashing = fakePython({
      onCheck: `process.stderr.write('Traceback (most recent call last):\\n  File "x"\\nSyntaxError: invalid syntax\\n', () => process.exit(1));`,
    });
    const crashed = setup({ pythonPath: crashing.path });
    expect(await crashed.service.check()).toBe(false);
    expect(crashed.service.getStatusMessage()).toContain(
      'The Whisper check failed (code 1): SyntaxError: invalid syntax',
    );
  });

  it('a check that a busy machine never gets to answer says nothing about the service', async () => {
    const python = fakePython({
      onCheck: `if (require('fs').existsSync(__filename + '.calm')) found(); else setInterval(() => {}, 1000);`,
    });
    const { service, clock } = setup({ pythonPath: python.path });
    const checked = service.check();
    const waiting = expect(service.transcribePcm(PCM)).rejects.toThrow('The Whisper check timed out');
    await vi.waitFor(() => expect(python.checks()).toHaveLength(1), 20_000);
    clock.advance(10 * 60_000);
    expect(await checked).toBe(true);
    await waiting;
    expect(service.isReady()).toBe(true);
    python.go('calm');
    expect(await service.transcribePcm(PCM)).toBe('ok');
  });

  it('a pythonPath that is not a path is a reason, not a rejection', async () => {
    const { service } = setup({ pythonPath: 7 as unknown as string });
    expect(await service.check()).toBe(false);
    expect(service.getStatusMessage()).toContain('Worker spawn error');
  });

  it('disabled or shut down: false, nothing run', async () => {
    const python = fakePython();
    const off = setup({ pythonPath: python.path, enabled: false });
    expect(await off.service.check()).toBe(false);
    const closed = setup({ pythonPath: python.path });
    closed.service.shutdown();
    expect(await closed.service.check()).toBe(false);
    expect(python.checks()).toEqual([]);
  });
});

describe('D8 — the model’s files', () => {
  /** A check that has to fetch them, until go('fetched') or go('failed'). */
  const fetching = `send({ type: 'downloading' });
    when('fetched', () => { found(); process.exit(); });
    when('failed', () => { send({ type: 'error', error: 'Could not download the Whisper model: no network' }); process.exit(); });`;

  it('on disk: the worker loads the folder the check found, with its backend', async () => {
    const python = fakePython({
      onStart: `send({ type: 'ready', model: process.env.A2T_MODEL_PATH, device: process.env.A2T_BACKEND });`,
    });
    const { service } = setup({ pythonPath: python.path });
    await service.warmUp();
    expect(service.getStatus()).toEqual({ state: 'ready', model: python.model, device: 'mlx' });
    expect(python.checks()).toHaveLength(1);
  });

  it('a load that failed: the files are checked again before the next one, not taken for complete', async () => {
    // A worker that finds a file of the model gone, until a check has put it back.
    const python = fakePython({
      onCheck: `const file = __filename + '.model/weights'; const first = !require('fs').existsSync(__filename + '.model');
        found(); if (!first) require('fs').writeFileSync(file, '');`,
      onStart: `if (require('fs').existsSync(process.env.A2T_MODEL_PATH + '/weights')) send({ type: 'ready' });
        else { send({ type: 'error', error: 'no weights' }); process.exit(1); }`,
    });
    const { service, clock } = setup({ pythonPath: python.path });
    await expect(service.transcribePcm(PCM)).rejects.toThrow('no weights');
    expect(python.checks()).toHaveLength(1);
    clock.advance(30_000);
    expect(await service.transcribePcm(PCM)).toBe('ok');
    expect(python.checks()).toHaveLength(2);
  });

  it('missing: check() does not wait for the download; until it is done requests are refused, with why', async () => {
    const python = fakePython({ onCheck: fetching });
    const { service, clock } = setup({ pythonPath: python.path });
    expect(await service.check()).toBe(false);
    expect(service.isReady()).toBe(false);
    expect(service.getStatus()).toEqual({ state: 'downloading', model: 'large-v3-turbo' });
    expect(service.getStatusMessage()).toContain('downloading');
    expect(await service.check()).toBe(false);
    await expect(service.warmUp()).rejects.toThrow('downloading');
    await expect(service.transcribePcm(PCM)).rejects.toThrow('downloading');
    expect(python.workers()).toEqual([]);

    clock.advance(9 * 60_000);
    python.go('fetched');
    await vi.waitFor(() => expect(service.isReady()).toBe(true), 20_000);
    expect(await service.transcribePcm(PCM)).toBe('ok');
    expect(python.checks()).toHaveLength(1);
  });

  it('a request that comes before the check has an answer is not kept waiting for a download', async () => {
    const python = fakePython({ onCheck: `when('asked', () => { ${fetching} });` });
    const { service } = setup({ pythonPath: python.path });
    void service.check();
    const early = [service.warmUp(), service.transcribePcm(PCM)].map((p) => expect(p).rejects.toThrow('downloading'));
    expect(service.isReady()).toBe(true);
    python.go('asked');
    await Promise.all(early);
    expect(python.checks()).toHaveLength(1);
    expect(python.workers()).toEqual([]);
  });

  it('a download that fails: why, and it is made again on a later check', async () => {
    const python = fakePython({ onCheck: fetching });
    const { service, clock } = setup({ pythonPath: python.path });
    await service.check();
    python.go('failed');
    await vi.waitFor(() => expect(service.getStatus().state).toBe('error'), 20_000);
    expect(service.getStatusMessage()).toContain('no network');
    expect(await service.check()).toBe(false);
    expect(python.checks()).toHaveLength(1);

    rmSync(`${python.path}.failed`);
    clock.advance(30_000);
    expect(await service.check()).toBe(false);
    expect(service.getStatus().state).toBe('downloading');
    python.go('fetched');
    await vi.waitFor(() => expect(service.isReady()).toBe(true), 20_000);
    expect(python.checks()).toHaveLength(2);
  });

  it('a download that takes more than ten minutes is stopped, and is not the end of it', async () => {
    const python = fakePython({ onCheck: fetching });
    const { service, clock } = setup({ pythonPath: python.path });
    await service.check();
    clock.advance(10 * 60_000);
    await gone(python.checks()[0]);
    await vi.waitFor(() => expect(service.getStatus().state).toBe('error'), 20_000);
    expect(service.getStatusMessage()).toContain('timed out');
    clock.advance(30_000);
    expect(service.isReady()).toBe(true);
  });

  it('shutdown during a download stops it', async () => {
    const python = fakePython({ onCheck: fetching });
    const { service } = setup({ pythonPath: python.path });
    await service.check();
    service.shutdown();
    await gone(python.checks()[0]);
    expect(service.getStatus().state).toBe('shutdown');
  });

  it('files deleted later: the next start looks for them again before it loads', async () => {
    const python = fakePython();
    const { service, clock } = setup({ pythonPath: python.path });
    await service.transcribePcm(PCM);
    clock.advance(5 * 60_000);
    rmSync(python.model, { recursive: true });
    expect(await service.transcribePcm(PCM)).toBe('ok');
    expect(python.checks()).toHaveLength(2);
    expect(python.workers()).toHaveLength(2);
  });
});

describe('D7 — voice notes and live dictation', () => {
  it('each has its own process, so a long voice note does not hold up a stream; making them starts none', async () => {
    const python = fakePython({
      onRequest: `if (r.type === 'transcribe_pcm') send({ type: 'result', text: 'live' });`, // a voice note never ends
    });
    const config = { pythonPath: python.path, minMemoryMb: 1, dictation: { minMemoryMb: 1 } };
    const voice = initA2tService(config);
    const live = initDictationA2tService(config);
    expect(getA2tService()).toBe(voice);
    expect(getDictationA2tService()).toBe(live);
    expect(python.workers()).toEqual([]);

    const note = expect(voice.transcribe('/tmp/long.wav')).rejects.toThrow();
    expect(await live?.transcribePcm(PCM)).toBe('live');
    shutdownA2tService();
    await note;
    expect(getA2tService()).toBeNull();
    expect(getDictationA2tService()).toBe(live);
  });

  it('dictation turned off: none', () => {
    expect(initDictationA2tService({ dictation: { enabled: false } })).toBeNull();
    expect(getDictationA2tService()).toBeNull();
  });

  it('dictation has its own, lower memory floor', async () => {
    const live = initDictationA2tService({ minMemoryMb: 999_999_999, pythonPath: fakePython().path });
    expect(((live as unknown as { config: { minMemoryMb: number } }) ?? {}).config.minMemoryMb).toBe(4000);
  });
});
