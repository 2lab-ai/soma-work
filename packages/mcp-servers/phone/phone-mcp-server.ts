#!/usr/bin/env node

/**
 * phone MCP server — an environment's phone line (.prd/43 A4 · S9, .prd/44 §4; #1578 D3). Two tools, moved from
 * server-tools `phone_call` · `phone_calls` with their inputs, words and ledger: `call` dials a number, `calls` reads
 * the calls placed. `line` names the line: the server-tools server whose `phone` section it is — the configuration
 * stays where it was (.prd/43 decision 11), so the environment's grants, secret grants and cards carry over by name.
 *
 * The line itself is the daemon's (`src/phone/`): this stdio server lives as long as one session, so `call` hands the
 * daemon a request file and waits for its answer (`env-phone.ts`). Its key is the daemon's too — this server is given
 * no secret store and resolves no `{"$secret"}`: a section whose key is not such a reference is left out, as
 * server-tools leaves it out. Env: `SOMA_CONFIG_FILE`, `SOMA_AUDIT_DIR`, `SOMA_PHONE_DIR`, `SOMA_PHONE_CONTEXT`,
 * `SOMA_REQUESTER` (`src/mcp-config-builder.ts` `buildPhoneServer`).
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import { appendAudit } from '@soma/process-shared/env-github/env-audit.js';
import type { ToolDefinition, ToolResult } from '@soma/process-shared/mcp/base-mcp-server.js';
import { BaseMcpServer } from '@soma/process-shared/mcp/base-mcp-server.js';
import { ConfigCache } from '@soma/process-shared/mcp/config-cache.js';
import { isSecretRef } from '@soma/process-shared/secret-ref.js';
import { StderrLogger } from '@soma/process-shared/stderr-logger.js';
import { envPhone, PhoneToolError, phoneCallArgs, phoneContextFromEnv, readCalls, requestCall } from './env-phone.js';

const configLogger = new StderrLogger('phone:config');

// ── Config: the `phone` sections of the server-tools servers ──

/** One server-tools server, as far as its line goes. */
interface PhoneLine {
  /** The environment user the server acts as (`env:<name>`), for the ledger. */
  envUser?: string;
  /** The `phone` section, its key replaced by {@link PHONE_KEY_HELD_BY_DAEMON}. */
  phone?: Record<string, unknown>;
}

/** What this server keeps in place of a line's key: the daemon resolves the real one (as server-tools does). */
const PHONE_KEY_HELD_BY_DAEMON = '(held by the phone service)';

/**
 * The servers of the `server-tools` section by name — own keys only, `permission` is not a server — each with its
 * environment user and its `phone` section. A key written into config.json instead of `{"$secret": …}` leaves the
 * section out (never used), and a reference is not resolved here.
 */
