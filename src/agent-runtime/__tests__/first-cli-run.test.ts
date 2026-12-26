import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { macCliPath, takeFirstCliRun } from '../first-cli-run';

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'first-cli-run-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A CLI that writes down how it was run. */
function fakeCli(exitCode = 0): string {
  const file = path.join(dir, 'claude');
  fs.writeFileSync(file, `#!/bin/sh\necho "$@" > "${dir}/args"\n/usr/bin/env > "${dir}/env"\nexit ${exitCode}\n`, {
    mode: 0o755,
  });
  return file;
}

describe('the first run of the CLI', () => {
  it('runs the CLI once with --version and hands it none of the bot’s environment', async () => {
    vi.stubEnv('SLACK_BOT_TOKEN', 'not-for-the-cli');
    const cli = fakeCli();

    await expect(takeFirstCliRun({ platform: 'darwin', cliPath: () => cli })).resolves.toBe(true);

    expect(fs.readFileSync(path.join(dir, 'args'), 'utf8').trim()).toBe('--version');
    expect(fs.readFileSync(path.join(dir, 'env'), 'utf8')).not.toContain('SLACK_BOT_TOKEN');
  });

  it('does not reject when the CLI fails, is not there, or has no package', async () => {
    const failing = fakeCli(3);
    await expect(takeFirstCliRun({ platform: 'darwin', cliPath: () => failing })).resolves.toBe(false);
    await expect(takeFirstCliRun({ platform: 'darwin', cliPath: () => path.join(dir, 'none') })).resolves.toBe(false);
    const noPackage = () => {
      throw new Error('Cannot find module');
    };
    await expect(takeFirstCliRun({ platform: 'darwin', cliPath: noPackage })).resolves.toBe(false);
  });

  it('runs nothing where the system makes no such check', async () => {
    const cliPath = vi.fn(() => fakeCli());
    await expect(takeFirstCliRun({ platform: 'linux', cliPath })).resolves.toBe(false);
    expect(cliPath).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === 'darwin')(
    'finds the binary this install has, and it runs',
    async () => {
      expect(fs.statSync(macCliPath()).isFile()).toBe(true);
      await expect(takeFirstCliRun()).resolves.toBe(true);
    },
    90_000,
  );

  it('is taken at boot by the process that holds the lock, and boot does not wait for it', () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'src', 'index.ts'), 'utf8');
    const call = source.indexOf('void takeFirstCliRun();');
    expect(call).toBeGreaterThan(source.indexOf('if (!acquirePidLock(DATA_DIR))'));
    expect(call).toBeLessThan(source.indexOf('await app.start();'));
  });
});
