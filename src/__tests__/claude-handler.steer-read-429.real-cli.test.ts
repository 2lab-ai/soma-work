/**
 * `.prd/06` §6.12 premise, on the real pinned CLI (dev incident 2026-12-04, work:C0AKY7W2UGZ:1795761693.117789):
 * a steered message the CLI has read is in the session transcript, so a turn that then dies on a pool 429 does not
 * lose it — the host's retry resumes that transcript and the model's request carries the message once. The host must
 * therefore not put the row back in line (the drain would deliver it a second time); `slack-handler.followup.test.ts`
 * "a message the model read is not sent again after its turn fails" holds the host to that.
 *
 * Production `ClaudeHandler` on the real CLI; only `query`'s options are narrowed to an isolated home and a local
 * Messages API stand-in that answers the steered request with the pool's 429. The test records what the host is told
 * (read signal, settlement verdict, result) — the exact sequence the host tests replay.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nodeRequire = createRequire(__filename);
const CLI = nodeRequire.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`);

const iso = vi.hoisted(() => ({
  env: {} as Record<string, string>,
  cwd: '',
  resume: undefined as string | undefined,
}));

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const real = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return {
    ...real,
    query: (args: { prompt: unknown; options?: Record<string, unknown> }) =>
      real.query({
        prompt: args.prompt as never,
        options: {
          ...(args.options ?? {}),
          pathToClaudeCodeExecutable: CLI,
          cwd: iso.cwd,
          env: iso.env,
          model: 'claude-sonnet-4-5',
          permissionMode: 'bypassPermissions',
          allowDangerouslySkipPermissions: true,
          settingSources: [],
          mcpServers: {},
          // `buildStreamOptions` is stubbed below, so the resume it sets from `session.sessionId` is set here.
          ...(iso.resume ? { resume: iso.resume } : {}),
        } as never,
      }),
  };
});
vi.mock('../credentials-manager', () => ({
  ensureActiveSlotAuth: vi.fn(async () => ({ heartbeat: async () => {}, release: async () => {} })),
  getCredentialStatus: () => ({}),
  NoHealthySlotError: class NoHealthySlotError extends Error {},
}));
vi.mock('../credential-alert', () => ({ sendCredentialAlert: vi.fn(async () => {}) }));
vi.mock('../token-manager', () => ({ getTokenManager: () => ({}) }));
vi.mock('../auth/llmux-tenant-keys', () => ({ ensureTenantKey: vi.fn(async () => null) }));
vi.mock('../auth/query-env-builder', () => ({ buildQueryEnv: () => ({ env: {} }) }));
vi.mock('../agent-runtime/claude-code/build-stream-options', () => ({
  buildStreamOptions: vi.fn(async () => ({ options: { model: 'claude-sonnet-4-5' }, getStderrBuffer: () => '' })),
}));

import { ClaudeHandler } from '../claude-handler';
import type { McpManager } from '../mcp-manager';

const SESSION_KEY = 'C123:1700000000.1';
const SLACK = { user: 'U_TEST', channel: 'C123', threadTs: '1700000000.1' } as never;
const STEER_UUID = '11111111-1111-4111-8111-111111111111';
const M1 = 'M1-include-every-prep-you-need';
const OPENING = 'P0-the-turn-that-was-running';
const RETRY = 'RETRY-the-host-auto-retry';
/** The pool's answer as the dev bot logged it (llmux, all accounts rate-limited). */
const POOL_429 = 'Request rejected (429) · All 3 eligible accounts are rate-limited right now; retry in 3600s.';

// biome-ignore lint/suspicious/noExplicitAny: the CLI's request JSON, read structurally.
function textOf(content: any): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (b?.type === 'text' ? b.text : b?.type === 'tool_result' ? textOf(b.content) : ''))
    .join('\n');
}

