/**
 * .prd/43 A4 · S9 — the phone MCP's `call` · `calls` (moved from server-tools `phone_call` · `phone_calls`, #1578 D3).
 * The line lives in the daemon, so `call` hands it a request file and waits for the answer file; `calls` reads the
 * daemon's call records. Here a tiny fake daemon answers the request files.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@soma/process-shared/stderr-logger.js', () => ({
  StderrLogger: class {
    debug() {}
    info() {}
    warn() {}
    error() {}
  },
}));

import { requestCall } from './env-phone.js';
import { createPhoneTools } from './phone-mcp-server.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-mcp-'));
const CONFIG_FILE = path.join(ROOT, 'config.json');
const AUDIT = path.join(ROOT, 'data', 'env-audit');
const PHONE = path.join(ROOT, 'data', 'phone');
/** The settings the bot gives this server; the tools read them on every call. */
const ENV: Record<string, string | undefined> = {};
const { call: handleCall, calls: handleCalls, loadConfig, resetConfigCache } = createPhoneTools(ENV);

afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const PHONE_SECTION = {
  apiKey: { $secret: 'phone-key-test' },
  accountId: 'ACtest0000',
  number: '070-0000-0000',
  voice: { url: 'http://voice-host:9999' },
  outbound: { maxMinutes: 10 },
};

function writeConfig(extra: Record<string, unknown> = {}) {
  fs.writeFileSync(
    CONFIG_FILE,
    JSON.stringify({
      'server-tools': {
        'acme-dev2': { envUser: 'env:acme-dev2', phone: PHONE_SECTION },
        plainkey: { phone: { ...PHONE_SECTION, apiKey: 'sk_in_config' } },
        dev2: { ssh: { host: 'dev2' } },
        ...extra,
      },
    }),
  );
  resetConfigCache();
  loadConfig();
}

/** A fake daemon: answers every request file once, as the real one does (claim → result). */
let daemon: NodeJS.Timeout | undefined;
let seen: Array<Record<string, unknown>> = [];
function startDaemon(answer: (req: Record<string, unknown>) => Record<string, unknown>) {
  const dir = path.join(PHONE, 'requests');
  daemon = setInterval(() => {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const m = /^([a-z0-9]+)\.json$/.exec(n);
      if (!m) continue;
      const req = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf-8'));
      fs.rmSync(path.join(dir, n));
      seen.push(req);
      fs.writeFileSync(path.join(dir, `${m[1]}.result.json`), JSON.stringify(answer(req)));
    }
  }, 20);
}

beforeEach(() => {
  // What the bot gives this server (.prd/44 §4) — no secret store: the line's key is the daemon's.
  ENV.SOMA_CONFIG_FILE = CONFIG_FILE;
  ENV.SOMA_AUDIT_DIR = AUDIT;
  ENV.SOMA_PHONE_DIR = PHONE;
  ENV.SOMA_REQUESTER = 'U123';
  ENV.SOMA_PHONE_CONTEXT = JSON.stringify({ channel: 'C1', threadTs: '1.2', conversationId: 'conv-1' });
  seen = [];
  writeConfig();
});
afterEach(() => {
  if (daemon) clearInterval(daemon);
  daemon = undefined;
  fs.rmSync(path.join(ROOT, 'data'), { recursive: true, force: true });
});

