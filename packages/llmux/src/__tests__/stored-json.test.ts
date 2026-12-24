import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadStored, saveStored } from '../stored-json';
import { log } from './harness';

const disk = vi.hoisted(() => ({ full: false }));
vi.mock('@soma/common/atomic-write', async (original) => {
  const real = await original<typeof import('@soma/common/atomic-write')>();
  return {
    ...real,
    atomicWriteJson: (...args: Parameters<typeof real.atomicWriteJson>) => {
      if (disk.full && String(args[0]).endsWith('.bak')) throw new Error('no space left');
      return real.atomicWriteJson(...args);
    },
  };
});

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmux-stored-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  disk.full = false;
  fs.rmSync(dir, { recursive: true, force: true });
});

it('a save whose .bak fails leaves no older .bak: it would bring back a key llmux already refuses', () => {
  const file = path.join(dir, 'keys.json');
  saveStored(file, { key: 'old' }, log);
  expect(fs.existsSync(`${file}.bak`)).toBe(true);
  disk.full = true;
  const warn = vi.spyOn(log, 'warn');
  saveStored(file, { key: 'new' }, log);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(loadStored(file, (value) => value)).toEqual({ key: 'new' });

  fs.writeFileSync(file, '{"key": "ne');
  expect(() => loadStored(file, (value) => value)).toThrow();
});
