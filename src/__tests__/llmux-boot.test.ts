/**
 * The bot starts whether or not llmux answers (`src/index.ts` awaits `bootLlmux` before Slack connects): down, the log
 * names the address and the steps that write to llmux wait for the next boot; up, they run.
 */
import * as fs from 'node:fs';
import net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { loggerWarn, syncMock, rotateMock, catalogMock } = vi.hoisted(() => ({
  loggerWarn: vi.fn(),
  syncMock: vi.fn(async () => ({ status: 'in-sync' })),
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
vi.mock('../deploy/llmux-codex-model-sync', () => ({
  syncLlmuxCodexModel: syncMock,
  GPT_5_6_UPSTREAM_SLUG: 'gpt-5.6-sol',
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
    expect(syncMock).not.toHaveBeenCalled();
    expect(rotateMock).not.toHaveBeenCalled();
    expect(catalogMock).toHaveBeenCalledTimes(1);
  });

  it('llmux up: the codex pin, the one-time rotation and the catalog run', async () => {
    await expect(bootLlmux({ dataDir: dir })).resolves.toEqual({ answers: true });
    expect(syncMock).toHaveBeenCalledWith({ baseUrl });
    expect(rotateMock).toHaveBeenCalledWith(expect.objectContaining({ dataDir: dir }));
    expect(catalogMock).toHaveBeenCalledTimes(1);
    expect(loggerWarn).not.toHaveBeenCalled();
  });

  it('a step that fails on an llmux that answers does not stop the boot', async () => {
    rotateMock.mockRejectedValueOnce(new Error('boom'));
    await expect(bootLlmux({ dataDir: dir })).resolves.toEqual({ answers: true });
    expect(loggerWarn).toHaveBeenCalledTimes(1);
  });
});
