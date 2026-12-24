/**
 * Whether llmux answers, asked before a model call.
 *
 * With llmux down, the Claude CLI retries its connection for minutes and then ends the turn with a line that names
 * neither llmux nor its address. So every model call asks first: one TCP connect to the live address (under a
 * millisecond on loopback). Only a refusal counts as down — a connect that is slow (a loaded host) lets the call
 * through, and what llmux itself answers (rate limits, a pool with no account, a refused key) is the call's own to
 * handle.
 */

import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { isLoopbackHost, plainAddress } from '@soma/llmux/loopback';
import { Logger } from '../logger';
import { getLlmuxSettings } from './auth-runtime';
import { inheritedAgentEnv } from './query-env-builder';

const logger = new Logger('LlmuxReachable');

/** A restart of llmux takes a few seconds: calls made meanwhile wait this long for it. */
const RESTART_GRACE_MS = 10_000;
const RETRY_MS = 500;
const CONNECT_TIMEOUT_MS = 2_000;
/** After a wait that ran out, the next calls ask once and do not wait: a turn makes several (dispatch, then the turn). */
const NO_WAIT_AFTER_FAILURE_MS = 60_000;

/** llmux does not answer. `message` is for the person who asked: the address and what to do about it. */
export class LlmuxUnavailableError extends Error {
  readonly code = 'LLMUX_UNAVAILABLE';
  constructor(
    /** Without a login or a query that stands in it: people read this. */
    readonly baseUrl: string,
    reason: string,
  ) {
    super(
      `llmux가 ${baseUrl} 에서 응답하지 않아 요청을 처리하지 못했습니다 (${reason}). 봇이 도는 컴퓨터에서 llmux를 켜거나(\`llmux serve\`), 주소가 틀렸다면 관리자가 \`auth\` 카드의 어드민 모드에서 고쳐야 합니다. 그다음 다시 보내 주세요.`,
    );
    this.name = 'LlmuxUnavailableError';
  }
}

/** What says nothing is there. Any other error (this host out of sockets, a DNS hiccup) lets the call through. */
const DOWN_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EHOSTDOWN',
]);

/** What the CLI reads for a proxy; it uses one for every address. */
const CLI_PROXY_NAMES = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'] as const;

/**
 * Whether the CLI may go to `host` through a proxy: a direct connect then says nothing about what the CLI can reach.
 * `NO_PROXY` is not weighed — an address it exempts is only asked about by the call itself, as before this check.
 */
function mayGoThroughProxy(host: string): boolean {
  if (isLoopbackHost(host)) return false;
  const env = inheritedAgentEnv(process.env);
  return CLI_PROXY_NAMES.some((name) => !!env[name]);
}

let _lastFailure: { baseUrl: string; atMs: number } | null = null;

/** Null when something listens at `baseUrl` (or is only slow), else why the connect was refused. */
function refusal(baseUrl: string, timeoutMs: number): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return Promise.resolve('주소가 URL이 아님');
  }
  if (mayGoThroughProxy(url.hostname)) return Promise.resolve(null);
  const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const settle = (reason: string | null): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(reason);
    };
    const timer = setTimeout(() => settle(null), timeoutMs);
    socket.once('connect', () => settle(null));
    socket.once('error', (err: NodeJS.ErrnoException) =>
      settle(err.code && DOWN_CODES.has(err.code) ? err.code : null),
    );
  });
}

/**
 * Resolves when llmux answers at the live address; throws {@link LlmuxUnavailableError} when it refuses for the whole
 * grace period.
 */
export async function assertLlmuxAnswers(opts?: {
  graceMs?: number;
  retryMs?: number;
  connectTimeoutMs?: number;
  /** Ends the wait: throws its reason. */
  signal?: AbortSignal;
}): Promise<void> {
  const startedAt = Date.now();
  let graceMs = opts?.graceMs ?? RESTART_GRACE_MS;
  for (;;) {
    // Read again on every try: an admin may correct the address meanwhile.
    const { baseUrl } = getLlmuxSettings();
    const reason = await refusal(baseUrl, opts?.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
    if (reason === null) {
      _lastFailure = null;
      return;
    }
    const now = Date.now();
    if (_lastFailure?.baseUrl === baseUrl && now - _lastFailure.atMs < NO_WAIT_AFTER_FAILURE_MS) graceMs = 0;
    if (now - startedAt >= graceMs) {
      _lastFailure = { baseUrl, atMs: now };
      const address = plainAddress(baseUrl);
      logger.error('llmux does not answer; the model call was not made', { baseUrl: address, reason });
      throw new LlmuxUnavailableError(address, reason);
    }
    await sleep(opts?.retryMs ?? RETRY_MS, undefined, { signal: opts?.signal }).catch(() =>
      opts?.signal?.throwIfAborted(),
    );
  }
}

/** Test-only. */
export function resetLlmuxReachableForTests(): void {
  _lastFailure = null;
}
