/**
 * The bot starts whether or not llmux answers (`src/index.ts` awaits `bootLlmux` before Slack connects): down, the log
 * names the address and the steps that write to llmux wait for the next boot; up, they run.
 */
import * as fs from 'node:fs';
import net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { loggerWarn, rotateMock, catalogMock } = vi.hoisted(() => ({
  loggerWarn: vi.fn(),
  rotateMock: vi.fn(async () => ({ outcome: 'done', rotated: [], revoked: [], failed: [], untouched: [] })),
  catalogMock: vi.fn(async () => ({ ok: true, count: 1 })),
}));
vi.mock('../logger', () => ({
  Logger: class {
    warn = loggerWarn;
    info = vi.fn();
    debug = vi.fn();
    error = vi.fn();
  },
}));
vi.mock('../deploy/rotate-llmux-tenant-keys-once', () => ({ rotateLlmuxTenantKeysOnce: rotateMock }));
vi.mock('../model-catalog-boot', () => ({ bootModelCatalog: catalogMock }));

import { resetAuthRuntimeForTests, setLlmuxSettings } from '../auth/auth-runtime';
import { resetLlmuxReachableForTests } from '../auth/llmux-reachable';
import { bootLlmux } from '../llmux-boot';

let dir: string;
let server: net.Server;
let baseUrl: string;

beforeEach(async () => {
  vi.clearAllMocks();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmux-boot-'));
  resetAuthRuntimeForTests(path.join(dir, 'auth-runtime.json'));
  resetLlmuxReachableForTests();
  server = net.createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  setLlmuxSettings({ baseUrl });
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  resetAuthRuntimeForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('bootLlmux', () => {
  it('llmux down: resolves, warns once with the address, writes nothing to llmux, still wires the model catalog', async () => {
    await new Promise((resolve) => server.close(resolve));
    await expect(bootLlmux({ dataDir: dir })).resolves.toEqual({ answers: false });
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(loggerWarn.mock.calls[0][0]).toContain(baseUrl);
    expect(rotateMock).not.toHaveBeenCalled();
    expect(catalogMock).toHaveBeenCalledTimes(1);
  });

  it('llmux up: the one-time rotation and the catalog run', async () => {
    await expect(bootLlmux({ dataDir: dir })).resolves.toEqual({ answers: true });
    expect(rotateMock).toHaveBeenCalledWith(expect.objectContaining({ dataDir: dir }));
    expect(catalogMock).toHaveBeenCalledTimes(1);
    expect(loggerWarn).not.toHaveBeenCalled();
  });

  it('says what of the old settings no longer works: AUTH_MODE=ccp, and a remote llmux without a key', async () => {
    vi.stubEnv('AUTH_MODE', 'ccp');
    setLlmuxSettings({ baseUrl: 'http://llmux.invalid:3456', apiKey: 'llmux-local' });
    await bootLlmux({ dataDir: dir });
    vi.unstubAllEnvs();
    const lines = loggerWarn.mock.calls.map(([line]) => String(line));
    expect(lines.filter((line) => line.includes('AUTH_MODE=ccp'))).toHaveLength(1);
    expect(lines.filter((line) => line.includes('no key is set'))).toHaveLength(1);
  });

  it('says once that the logins of the old build still lie there, and leaves the file alone', async () => {
    const old = path.join(dir, 'cct-store.json');
    fs.writeFileSync(old, '{"slots":[]}');
    await bootLlmux({ dataDir: dir });
    const lines = loggerWarn.mock.calls.map(([line]) => String(line));
    expect(lines.filter((line) => line.includes('cct-store.json'))).toHaveLength(1);
    expect(fs.readFileSync(old, 'utf-8')).toBe('{"slots":[]}');
  });

  it('a step that fails on an llmux that answers does not stop the boot', async () => {
    rotateMock.mockRejectedValueOnce(new Error('boom'));
    await expect(bootLlmux({ dataDir: dir })).resolves.toEqual({ answers: true });
    expect(loggerWarn).toHaveBeenCalledTimes(1);
  });
});
