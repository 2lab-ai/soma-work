/**
 * services/a2t/worker.py with stand-ins for mlx, mlx-whisper and numpy — no model, no GPU.
 *
 *   M1  mlx: the buffer cache is capped, and emptied after the load and after every request, once it is answered
 *   M2  an mlx that has these functions under mx.metal, or not at all, works too
 *   C1  --check: whether a backend is installed, without importing it
 *   E1  the host is gone (stdin ends): the worker exits
 *   H1  the host's side (A2tService) and this worker agree on the protocol
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { A2tService } from '../a2t-service';
import { isRunning } from './fake-python';

vi.setConfig({ testTimeout: 60_000 });

const WORKER = resolve(__dirname, '../../../services/a2t/worker.py');
const MEMORY_CALLS = `
def set_cache_limit(n): note(f"limit {n}")
def clear_cache(): note("clear")
`;

function modules(files: Record<string, string>): { dir: string; notes: () => string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'a2t-py-'));
  const notes = join(dir, 'notes');
  writeFileSync(notes, '');
  writeFileSync(
    join(dir, 'notes_py.py'),
    `def note(s):\n    with open(${JSON.stringify(notes)}, "a") as f: f.write(s + "\\n")\n`,
  );
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return { dir, notes: () => readFileSync(notes, 'utf8').split('\n').filter(Boolean) };
}

const whisper = {
  'numpy.py': 'float32 = None\ndef zeros(n, dtype=None): return [0.0] * n\n',
  'mlx_whisper/__init__.py': `
from notes_py import note
def transcribe(audio, **kw):
    note("transcribe")
    if audio == "bad": raise ValueError("bad audio")
    return {"text": " hello ", "language": "en"}
`,
  'mlx_whisper/audio.py': `
SAMPLE_RATE = 16000
def load_audio(path):
    return "bad" if path.endswith("bad.wav") else [0.0] * 8000
`,
  'mlx/__init__.py': '',
};

/** -S: no site-packages, so only the stand-ins are installed. */
function run(dir: string, args: string[], env: Record<string, string>, requests: object[] = []) {
  const r = spawnSync('python3', ['-S', '-u', WORKER, ...args], {
    env: { PATH: process.env.PATH, PYTHONPATH: dir, A2T_MIN_MEMORY_MB: '1', ...env },
    input: requests.map((q) => `${JSON.stringify(q)}\n`).join(''),
    encoding: 'utf8',
  });
  if (r.error) throw r.error;
  return {
    status: r.status,
    lines: r.stdout
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l)),
  };
}

describe('M — mlx gives back the memory it does not need', () => {
  it('M1 — capped before the load, emptied after it and after every request, failed ones too', () => {
    const { dir, notes } = modules({ ...whisper, 'mlx/core.py': `from notes_py import note\n${MEMORY_CALLS}` });
    const ok = join(dir, 'ok.wav');
    const bad = join(dir, 'bad.wav');
    writeFileSync(ok, '');
    writeFileSync(bad, '');
    const { status, lines } = run(dir, [], { A2T_BACKEND: 'mlx' }, [
      { type: 'transcribe', path: ok },
      { type: 'transcribe', path: bad },
    ]);
    expect(lines).toEqual([
      { type: 'ready', model: 'large-v3-turbo', device: 'mps', backend: 'mlx' },
      { type: 'result', text: 'hello', language: 'en', language_probability: 1, duration: 0.5 },
      { type: 'error', error: 'Transcription failed: bad audio' },
    ]);
    const [limit, ...rest] = notes();
    expect(limit).toMatch(/^limit \d+$/);
    expect(Number(limit.split(' ')[1])).toBeLessThanOrEqual(256 * 1024 * 1024);
    expect(rest).toEqual(['transcribe', 'clear', 'transcribe', 'clear', 'transcribe', 'clear']);
    // E1 — its input ended.
    expect(status).toBe(0);
  });

  it('M2 — older mlx: under mx.metal, or neither', () => {
    for (const [core, calls] of [
      [`from notes_py import note\nclass metal:\n${MEMORY_CALLS.replace(/^def/gm, '    def')}`, 3],
      ['', 0],
    ] as const) {
      const { dir, notes } = modules({ ...whisper, 'mlx/core.py': core });
      const ok = join(dir, 'ok.wav');
      writeFileSync(ok, '');
      const { lines } = run(dir, [], { A2T_BACKEND: 'mlx' }, [{ type: 'transcribe', path: ok }]);
      expect(lines.map((l) => l.type)).toEqual(['ready', 'result']);
      expect(notes().filter((n) => n !== 'transcribe')).toHaveLength(calls);
    }
  });
});

describe('C1 — --check', () => {
  const broken = 'raise RuntimeError("imported")';

  it('installed: ok, and it is not imported', () => {
    const fw = modules({ 'faster_whisper/__init__.py': broken });
    expect(run(fw.dir, ['--check'], { A2T_BACKEND: 'faster-whisper' }).lines).toEqual([{ type: 'ok' }]);
    expect(run(fw.dir, ['--check'], {}).lines).toEqual([{ type: 'ok' }]);
    const mlx = modules({ 'mlx_whisper/__init__.py': broken });
    expect(run(mlx.dir, ['--check'], { A2T_BACKEND: 'mlx' }).lines).toEqual([{ type: 'ok' }]);
  });

  it('not installed: the reason a load would give', () => {
    const { dir } = modules({});
    const why = "faster-whisper not installed: No module named 'faster_whisper'";
    expect(run(dir, ['--check'], {}).lines).toEqual([{ type: 'error', error: why }]);
    expect(run(dir, [], { A2T_BACKEND: 'faster-whisper' }).lines).toEqual([{ type: 'error', error: why }]);
    expect(run(dir, ['--check'], { A2T_BACKEND: 'mlx' }).lines).toEqual([
      { type: 'error', error: "mlx-whisper not installed: No module named 'mlx_whisper'" },
    ]);
  });
});

describe('H1 — A2tService runs it', () => {
  it('checks, loads, transcribes and stops it', async () => {
    const { dir, notes } = modules({
      ...whisper,
      'mlx/core.py': `import os\nfrom notes_py import note\nnote(f"pid {os.getpid()}")\n${MEMORY_CALLS}`,
    });
    const clip = join(dir, 'ok.wav');
    writeFileSync(clip, '');
    vi.stubEnv('PYTHONPATH', dir);
    const service = new A2tService({ backend: 'mlx', minMemoryMb: 1 });
    try {
      expect(await service.check()).toBe(true);
      expect(notes()).toEqual([]);
      expect(await service.transcribe(clip)).toEqual({
        text: 'hello',
        language: 'en',
        languageProbability: 1,
        duration: 0.5,
      });
      expect(service.getStatus()).toEqual({ state: 'ready', model: 'large-v3-turbo', device: 'mps' });
      const pid = Number(notes()[0].split(' ')[1]);
      expect(isRunning(pid)).toBe(true);
      service.shutdown();
      await vi.waitFor(() => expect(isRunning(pid)).toBe(false), 20_000);
    } finally {
      service.shutdown();
      vi.unstubAllEnvs();
    }
  });
});
