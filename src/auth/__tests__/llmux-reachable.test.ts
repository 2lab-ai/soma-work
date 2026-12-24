/**
 * A model call made while llmux is down ends at once with one message that names the endpoint and what to do —
 * not after minutes of the CLI's own connection retries, and not as a vague "API Error".
 */

import * as fs from 'node:fs';
import net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAuthRuntimeForTests, setLlmuxSettings } from '../auth-runtime';
import { assertLlmuxAnswers, LlmuxUnavailableError, resetLlmuxReachableForTests } from '../llmux-reachable';

let dir: string;
const servers: net.Server[] = [];

async function listen(port = 0): Promise<number> {
  const server = net.createServer((socket) => socket.end());
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return (server.address() as net.AddressInfo).port;
}

/** A port nothing listens on: taken once, then given back. */
async function closedPort(): Promise<number> {
  const port = await listen();
  await new Promise((resolve) => servers.pop()?.close(resolve));
  return port;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmux-reachable-'));
  resetAuthRuntimeForTests(path.join(dir, 'auth-runtime.json'));
  resetLlmuxReachableForTests();
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  resetAuthRuntimeForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('assertLlmuxAnswers', () => {
  it('passes when something listens at the live llmux address', async () => {
    setLlmuxSettings({ baseUrl: `http://127.0.0.1:${await listen()}` });
    await expect(assertLlmuxAnswers({ graceMs: 0 })).resolves.toBeUndefined();
  });

  it('refuses with the endpoint, the reason and both remedies when nothing listens there', async () => {
    const baseUrl = `http://127.0.0.1:${await closedPort()}`;
    setLlmuxSettings({ baseUrl });
    const error = await assertLlmuxAnswers({ graceMs: 0 }).catch((err) => err);
    expect(error).toBeInstanceOf(LlmuxUnavailableError);
    expect(error.code).toBe('LLMUX_UNAVAILABLE');
    expect(error.message).toContain(baseUrl);
    expect(error.message).toContain('ECONNREFUSED');
    expect(error.message).toContain('llmux serve');
    expect(error.message).toContain('`auth`');
  });

  it('waits out a short llmux restart', async () => {
    const port = await closedPort();
    setLlmuxSettings({ baseUrl: `http://127.0.0.1:${port}` });
    const waiting = assertLlmuxAnswers({ graceMs: 5_000, retryMs: 20 });
    setTimeout(() => void listen(port), 60);
    await expect(waiting).resolves.toBeUndefined();
  });

  it('does not wait again right after a wait that ran out', async () => {
    setLlmuxSettings({ baseUrl: `http://127.0.0.1:${await closedPort()}` });
    await expect(assertLlmuxAnswers({ graceMs: 200, retryMs: 20 })).rejects.toBeInstanceOf(LlmuxUnavailableError);
    const startedAt = Date.now();
    await expect(assertLlmuxAnswers({ graceMs: 60_000, retryMs: 20 })).rejects.toBeInstanceOf(LlmuxUnavailableError);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it('lets a slow llmux through: no answer to the connect is not a refusal', async () => {
    const connect = vi.spyOn(net, 'connect').mockReturnValue(new net.Socket());
    try {
      await expect(assertLlmuxAnswers({ graceMs: 0, connectTimeoutMs: 30 })).resolves.toBeUndefined();
    } finally {
      connect.mockRestore();
    }
  });

  it('names an address that is not a URL', async () => {
    setLlmuxSettings({ baseUrl: 'not a url' });
    await expect(assertLlmuxAnswers({ graceMs: 0 })).rejects.toThrow(/not a url/);
  });
});
