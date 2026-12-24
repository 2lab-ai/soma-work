/**
 * services/a2t/worker.py with stand-ins for mlx, mlx-whisper and numpy — no model, no GPU.
 *
 *   M1  mlx: the buffer cache is capped, and emptied after the load and after every request, once it is answered
 *   M2  an mlx that has these functions under mx.metal, or not at all, works too
 *   C1  --check: a backend is installed and the model's files are on disk — nothing loaded, nothing fetched
 *   C2  --check fetches files that are missing or incomplete, and says so before it starts
 *   C3  the worker loads the folder it is given
 *   E1  the host is gone (stdin ends): the worker exits
 *   H1  the host's side (A2tService) and this worker agree on the protocol
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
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
    note(f"transcribe {kw['path_or_hf_repo']}")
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

/**
 * The hub's snapshot_download and faster-whisper's download_model: `cached` is the folder on disk (none: they raise, as
 * the real ones do), and a download leaves the whole model in `fetched`.
 */
const downloader = (signature: string, key: string) => `
import os
from notes_py import note
def ${signature}:
    note(f"{'disk' if local_files_only else 'fetch'} {${key}}")
    root = os.path.dirname(os.path.abspath(__file__)) + "/.."
    if local_files_only:
        if not os.path.isdir(root + "/cached"): raise FileNotFoundError("not in the cache")
        return root + "/cached"
    if os.path.exists(root + "/offline"): raise RuntimeError("no network\\nRequest ID: 1")
    return root + "/fetched"
`;
const hub = {
  'huggingface_hub/__init__.py': downloader('snapshot_download(repo_id, local_files_only=False)', 'repo_id'),
};
const NOT_IMPORTED = 'raise RuntimeError("imported")';
const mlxInstalled = { ...hub, 'mlx_whisper/__init__.py': NOT_IMPORTED };
const fasterInstalled = {
  'faster_whisper/__init__.py': downloader('download_model(name, local_files_only=False)', 'name'),
};
const mlxModel = (folder: string) => ({ [`${folder}/config.json`]: '{}', [`${folder}/weights.safetensors`]: 'w' });
const fasterModel = (folder: string) => ({ [`${folder}/config.json`]: '{}', [`${folder}/model.bin`]: 'w' });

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
    const transcribe = 'transcribe mlx-community/whisper-large-v3-turbo';
    expect(rest).toEqual([transcribe, 'clear', transcribe, 'clear', transcribe, 'clear']);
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
      expect(notes().filter((n) => !n.startsWith('transcribe'))).toHaveLength(calls);
    }
  });
});

describe('C1 — --check with everything there', () => {
  it('mlx: the folder of the mapped repository, from the disk alone, nothing imported', () => {
    const { dir, notes } = modules({ ...mlxInstalled, ...mlxModel('cached') });
    const { lines } = run(dir, ['--check'], { A2T_BACKEND: 'mlx' });
    expect(lines).toEqual([{ type: 'ok', backend: 'mlx', path: expect.stringMatching(/cached$/) }]);
    expect(notes()).toEqual(['disk mlx-community/whisper-large-v3-turbo']);
  });

  it('faster-whisper: through its own helper, by its own model names', () => {
    const { dir, notes } = modules({ ...fasterInstalled, ...fasterModel('cached') });
    const { lines } = run(dir, ['--check'], { A2T_MODEL: 'small' });
    expect(lines).toEqual([{ type: 'ok', backend: 'faster-whisper', path: expect.stringMatching(/cached$/) }]);
    expect(notes()).toEqual(['disk small']);
  });

  it('a model given as a folder is that folder', () => {
    const { dir, notes } = modules({ ...mlxInstalled, ...mlxModel('mine') });
    const { lines } = run(dir, ['--check'], { A2T_BACKEND: 'mlx', A2T_MODEL: join(dir, 'mine') });
    expect(lines).toEqual([{ type: 'ok', backend: 'mlx', path: join(dir, 'mine') }]);
    expect(notes()).toEqual([]);
  });

  it('no backend installed: the reason a load would give', () => {
    const { dir } = modules({});
    const why = "faster-whisper not installed: No module named 'faster_whisper'";
    expect(run(dir, ['--check'], {}).lines).toEqual([{ type: 'error', error: why }]);
    expect(run(dir, [], { A2T_BACKEND: 'faster-whisper' }).lines).toEqual([{ type: 'error', error: why }]);
    expect(run(dir, ['--check'], { A2T_BACKEND: 'mlx' }).lines).toEqual([
      { type: 'error', error: "mlx-whisper not installed: No module named 'mlx_whisper'" },
    ]);
  });
});

