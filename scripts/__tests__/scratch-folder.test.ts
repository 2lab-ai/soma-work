/** A script that fills a dashboard with example data must never do it in the folder of a bot that runs (2026-12-29). */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useScratchFolder } from '../scratch-folder';

const LIVE = '/opt/example-bot/dev';
let scratch: string;
beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-folder-'));
});
afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

describe('useScratchFolder', () => {
  it.each([
    ['what a bot’s own shell hands down', { SOMA_CONFIG_DIR: LIVE, DATA_DIR: `${LIVE}/data` }],
    [
      'the live folder, when only DATA_DIR was set: that one does not say where the data goes',
      { SOMA_CONFIG_DIR: LIVE, DATA_DIR: '/tmp/mine' },
    ],
    ['none: that is the data of the checkout', {}],
    ['one that is no whole path', { SOMA_CONFIG_DIR: 'cfg' }],
    ['the temporary folder itself', { SOMA_CONFIG_DIR: '/tmp', SOMA_DATA_DIR: '/tmp/mine/data' }],
    ['a live data folder beside a temporary one', { SOMA_CONFIG_DIR: '/tmp/mine/cfg', SOMA_DATA_DIR: `${LIVE}/data` }],
  ])('refuses %s, and changes nothing', (_name, env) => {
    const given: NodeJS.ProcessEnv = { ...env };
    expect(() => useScratchFolder(given)).toThrow(/temporary folder/);
    expect(given).toEqual(env);
  });

  it('refuses a temporary name that leads elsewhere', () => {
    fs.symlinkSync('/usr', path.join(scratch, 'link'));
    const env = { SOMA_CONFIG_DIR: path.join(scratch, 'link', 'example-bot') };
    expect(() => useScratchFolder(env)).toThrow(/temporary folder/);
  });

  it.each(['sessions.json', 'project-vault'])('refuses a temporary one in which something is already: %s', (name) => {
    fs.mkdirSync(path.join(scratch, 'data', name), { recursive: true });
    expect(() => useScratchFolder({ SOMA_CONFIG_DIR: scratch })).toThrow(/did not write/);
    expect(fs.readdirSync(path.join(scratch, 'data'))).toEqual([name]);
  });

  it('refuses one of its own whose tmp leads elsewhere by now', () => {
    useScratchFolder({ SOMA_CONFIG_DIR: scratch });
    fs.rmdirSync(path.join(scratch, 'data', 'tmp'));
    fs.symlinkSync('/usr', path.join(scratch, 'data', 'tmp'));
    expect(() => useScratchFolder({ SOMA_CONFIG_DIR: scratch })).toThrow(/temporary folder/);
  });

  it('takes an empty temporary one, sends all that keeps data there, and may be run on it again', () => {
    const data = path.join(scratch, 'cfg', 'data');
    const env: NodeJS.ProcessEnv = { SOMA_CONFIG_DIR: path.join(scratch, 'cfg'), DATA_DIR: `${LIVE}/data` };
    useScratchFolder(env);
    expect(env).toMatchObject({ DATA_DIR: data, TMPDIR: path.join(data, 'tmp') });
    expect(fs.existsSync(path.join(data, 'tmp'))).toBe(true);
    fs.writeFileSync(path.join(data, 'sessions.json'), '[]');
    expect(() => useScratchFolder({ SOMA_CONFIG_DIR: path.join(scratch, 'cfg') })).not.toThrow();
  });
});