const text = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text);
const audit = () =>
  fs
    .readFileSync(path.join(AUDIT, 'env-audit.jsonl'), 'utf-8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));

describe('call', () => {
  it('hands the daemon a request with the session context and returns the call id; audited before and after', async () => {
    startDaemon(() => ({ ok: true, callId: 'CA42' }));
    const r = text(
      (await handleCall({
        line: 'acme-dev2',
        to: '010-0000-0000',
        title: '테스트',
        purpose: '오늘 할 일을 묻는다',
        scenario: '짧게',
        max_minutes: 30,
      })) as never,
    );
    expect(r).toMatchObject({ callId: 'CA42', status: 'dialing', to: '01000000000', maxMinutes: 10 });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      env: 'acme-dev2',
      to: '01000000000',
      purpose: '오늘 할 일을 묻는다',
      scenario: '짧게',
      maxMinutes: 10,
      requester: 'U123',
      context: { channel: 'C1', threadTs: '1.2', conversationId: 'conv-1' },
    });
    const lines = audit();
    expect(lines.map((l) => l.phase)).toEqual(['intent', 'done']);
    expect(lines[0]).toMatchObject({
      server: 'acme-dev2',
      envUser: 'env:acme-dev2',
      requester: 'U123',
      tool: 'phone.call',
      action: 'dial',
    });
    expect(lines[0].detail.purposeSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(lines)).not.toContain('오늘 할 일을 묻는다');
    expect(lines[1].detail.callId).toBe('CA42');
  });

  it('a call placed while the voice host is busy says so: it only plays a notice', async () => {
    startDaemon(() => ({ ok: true, callId: 'CA55', notice: 'voice host busy: the call only says a notice' }));
    const r = text((await handleCall({ line: 'acme-dev2', to: '010-0000-0000', purpose: '확인' })) as never);
    expect(r).toMatchObject({ callId: 'CA55', status: 'dialing', notice: expect.stringContaining('busy') });
  });

  it('reports the daemon refusing, and records the failure', async () => {
    startDaemon(() => ({ ok: false, error: 'phone line acme-dev2 is busy with another call' }));
    await expect(handleCall({ line: 'acme-dev2', to: '01000000000', purpose: 'p' })).rejects.toThrow(
      'not dialed: phone line acme-dev2 is busy with another call',
    );
    expect(audit().map((l) => l.phase)).toEqual(['intent', 'failed']);
  });

  it('refuses before anything is written: no requester, bad number, no purpose, allowTo, no phone section', async () => {
    delete ENV.SOMA_REQUESTER;
    await expect(handleCall({ line: 'acme-dev2', to: '01000000000', purpose: 'p' })).rejects.toThrow(/no requester/);
    ENV.SOMA_REQUESTER = 'U123';
    await expect(handleCall({ line: 'acme-dev2', to: '911', purpose: 'p' })).rejects.toThrow(/Korean phone number/);
    await expect(handleCall({ line: 'acme-dev2', to: '01000000000', purpose: ' ' })).rejects.toThrow(
      /purpose is required/,
    );
    await expect(handleCall({ line: 'dev2', to: '01000000000', purpose: 'p' })).rejects.toThrow(/has no phone section/);
    await expect(handleCall({ line: 'nope', to: '01000000000', purpose: 'p' })).rejects.toThrow(/Unknown server/);
    writeConfig({ guarded: { phone: { ...PHONE_SECTION, outbound: { allowTo: ['010-0000-0001'] } } } });
    await expect(handleCall({ line: 'guarded', to: '01000000000', purpose: 'p' })).rejects.toThrow(/allowTo/);
    expect(fs.existsSync(path.join(PHONE, 'requests'))).toBe(false);
  });

  it('a call placed whose closing audit line cannot be written still returns its id', async () => {
    startDaemon(() => {
      fs.chmodSync(path.join(AUDIT, 'env-audit.jsonl'), 0o400); // the audit log turns read-only mid-call
      return { ok: true, callId: 'CA77' };
    });
    try {
      const r = text((await handleCall({ line: 'acme-dev2', to: '010-0000-0000', purpose: '확인' })) as never);
      expect(r).toMatchObject({ callId: 'CA77', status: 'dialing' });
      expect(r.warning).toMatch(/audit/);
    } finally {
      fs.chmodSync(path.join(AUDIT, 'env-audit.jsonl'), 0o600);
    }
  });

  it('an intent line that cannot be written stops the call before the daemon hears of it', async () => {
    startDaemon(() => ({ ok: true, callId: 'CA88' }));
    fs.mkdirSync(path.dirname(AUDIT), { recursive: true });
    fs.writeFileSync(AUDIT, 'not a directory'); // the audit dir cannot be made
    try {
      await expect(handleCall({ line: 'acme-dev2', to: '010-0000-0000', purpose: '확인' })).rejects.toThrow(
        /not dialed/,
      );
      await new Promise((r) => setTimeout(r, 100));
      expect(seen).toEqual([]);
    } finally {
      fs.rmSync(AUDIT, { force: true });
    }
  });

  it('a result file that cannot be removed does not hide a placed call', async () => {
    const dir = path.join(PHONE, 'requests');
    daemon = setInterval(() => {
      let names: string[] = [];
      try {
        names = fs.readdirSync(dir);
      } catch {
        return;
      }
      for (const n of names) {
        const m = /^([a-z0-9]+)\.json$/.exec(n);
        if (!m) continue;
        fs.rmSync(path.join(dir, n));
        fs.writeFileSync(path.join(dir, `${m[1]}.result.json`), JSON.stringify({ ok: true, callId: 'CA66' }));
        fs.chmodSync(dir, 0o500); // the directory turns read-only: the result stays where it is
      }
    }, 20);
    try {
      const placed = await requestCall(PHONE, {
        env: 'e',
        to: '01000000000',
        title: '',
        purpose: 'p',
        maxMinutes: 1,
        requester: 'U1',
      });
      expect(placed.callId).toBe('CA66');
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });

  it('a request the daemon took but did not answer is reported as uncertain, not as "not dialed"', async () => {
    const dir = path.join(PHONE, 'requests');
    daemon = setInterval(() => {
      let names: string[] = [];
      try {
        names = fs.readdirSync(dir);
      } catch {
        return;
      }
      for (const n of names) if (/^[a-z0-9]+\.json$/.test(n)) fs.renameSync(path.join(dir, n), path.join(dir, `x${n}`));
    }, 20);
    const err = await requestCall(
      PHONE,
      { env: 'e', to: '01000000000', title: '', purpose: 'p', maxMinutes: 1, requester: 'U1' },
      300,
    ).catch((e: Error) => e);
    expect(String(err)).toMatch(/took the request but did not answer/);
    expect(String(err)).not.toMatch(/not dialed/);
  });

  it('withdraws the request when no daemon answers', async () => {
    await expect(
      requestCall(PHONE, { env: 'e', to: '01000000000', title: '', purpose: 'p', maxMinutes: 1, requester: 'U1' }, 200),
    ).rejects.toThrow(/not running/);
    expect(fs.readdirSync(path.join(PHONE, 'requests'))).toEqual([]);
  });
});