describe('C2 — --check with files missing', () => {
  it.each([
    ['mlx', { ...mlxInstalled, ...mlxModel('fetched') }, 'mlx-community/whisper-large-v3-turbo'],
    ['faster-whisper', { ...fasterInstalled, ...fasterModel('fetched') }, 'large-v3-turbo'],
  ])('%s: says it is downloading, then where the files are', (backend, files, name) => {
    const { dir, notes } = modules(files);
    const { lines } = run(dir, ['--check'], { A2T_BACKEND: backend });
    expect(lines).toEqual([{ type: 'downloading' }, { type: 'ok', backend, path: expect.stringMatching(/fetched$/) }]);
    expect(notes()).toEqual([`disk ${name}`, `fetch ${name}`]);
  });

  it('a download that was cut off — no weights, or a link to a file that is not there — is fetched again', () => {
    for (const cut of ['none', 'link']) {
      const { dir } = modules({ ...mlxInstalled, ...mlxModel('fetched'), 'cached/config.json': '{}' });
      if (cut === 'link') symlinkSync(join(dir, 'nowhere'), join(dir, 'cached/weights.safetensors'));
      const { lines } = run(dir, ['--check'], { A2T_BACKEND: 'mlx' });
      expect(lines.map((l) => l.type)).toEqual(['downloading', 'ok']);
      expect(lines[1].path).toMatch(/fetched$/);
    }
  });

  it('a download that fails: why, in one line', () => {
    const { dir } = modules({ ...mlxInstalled, offline: '' });
    expect(run(dir, ['--check'], { A2T_BACKEND: 'mlx' }).lines).toEqual([
      { type: 'downloading' },
      { type: 'error', error: "Could not download the Whisper model 'large-v3-turbo': no network" },
    ]);
  });
});

describe('C3 — the load', () => {
  it('loads the folder it is given and never asks the hub', () => {
    const { dir, notes } = modules({ ...whisper, ...hub, 'mlx/core.py': '' });
    const { lines } = run(dir, [], { A2T_BACKEND: 'mlx', A2T_MODEL_PATH: '/models/turbo' });
    expect(lines).toEqual([{ type: 'ready', model: 'large-v3-turbo', device: 'mps', backend: 'mlx' }]);
    expect(notes()).toEqual(['transcribe /models/turbo']);
  });
});

describe('H1 — A2tService runs it', () => {
  it('checks, loads, transcribes and stops it', async () => {
    const { dir, notes } = modules({
      ...whisper,
      ...hub,
      ...mlxModel('cached'),
      'mlx/core.py': `import os\nfrom notes_py import note\nnote(f"pid {os.getpid()}")\n${MEMORY_CALLS}`,
    });
    const clip = join(dir, 'ok.wav');
    writeFileSync(clip, '');
    vi.stubEnv('PYTHONPATH', dir);
    const service = new A2tService({ backend: 'mlx', minMemoryMb: 1 });
    try {
      expect(await service.check()).toBe(true);
      expect(notes()).toEqual(['disk mlx-community/whisper-large-v3-turbo']);
      expect(await service.transcribe(clip)).toEqual({
        text: 'hello',
        language: 'en',
        languageProbability: 1,
        duration: 0.5,
      });
      expect(service.getStatus()).toEqual({ state: 'ready', model: 'large-v3-turbo', device: 'mps' });
      const pid = Number(
        notes()
          .find((n) => n.startsWith('pid '))
          ?.split(' ')[1],
      );
      expect(notes().slice(-2)[0]).toMatch(/^transcribe .*cached$/);
      expect(isRunning(pid)).toBe(true);
      service.shutdown();
      await vi.waitFor(() => expect(isRunning(pid)).toBe(false), 20_000);
    } finally {
      service.shutdown();
      vi.unstubAllEnvs();
    }
  });
});