function loadLines(raw: unknown): Map<string, PhoneLine> {
  const lines = new Map<string, PhoneLine>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return lines;
  for (const [name, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (name === 'permission') continue;
    const server = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
    const line: PhoneLine = typeof server.envUser === 'string' ? { envUser: server.envUser } : {};
    const phone = server.phone as { apiKey?: unknown } | null | undefined;
    if (phone && typeof phone === 'object') {
      if (isSecretRef(phone.apiKey)) line.phone = { ...phone, apiKey: PHONE_KEY_HELD_BY_DAEMON };
      else configLogger.warn(`server "${name}": phone left out — phone.apiKey must be {"$secret": "<name>"}`);
    }
    lines.set(name, line);
  }
  return lines;
}

const configCache = new ConfigCache<Map<string, PhoneLine>>(new Map(), {
  section: 'server-tools',
  // Section removed or invalid → no lines.
  loader: (raw: unknown) => loadLines(raw),
});

export function loadConfig(): Map<string, PhoneLine> {
  return configCache.get();
}

export function resetConfigCache(): void {
  configCache.reset();
}

/** The server `line` names, as server-tools found the server its `server` named: `Unknown server` when none. */
function phoneServer(line: unknown): { name: string; config: PhoneLine } {
  const config = typeof line === 'string' ? loadConfig().get(line) : undefined;
  if (typeof line !== 'string' || !config) throw new Error(`Unknown server: ${line}`);
  return { name: line, config };
}

// ── call · calls ──

/**
 * Dial a number on the environment's line. The daemon holds the line, so this hands it a request file and waits
 * for the call id. A real call costs money and reaches a person: it needs a requester and is audited before and
 * after, like the other environment writes. `phoneDir` is for tests.
 */
export async function handleCall(args: Record<string, unknown>, phoneDir = process.env.SOMA_PHONE_DIR) {
  const env = phoneServer(args.line);
  let audit: Omit<Parameters<typeof appendAudit>[1], 'phase'> | undefined;
  let detail: Record<string, unknown> = {};
  try {
    const cfg = envPhone(env.name, env.config.phone);
    const call = phoneCallArgs(cfg, args);
    if (!phoneDir) throw new PhoneToolError('not dialed: the phone service is not configured (SOMA_PHONE_DIR)');
    const requester = process.env.SOMA_REQUESTER;
    if (!requester) throw new PhoneToolError('not dialed: the session has no requester to record');
    audit = {
      server: env.name,
      ...(env.config.envUser ? { envUser: env.config.envUser } : {}),
      requester,
      tool: 'phone.call',
      action: 'dial',
    };
    detail = {
      to: call.to,
      title: call.title,
      maxMinutes: call.maxMinutes,
      purposeSha256: createHash('sha256').update(call.purpose).digest('hex'),
    };
    try {
      appendAudit(process.env.SOMA_AUDIT_DIR, { ...audit, phase: 'intent', detail });
    } catch (err) {
      audit = undefined;
      throw new PhoneToolError(`not dialed: ${(err as Error).message}`);
    }
    const placed = await requestCall(phoneDir, {
      env: env.name,
      ...call,
      requester,
      context: phoneContextFromEnv(process.env.SOMA_PHONE_CONTEXT),
    });
    // The call is placed: from here on nothing may turn it into a failure (a retry would dial a second call).
    let warning: string | undefined;
    try {
      appendAudit(process.env.SOMA_AUDIT_DIR, {
        ...audit,
        phase: 'done',
        detail: { ...detail, callId: placed.callId },
      });
    } catch (err) {
      warning = `the call is placed, but its audit line was not written: ${(err as Error).message}`;
      configLogger.warn('call: closing audit line not written', { callId: placed.callId, error: warning });
    }
    audit = undefined;
    const answer = {
      callId: placed.callId,
      status: 'dialing',
      to: call.to,
      title: call.title,
      maxMinutes: call.maxMinutes,
      next: 'The call runs on its own. Follow it with calls {line, call_id, wait_seconds}; it ends with a transcript.',
      ...(placed.notice ? { notice: placed.notice } : {}),
      ...(warning ? { warning } : {}),
    };
    return { content: [{ type: 'text' as const, text: JSON.stringify(answer) }] };
  } catch (err) {
    const message = err instanceof PhoneToolError ? err.message : `call failed on ${env.name}`;
    if (audit) {
      try {
        appendAudit(process.env.SOMA_AUDIT_DIR, { ...audit, phase: 'failed', detail: { ...detail, error: message } });
      } catch {
        // The intent is on the ledger; the failure is reported to the caller either way.
      }
    }
    throw new Error(message);
  }
}

/** The environment's recent calls, or one call with its transcript (optionally waiting for it to end). */
export async function handleCalls(args: Record<string, unknown>, phoneDir = process.env.SOMA_PHONE_DIR) {
  const env = phoneServer(args.line);
  try {
    envPhone(env.name, env.config.phone);
    if (!phoneDir) throw new PhoneToolError('the phone service is not configured (SOMA_PHONE_DIR)');
    const answer = await readCalls(phoneDir, env.name, args, process.env.SOMA_REQUESTER, false);
    return { content: [{ type: 'text' as const, text: JSON.stringify(answer) }] };
  } catch (err) {
    if (err instanceof PhoneToolError) throw new Error(err.message);
    throw new Error(`calls failed on ${env.name}`);
  }
}

// ── Server ──

const PHONE_TOOLS: ToolDefinition[] = [
  {
    name: 'call',
    description:
      "Call a phone number from a server's environment phone line (its `phone` section; see list). An AI voice agent " +
      'talks to the person: it follows `purpose` (and `scenario`), speaks in the configured voice, answers through ' +
      "soma-work's own model path, and hangs up when done or at the time limit. Returns {callId, status} at once — " +
      'the call runs on its own and shows as a card in this conversation on the dashboard. Follow it with ' +
      'calls (call_id, wait_seconds). A real call costs money and reaches a person: audited. Admins, or a ' +
      "user the environment's admin approved.",
    inputSchema: {
      type: 'object',
      properties: {
        line: { type: 'string', description: 'Server name from config (see list) whose phone line to use.' },
        to: { type: 'string', description: 'Korean phone number to call, e.g. 010-1234-5678 or 1544-0000.' },
        title: { type: 'string', description: "Short title for the call's card, e.g. '반품 접수 재통화'." },
        purpose: {
          type: 'string',
          description:
            'What the call is for and what to find out or get done — the agent follows it. Include the facts it ' +
            'needs (order numbers, dates, names) and what counts as done.',
        },
        scenario: {
          type: 'string',
          description: 'Optional conversation scenario: steps, what to say if refused, when to give up.',
        },
        max_minutes: {
          type: 'number',
          description: 'Hang up after this many minutes. Default 5, capped by the line.',
        },
      },
      required: ['line', 'to', 'purpose'],
    },
  },
  {
    name: 'calls',
    description:
      "List a server's recent phone calls you placed (status, duration, lines), or read one call by call_id: " +
      'status, endedStatus (completed only when answered), duration and the transcript (상대 = the other party, ' +
      '에이전트 = the voice agent). With wait_seconds (≤ 300) it waits for the call to end first.',
    inputSchema: {
      type: 'object',
      properties: {
        line: { type: 'string', description: 'Server name from config (see list) whose phone line to read.' },
        call_id: { type: 'string', description: 'One call (from call). Omit to list recent calls.' },
        wait_seconds: { type: 'number', description: 'With call_id: wait up to this long for the call to end.' },
      },
      required: ['line'],
    },
  },
];

class PhoneMcpServer extends BaseMcpServer {
  constructor() {
    super('phone');
  }

  defineTools(): ToolDefinition[] {
    return PHONE_TOOLS;
  }

  async handleTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case 'call':
        return await handleCall(args);
      case 'calls':
        return await handleCalls(args);
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }
}

const invokedDirectly =
  require.main === module ||
  ['phone-mcp-server.ts', 'phone-mcp-server.js'].includes(path.basename(process.argv[1] ?? ''));

if (invokedDirectly) {
  new PhoneMcpServer().run().catch((error) => {
    console.error('Failed to start Phone MCP Server', error);
    process.exit(1);
  });
}