function streamReply(res: http.ServerResponse, block: Record<string, unknown>, stopReason: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send('message_start', {
    type: 'message_start',
    message: {
      id: `msg_${Math.random().toString(36).slice(2)}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  });
  if (block.type === 'text') {
    send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: block.text },
    });
  } else {
    send('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
    });
    send('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
    });
  }
  send('content_block_stop', { type: 'content_block_stop', index: 0 });
  send('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: 5 },
  });
  send('message_stop', { type: 'message_stop' });
  res.end();
}

/** What each model request was, and how often it carried the steered message. */
interface SeenRequest {
  kind: 'opening' | 'after-tool' | 'retry' | 'other';
  m1: number;
}

async function startMessagesApi(seen: SeenRequest[]): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      // biome-ignore lint/suspicious/noExplicitAny: the CLI's request JSON.
      let body: any;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
      } catch {
        body = undefined;
      }
      if (req.method !== 'POST' || !/^\/v1\/messages(\?|$)/.test(req.url ?? '')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      // biome-ignore lint/suspicious/noExplicitAny: the CLI's request JSON.
      const messages: any[] = Array.isArray(body?.messages) ? body.messages : [];
      const all = messages.map((m) => textOf(m.content)).join('\n');
      const last = messages[messages.length - 1];
      const afterTool =
        Array.isArray(last?.content) && last.content.some((b: { type?: string }) => b?.type === 'tool_result');
      const kind: SeenRequest['kind'] = all.includes(RETRY)
        ? 'retry'
        : afterTool
          ? 'after-tool'
          : all.includes(OPENING)
            ? 'opening'
            : 'other';
      seen.push({ kind, m1: all.split(M1).length - 1 });
      if (kind === 'opening') {
        // A tool call keeps the turn open long enough for the host to steer M1 in.
        streamReply(res, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'sleep 3' } }, 'tool_use');
      } else if (kind === 'after-tool') {
        res.writeHead(429, { 'content-type': 'application/json', 'x-should-retry': 'false', 'retry-after': '3600' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: POOL_429 } }));
      } else {
        streamReply(res, { type: 'text', text: 'ok' }, 'end_turn');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
  iso.resume = undefined;
});

describe('steered message read, then a pool 429, then the host retry (real CLI)', () => {
  it('the host is told read + discarded, and the resumed retry already carries the message once', async () => {
    const seen: SeenRequest[] = [];
    const server = await startMessagesApi(seen);
    cleanup.push(() => server.close());
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'steer-429-home-'));
    iso.cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'steer-429-cwd-'));
    cleanup.push(() => {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(iso.cwd, { recursive: true, force: true });
    });
    iso.env = {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: home,
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      ANTHROPIC_API_KEY: 'sk-ant-steer-429-test',
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_MAX_RETRIES: '0',
    };

    const handler = new ClaudeHandler({ getPluginManager: () => null } as unknown as McpManager);
    const told: string[] = [];
    handler.setSteerSignals({
      read: (_key: string, uuid: string) => told.push(`read ${uuid}`),
      inputReopened: () => told.push('input reopened'),
      settled: (_key: string, verdict: { consumed: string[]; discarded: string[] }) =>
        told.push(`settled consumed=[${verdict.consumed}] discarded=[${verdict.discarded}]`),
    });

    // The turn that was running: M1 is steered in while its tool call works; the next request answers 429.
    let sessionId: string | undefined;
    let steered: boolean | undefined;
    const first: Array<Record<string, unknown>> = [];
    for await (const frame of handler.streamQuery(OPENING, {} as never, undefined, undefined, SLACK, SESSION_KEY)) {
      const f = frame as unknown as Record<string, unknown>;
      first.push(f);
      if (f.type === 'system' && f.subtype === 'init') sessionId = f.session_id as string;
      if (steered === undefined && f.type === 'assistant') {
        steered = false;
        setTimeout(() => {
          steered = handler.steerTurn(SESSION_KEY, { uuid: STEER_UUID, text: M1 });
        }, 800);
      }
    }
    const result = first.find((f) => f.type === 'result');

    expect(steered).toBe(true);
    expect(told).toEqual([`read ${STEER_UUID}`, `settled consumed=[] discarded=[${STEER_UUID}]`]);
    expect(result).toMatchObject({ is_error: true, terminal_reason: 'api_error' });
    expect(String(result?.result)).toContain('429');
    // The model was sent M1 once, in the request the pool refused.
    expect(seen.filter((r) => r.kind === 'after-tool').map((r) => r.m1)).toEqual([1]);

    // The host's auto-retry resumes the session the failed turn wrote: M1 is already in it, once.
    expect(sessionId).toBeTruthy();
    iso.resume = sessionId;
    for await (const _ of handler.streamQuery(
      RETRY,
      { sessionId } as never,
      undefined,
      undefined,
      SLACK,
      SESSION_KEY,
    )) {
      // drain the retry turn
    }
    expect(seen.filter((r) => r.kind === 'retry').map((r) => r.m1)).toEqual([1]);
  }, 120_000);
});