describe('calls', () => {
  function writeCall(id: string, over: Record<string, unknown> = {}) {
    const dir = path.join(PHONE, 'calls');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${id}.json`),
      JSON.stringify({
        id,
        env: 'acme-dev2',
        status: 'ended',
        endedStatus: 'completed',
        createdAt: Number(id.replace(/\D/g, '')) || 1,
        requester: 'U123',
        transcript: [
          { role: 'agent', text: '안녕하세요', at: 1 },
          { role: 'peer', text: '네', at: 2, interrupted: false },
        ],
        work: [{ kind: 'event', at: 1, text: 'x' }],
        ...over,
      }),
    );
  }

  it('lists the requester’s calls on this environment, newest first, without transcripts or work', async () => {
    writeCall('CA1');
    writeCall('CA2');
    writeCall('CA3', { requester: 'U999' });
    writeCall('CA4', { env: 'other' });
    const r = text((await handleCalls({ line: 'acme-dev2' })) as never);
    expect(r.calls.map((c: { id: string }) => c.id)).toEqual(['CA2', 'CA1']);
    expect(r.calls[0].lines).toBe(2);
    expect(r.calls[0].work).toBeUndefined();
  });

  it('reads one call as lines, and waits for a running call to end', async () => {
    writeCall('CA7', { status: 'active', endedStatus: undefined });
    setTimeout(() => writeCall('CA7'), 300);
    const r = text((await handleCalls({ line: 'acme-dev2', call_id: 'CA7', wait_seconds: 5 })) as never);
    expect(r.status).toBe('ended');
    expect(r.transcript).toEqual(['에이전트: 안녕하세요', '상대: 네']);
    expect(r.work).toBeUndefined();
  });

  it('a wait nobody waits for any more ends at once', async () => {
    writeCall('CA7', { status: 'active', endedStatus: undefined });
    const abort = new AbortController();
    const started = Date.now();
    const waiting = handleCalls({ line: 'acme-dev2', call_id: 'CA7', wait_seconds: 50 }, abort.signal);
    setTimeout(() => abort.abort(new Error('turn over')), 50);
    await expect(waiting).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it('a record that appears while it is looked for is read or not there yet, never unreadable', async () => {
    const read = vi.spyOn(fs.promises, 'readFile').mockImplementationOnce(async () => {
      writeCall('CA9');
      throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
    });
    await expect(handleCalls({ line: 'acme-dev2', call_id: 'CA9' })).rejects.toThrow(/has no call CA9/);
    read.mockRestore();
    expect(text((await handleCalls({ line: 'acme-dev2', call_id: 'CA9' })) as never).id).toBe('CA9');
  });

  it('does not show another person’s call', async () => {
    writeCall('CA8', { requester: 'U999' });
    await expect(handleCalls({ line: 'acme-dev2', call_id: 'CA8' })).rejects.toThrow(/has no call CA8/);
  });

  it('call records that cannot be read are an error, not an empty history', async () => {
    const calls = path.join(PHONE, 'calls');
    fs.mkdirSync(path.dirname(calls), { recursive: true });
    fs.writeFileSync(calls, 'not a directory');
    await expect(handleCalls({ line: 'acme-dev2' })).rejects.toThrow(/unreadable/);
    fs.rmSync(calls, { force: true });
    expect(text((await handleCalls({ line: 'acme-dev2' })) as never).calls).toEqual([]); // none yet
  });

  it('a call whose record and backup are both unreadable is reported as unreadable, not as missing', async () => {
    writeCall('CA6');
    const file = path.join(PHONE, 'calls', 'CA6.json');
    fs.writeFileSync(file, '{"id": "CA6", "env": "acme-');
    await expect(handleCalls({ line: 'acme-dev2', call_id: 'CA6' })).rejects.toThrow(/unreadable/);
    writeCall('CA7');
    const list = text((await handleCalls({ line: 'acme-dev2' })) as never);
    expect(list.calls.map((c: { id: string }) => c.id)).toEqual(['CA7']);
    expect(list.unreadable).toBe(1);
  });

  it('a session with no requester reads no calls at all', async () => {
    writeCall('CA1');
    delete ENV.SOMA_REQUESTER;
    await expect(handleCalls({ line: 'acme-dev2' })).rejects.toThrow(/no requester/);
    await expect(handleCalls({ line: 'acme-dev2', call_id: 'CA1' })).rejects.toThrow(/no requester/);
  });

  it('reads a call whose file was torn from its last good copy', async () => {
    writeCall('CA5');
    const file = path.join(PHONE, 'calls', 'CA5.json');
    fs.copyFileSync(file, `${file}.bak`);
    fs.writeFileSync(file, '{"id": "CA5", "env": "acme-');
    const one = text((await handleCalls({ line: 'acme-dev2', call_id: 'CA5' })) as never);
    expect(one.transcript).toHaveLength(2);
    const list = text((await handleCalls({ line: 'acme-dev2' })) as never);
    expect(list.calls.map((c: { id: string }) => c.id)).toContain('CA5');
  });
});

// Read as server-tools read it (.prd/44 §4): the `server-tools` section's servers by name, `permission` not one, the
// line's key a `{"$secret"}` reference that this server never resolves (it has no secret store).
describe('line', () => {
  it('names a server only by an own key of the section, never permission, never a non-string', async () => {
    writeConfig({ permission: { phone: PHONE_SECTION } });
    for (const line of ['permission', 'constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      await expect(handleCall({ line, to: '010-0000-0000', purpose: 'p' })).rejects.toThrow(`Unknown server: ${line}`);
      await expect(handleCalls({ line })).rejects.toThrow(`Unknown server: ${line}`);
    }
    for (const line of [undefined, 7, null, ['acme-dev2'], { name: 'acme-dev2' }]) {
      await expect(handleCall({ line, to: '010-0000-0000', purpose: 'p' })).rejects.toThrow(/^Unknown server/);
      await expect(handleCalls({ line })).rejects.toThrow(/^Unknown server/);
    }
    // `server` is not the argument any more: the call names no line.
    await expect(handleCall({ server: 'acme-dev2', to: '010-0000-0000', purpose: 'p' })).rejects.toThrow(
      'Unknown server: undefined',
    );
    expect(fs.existsSync(path.join(PHONE, 'requests'))).toBe(false);
  });

  it('a key written into config.json is never used: that server has no line', async () => {
    await expect(handleCall({ line: 'plainkey', to: '010-0000-0000', purpose: 'p' })).rejects.toThrow(
      /has no phone section/,
    );
    await expect(handleCalls({ line: 'plainkey' })).rejects.toThrow(/has no phone section/);
    expect(JSON.stringify([...loadConfig().values()])).not.toContain('sk_in_config');
    expect(fs.existsSync(path.join(PHONE, 'requests'))).toBe(false);
  });

  it('the key is never resolved: the daemon gets no key, and a secret elsewhere on the server is not read', async () => {
    writeConfig({
      // server-tools would leave this server out while its database password is not in the store; the line is not
      // that password's business, and this server reads no secret at all.
      mixed: {
        envUser: 'env:acme-mixed',
        databases: { app: { type: 'mysql', host: 'h', port: 1, user: 'u', password: { $secret: 'not-yet' } } },
        phone: PHONE_SECTION,
      },
    });
    expect(loadConfig().get('acme-dev2')?.phone?.apiKey).toBe('(held by the phone service)');
    startDaemon(() => ({ ok: true, callId: 'CA91' }));
    const r = text((await handleCall({ line: 'mixed', to: '010-0000-0000', purpose: '확인' })) as never);
    expect(r).toMatchObject({ callId: 'CA91', status: 'dialing' });
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen[0])).not.toMatch(/apiKey|phone-key-test|held by/);
    expect(audit()[0]).toMatchObject({ server: 'mixed', envUser: 'env:acme-mixed', tool: 'phone.call' });
  });
});
