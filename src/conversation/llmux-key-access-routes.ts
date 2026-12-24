/**
 * The settings page "Claude Code 키" tab's HTTP surface: who may take their llmux client key out of soma-work with
 * `key` / `key rotate` (Claude Code / Codex on their own machine). Off for everyone — admins included — until an
 * admin turns it on here. Their soma-work work keeps its own per-user key (and per-user metering) either way.
 *
 *   GET  /api/settings/llmux-keys                          → { users: [LlmuxKeyAccessRow], bulkRotation }
 *   PUT  /api/settings/llmux-keys/:userId                  { access: boolean } → { user, rotation }
 *   GET  /api/settings/llmux-keys/unheld                   → { keys: [{ id, name, rotatedAtMs? }] }
 *   POST /api/settings/llmux-keys/unheld/:keyId/rotate     → { ok, result: 'rotated' } (409 refused, 502 failed/unconfirmed)
 *
 * Turning a person off who was on rotates the key soma-work holds for them (`retireHeldTenantKey` —
 * llmux accepts the key from any machine): the secret they took stops
 * working, and their soma-work work goes on with the new one, which nobody is sent. `rotation` says what happened:
 * `rotated`, `revoked` (an admin revoked the key in llmux; it stays revoked), `failed` (llmux refused or could not be
 * reached — the old key still works) or `none` (no key held at the current llmux). A `failed` rotation is remembered
 * (`revokePending` on the row): switching the person off again retries it, and turning them on clears it.
 *
 * `bulkRotation` is the 2026-12-03 one-time pass that rotated everyone's key (`deploy/rotate-llmux-tenant-keys-once.ts`)
 * as its marker records it — who was rotated, who failed, which llmux keys it left alone — or `null` before it ran.
 *
 * `unheld` is every live, non-admin llmux key this soma-work does not hold — hand-issued keys, another bot's tenants, a
 * service's key — which the one-time pass leaves alone. An admin rotates them one at a time (`rotateUnheldTenantKey`):
 * llmux keeps the id and issues a new secret that goes to nobody, so whoever holds the key stops being able to use it.
 *
 * Only an admin signed in with Slack reads it; a change needs admin mode and CSRF (`namedAdmin`). Only accepted users
 * (the picker's list) can be changed — a write never creates a user record.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isAdminUser } from '../admin-utils';
import {
  describeTenantKey,
  listUnheldTenantKeys,
  type RetireHeldTenantKeyResult,
  retireHeldTenantKey,
  rotateUnheldTenantKey,
  type TenantKeyDescription,
} from '../auth/llmux-tenant-keys';
import {
  isLlmuxTenantKeysRotationMarkerUnreadable,
  readLlmuxTenantKeysRotationMarker,
} from '../deploy/rotate-llmux-tenant-keys-once';
import { DATA_DIR } from '../env-paths';
import { Logger } from '../logger';
import { userSettingsStore } from '../user-settings-store';
import { knownUsers, namedAdmin } from './secrets-routes';

type Middleware = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

const logger = new Logger('LlmuxKeyAccessRoutes');

const REFUSAL = {
  read: 'Claude Code 키 권한은 Slack 계정으로 로그인한 관리자만 보고 바꿉니다',
  change: '관리자 모드를 켜야 Claude Code 키 권한을 바꿀 수 있습니다',
};

/** What happened to the person's key when the change was saved. */
export type KeyAccessRotation = RetireHeldTenantKeyResult;

export interface LlmuxKeyAccessRow {
  id: string;
  name: string;
  admin: boolean;
  /** May `key` / `key rotate` hand them their key. */
  access: boolean;
  /** Switched off, but the key they may have taken could not be rotated yet — the old key still works. */
  revokePending: boolean;
  /** The key soma-work holds for them on the current llmux (non-secret metadata), `null` when none. */
  key: { id: string; issuedAtMs: number; rotatedAtMs?: number } | null;
  /** The bot's key file cannot be read: `key: null` is then "unknown", not "none". */
  keyUnreadable?: true;
}

/** The store the switch reads and writes (the user settings store; a test double in tests). */
export interface LlmuxKeyAccessStore {
  getLlmuxKeyAccess(userId: string): boolean;
  setLlmuxKeyAccess(userId: string, allowed: boolean): void;
  getLlmuxKeyRevokePending(userId: string): boolean;
  setLlmuxKeyRevokePending(userId: string, pending: boolean): void;
  getUserSettings(userId: string): { slackName?: string; email?: string } | undefined;
}

let _store: LlmuxKeyAccessStore | null = null;

/** Tests: the store behind the switch (`null` = the user settings store). */
export function setLlmuxKeyAccessStoreForTests(store: LlmuxKeyAccessStore | null): void {
  _store = store;
}

function store(): LlmuxKeyAccessStore {
  return _store ?? userSettingsStore;
}

function rowOf(id: string, name: string): LlmuxKeyAccessRow {
  let held: TenantKeyDescription | null = null;
  let keyUnreadable = false;
  try {
    held = describeTenantKey(id);
  } catch {
    keyUnreadable = true; // the store logged why
  }
  return {
    id,
    name,
    admin: isAdminUser(id),
    access: store().getLlmuxKeyAccess(id),
    revokePending: store().getLlmuxKeyRevokePending(id),
    key: held
      ? {
          id: held.id,
          issuedAtMs: held.issuedAtMs,
          ...(held.rotatedAtMs !== undefined ? { rotatedAtMs: held.rotatedAtMs } : {}),
        }
      : null,
    ...(keyUnreadable ? { keyUnreadable: true as const } : {}),
  };
}

