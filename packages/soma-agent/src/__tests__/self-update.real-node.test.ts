/**
 * RN-10a review round 1 (F1) — the check runs the staged bundle with this machine's real Node.js, no stand-in: Node
 * picks a module's type by its file name, and a staged name it does not know (`soma-agent.mjs.next`) is refused
 * (`ERR_UNKNOWN_FILE_EXTENSION`), so every update would end `check-failed`. The staged file is an `.mjs`; the bundle the
 * build makes passes the check from there and is put in place.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyUpdate, checkBundleWith, updatePaths } from '../self-update';

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const VERSION: string = JSON.parse(
  fs.readFileSync(path.join(REPO, 'packages', 'soma-agent', 'package.json'), 'utf8'),
).version;
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin' };

let dir: string;
let built: Buffer;
beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-self-update-node-')));
  const out = path.join(dir, 'build', 'soma-agent.mjs');
  const build = spawnSync(process.execPath, [path.join(REPO, 'scripts/build/agent-bundle.cjs'), out], {
    cwd: REPO,
    encoding: 'utf8',
    timeout: 120_000,
  });
  expect(build.status, build.stderr).toBe(0);
  built = fs.readFileSync(out);
}, 180_000);
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function home(name: string) {
  const paths = updatePaths(path.join(dir, name));
  fs.mkdirSync(paths.bin, { recursive: true, mode: 0o700 });
  fs.writeFileSync(paths.bundle, '// soma-agent-version: 0.4.9\nconsole.log("old");\n');
  return paths;
}

describe('RN-10a (F1) — the staged bundle runs on the real Node.js', () => {
  it('the staged name is one Node runs as an ES module', () => {
    expect(path.basename(updatePaths(dir).next)).toMatch(/\.mjs$/);
  });

  it('a minimal ES module bundle passes the real check from the staged place and is put in place', async () => {
    const paths = home('minimal');
    const bytes = Buffer.from(
      '#!/usr/bin/env node\n// soma-agent-version: 0.5.1\nimport process from "node:process";\n' +
        'if (process.argv[2] === "version") console.log("soma-agent 0.5.1");\n',
    );
    const outcome = await applyUpdate(
      { type: 'update', version: '0.5.1', sha256: sha(bytes), size: bytes.length },
      new AbortController().signal,
      {
        paths,
        running: paths.bundle,
        runningSha256: sha(fs.readFileSync(paths.bundle)),
        runningVersion: '0.4.9',
        mainUrl: 'https://main.example',
        fetchBundle: async () => bytes,
        checkBundle: checkBundleWith(process.execPath, env),
      },
    );
    expect(outcome).toEqual({ ok: true });
    expect(fs.readFileSync(paths.bundle).equals(bytes)).toBe(true);
  });

  it('the bundle the build makes passes the real check and is put in place', async () => {
    const paths = home('built');
    const outcome = await applyUpdate(
      { type: 'update', version: VERSION, sha256: sha(built), size: built.length },
      new AbortController().signal,
      {
        paths,
        running: paths.bundle,
        runningSha256: sha(fs.readFileSync(paths.bundle)),
        runningVersion: '0.4.9',
        mainUrl: 'https://main.example',
        fetchBundle: async () => built,
        checkBundle: checkBundleWith(process.execPath, env),
      },
    );
    expect(outcome).toEqual({ ok: true });
    expect(fs.readFileSync(paths.bundle).equals(built)).toBe(true);
  }, 60_000);
});