/** Kill the key a person took with them: rotate the one soma-work holds (and keeps using). Never throws. */
async function rotateHeldKey(userId: string): Promise<KeyAccessRotation> {
  const settings = store().getUserSettings(userId);
  return retireHeldTenantKey(userId, { name: settings?.slackName, email: settings?.email });
}

export function registerLlmuxKeyAccessRoutes(
  server: FastifyInstance,
  authMiddleware: Middleware,
  csrfMiddleware?: Middleware,
): void {
  const read = { preHandler: [authMiddleware] };
  const write = { preHandler: [authMiddleware, ...(csrfMiddleware ? [csrfMiddleware] : [])] };

  server.get('/api/settings/llmux-keys', read, async (request, reply) => {
    if (!namedAdmin(request, reply, false, REFUSAL)) return;
    reply.header('Cache-Control', 'no-store').send({
      users: knownUsers().map((u) => rowOf(u.id, u.name)),
      bulkRotation: readLlmuxTenantKeysRotationMarker(DATA_DIR),
      bulkRotationUnreadable: isLlmuxTenantKeysRotationMarkerUnreadable(DATA_DIR),
    });
  });

  server.put<{ Params: { userId: string }; Body: { access?: unknown } }>(
    '/api/settings/llmux-keys/:userId',
    write,
    async (request, reply) => {
      const admin = namedAdmin(request, reply, true, REFUSAL);
      if (!admin) return;
      const userId = String(request.params.userId || '').trim();
      const known = knownUsers().find((u) => u.id === userId);
      if (!known) {
        reply.status(404).send({ error: '그런 사용자가 없습니다' });
        return;
      }
      const access = request.body?.access;
      if (typeof access !== 'boolean') {
        reply.status(400).send({ error: 'access는 true 또는 false입니다' });
        return;
      }
      const was = store().getLlmuxKeyAccess(userId);
      const pending = store().getLlmuxKeyRevokePending(userId);
      try {
        // Off is saved first: from here `key` refuses, before the rotation below kills what they hold.
        store().setLlmuxKeyAccess(userId, access);
      } catch (error) {
        reply.status(500).send({ error: (error as Error)?.message ?? 'Claude Code 키 권한을 저장하지 못했습니다' });
        return;
      }
      let rotation: KeyAccessRotation = 'none';
      try {
        if (!access && (was || pending)) {
          // Pending is saved before the rotation: a restart mid-rotation still shows the retry.
          store().setLlmuxKeyRevokePending(userId, true);
          rotation = await rotateHeldKey(userId);
          // A failure stays pending (retry by switching off again) — unless an admin turned them on meanwhile.
          store().setLlmuxKeyRevokePending(userId, rotation === 'failed' && !store().getLlmuxKeyAccess(userId));
        } else if (access && pending) {
          // On again: they may take the current key with `key` anyway, so there is nothing left to revoke.
          store().setLlmuxKeyRevokePending(userId, false);
        }
      } catch (error) {
        logger.warn('llmux key revoke state not saved', { userId, error: (error as Error)?.message });
      }
      logger.info('llmux key access changed', { userId, access, rotation, by: admin });
      reply.send({ ok: true, user: rowOf(userId, known.name), rotation });
    },
  );

  server.get('/api/settings/llmux-keys/unheld', read, async (request, reply) => {
    if (!namedAdmin(request, reply, false, REFUSAL)) return;
    reply.header('Cache-Control', 'no-store');
    const listed = await listUnheldTenantKeys();
    if (!listed.ok) {
      logger.warn('llmux keys soma-work does not hold: listing failed', { reason: listed.reason });
      reply.status(502).send({
        error:
          'llmux 키 목록을 만들지 못했습니다 — llmux가 떠 있는지, 봇의 키 파일을 읽을 수 있는지 확인하고 다시 시도하세요',
      });
      return;
    }
    reply.send({ keys: listed.keys });
  });

  server.post<{ Params: { keyId: string } }>(
    '/api/settings/llmux-keys/unheld/:keyId/rotate',
    write,
    async (request, reply) => {
      const admin = namedAdmin(request, reply, true, REFUSAL);
      if (!admin) return;
      const keyId = String(request.params.keyId || '').trim();
      const result = await rotateUnheldTenantKey(keyId);
      logger.info('llmux key soma-work does not hold: rotation', { keyId, result, by: admin });
      if (result === 'refused') {
        reply.status(409).send({
          error:
            '이 soma-work가 가지지 않은 살아 있는 llmux 키가 아닙니다(이미 가졌거나, 관리자 키거나, 폐기됐거나, 없음) — 목록을 새로 고치세요',
        });
        return;
      }
      if (result === 'unconfirmed') {
        reply.status(502).send({
          error:
            'llmux가 답하지 않아 교체됐는지 확인하지 못했습니다 — 이미 교체됐을 수 있습니다. 다시 교체해도 됩니다(새 키는 아무에게도 가지 않습니다)',
        });
        return;
      }
      if (result === 'failed') {
        reply
          .status(502)
          .send({ error: 'llmux가 키를 교체하지 않았습니다 — 이전 키가 아직 쓰입니다. 다시 시도하세요' });
        return;
      }
      reply.send({ ok: true, result });
    },
  );
}
