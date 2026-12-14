/**
 * The settings page 서버 도구 tab's HTTP surface (secret-access WU3, #1339, `.prd/32-secret-access-spec.md` §4.3).
 *
 *   GET    /api/server-tools                          every tool, every server, the grants — no secret value
 *   PUT    /api/server-tools/permission/:tool         { level: 'read' | 'write' | null } — one tool's level
 *   POST   /api/server-tools/permission               make a map where there is none (#1170), catalog defaults
 *   POST   /api/server-tools/grants                   { userId, level, duration } — a server-tools grant
 *   DELETE /api/server-tools/grants/:userId/:level
 *   POST   /api/server-tools/environments/:envId/users { userId, allow } — an environment grant
 *   PUT    /api/server-tools/github-accounts/:name    { token?, repos, approve…/merge… rules, replace? } — a GitHub
 *                                                     account the dev-tools `gh` tool may act as (`account`): the token
 *                                                     to the secret store, the rules to `server-tools.<name>.github`
 *   DELETE /api/server-tools/github-accounts/:name    that section, and the token secret it alone used
 *
 * The same door as the 비밀 tab (`namedAdmin`): an admin signed in with Slack reads; a change also needs admin
 * mode and CSRF. Each store stays the one it is — the levels in `config.json` `server-tools.permission`, the
 * server-tools grants in `mcp-tool-grants.json`, the environment grants in `env-skill-grants.json` — and every
 * change is a line in the audit ledger. Admin-only tools are defined in code (`server-tools-admin/catalog.ts`)
 * and have no level here.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { CONFIG_FILE, DATA_DIR, SECRETS_DIR } from '../env-paths';
import { isEnvironmentId, loadEnvironments } from '../env-users';
import { Logger } from '../logger';
import { MAX_GRANT_DURATION_MS, mcpToolGrantStore, parseDuration } from '../mcp-tool-grant-store';
import {
  deleteSecret,
  listSecrets,
  readSecretForRestore,
  SecretAdminError,
  writeSecret,
} from '../secrets/secret-admin-store';
import { appendSecretAudit, type SecretAuditRecord } from '../secrets/secret-audit';
import { loadServerToolsSection, secretUsages } from '../secrets/secret-usage';
import {
  defaultLevel,
  SERVER_TOOLS_CATALOG,
  type ServerToolEntry,
  type ServerToolSection,
} from '../server-tools-admin/catalog';
import {
  checkAccountName,
  checkRules,
  GithubAccountError,
  githubSection,
  listGithubAccounts,
  readGithubAccount,
  removeGithubAccount,
  sameSecretName,
  setGithubAccount,
  tokenSecretName,
} from '../server-tools-admin/github-accounts';
import {
  createPermissionMap,
  PermissionMapError,
  readPermissionMap,
  setToolLevel,
  type ToolLevel,
} from '../server-tools-admin/permission-map';
import { environmentGrantees, grantEnvironment, revokeEnvironment } from '../user-skill-grants-store';
import { knownUsers, namedAdmin } from './secrets-routes';

const logger = new Logger('ServerToolsRoutes');

/** The MCP server the levels and grants are about. */
const SERVER = 'server-tools';
const PERMISSION_KEY = 'permission';
/** The order a server's sections are shown in. */
const SECTION_ORDER: readonly ServerToolSection[] = ['ssh', 'databases', 'github', 'web', 'cloudflare', 'phone'];

const REFUSAL = {
  read: '서버 도구 권한은 Slack 계정으로 로그인한 관리자만 보고 바꿉니다',
  change: '관리자 모드를 켜야 서버 도구 권한을 바꿀 수 있습니다',
};

type Middleware = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

interface Paths {
  secretsDir: string;
  dataDir: string;
  configFile: string;
}

let _paths: Paths | null = null;

/** Tests: the secret store (for "is it there"), the data directory (ledger) and the config file. */
export function setServerToolsPathsForTests(paths: Paths | null): void {
  _paths = paths;
}

function paths(): Paths {
  return _paths ?? { secretsDir: SECRETS_DIR, dataDir: DATA_DIR, configFile: CONFIG_FILE };
}

function present(entry: Record<string, unknown>, section: ServerToolSection): boolean {
  const value = entry[section];
  return !!value && typeof value === 'object';
}

/** A tool can run on a server that has every section it needs (`list` needs none). */
function runsOn(tool: ServerToolEntry, entry: Record<string, unknown>): boolean {
  return tool.sections.every((s) => present(entry, s));
}

function servers(section: Record<string, unknown> | null, secretsDir: string) {
  if (!section) return [];
  const stored = new Set(listSecrets(secretsDir).map((s) => s.name));
  const usages = secretUsages(section);
  const out = [];
  for (const [name, value] of Object.entries(section)) {
    if (name === PERMISSION_KEY || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    const envUser = isEnvironmentId(entry.envUser) ? entry.envUser : undefined;
    const secrets: Array<{ name: string; path: string; exists: boolean }> = [];
    for (const [secret, where] of usages) {
      for (const use of where) {
        if (use.server === name) secrets.push({ name: secret, path: use.path, exists: stored.has(secret) });
      }
    }
    out.push({
      name,
      ...(envUser ? { envUser } : {}),
      sections: SECTION_ORDER.filter((s) => present(entry, s)),
      tools: SERVER_TOOLS_CATALOG.filter((t) => runsOn(t, entry)).map((t) => t.name),
      secrets,
      environmentUsers: envUser ? environmentGrantees(envUser) : [],
    });
  }
  return out;
}

function toolGrants() {
  return mcpToolGrantStore.listServerGrants(SERVER).map((g) => ({
    userId: g.userId,
    level: g.level,
    expiresAt: g.entry.expiresAt,
    grantedBy: g.entry.grantedBy,
  }));
}

function refuse(reply: FastifyReply, what: string, error: unknown): void {
  if (error instanceof PermissionMapError || error instanceof GithubAccountError || error instanceof SecretAdminError) {
    reply.status(error.statusCode).send({ error: error.message });
    return;
  }
  logger.error(`Error ${what}`, { error: (error as Error)?.name, code: (error as NodeJS.ErrnoException)?.code });
  reply.status(500).send({ error: 'Internal Server Error' });
}

/**
 * The change is made; write it down. A ledger that fails is logged and named in the answer — the change itself
 * stands (a permission rewritten twice would be worse than a missing line).
 */
function audit(record: SecretAuditRecord): boolean {
  try {
    appendSecretAudit(record, paths().dataDir);
    return true;
  } catch (error) {
    logger.error('Server-tools permission changed but the audit ledger could not be written', {
      action: record.action,
      name: record.name,
      code: (error as NodeJS.ErrnoException)?.code,
    });
    return false;
  }
}

const AUDIT_FAILED = '바뀌었지만 감사 기록을 남기지 못했습니다 — 호스트의 데이터 디렉터리를 확인하세요';

function isLevel(value: unknown): value is ToolLevel {
  return value === 'read' || value === 'write';
}

export function registerServerToolsRoutes(
  server: FastifyInstance,
  authMiddleware: Middleware,
  csrfMiddleware?: Middleware,
): void {
  const read = { preHandler: [authMiddleware] };
  const write = { preHandler: [authMiddleware, ...(csrfMiddleware ? [csrfMiddleware] : [])] };

  server.get('/api/server-tools', read, async (request, reply) => {
    if (!namedAdmin(request, reply, false, REFUSAL)) return;
    try {
      const { secretsDir, configFile } = paths();
      const map = readPermissionMap(configFile);
      reply.header('Cache-Control', 'no-store').send({
        permissionMap: map.present ? 'present' : 'missing',
        tools: SERVER_TOOLS_CATALOG.map((t) => ({
          name: t.name,
          summary: t.summary,
          access: t.access,
          sections: t.sections,
          ...(t.optionalSections ? { optionalSections: t.optionalSections } : {}),
          usesSecrets: t.usesSecrets,
          level: t.adminOnly ? null : (map.levels[t.name] ?? null),
          adminOnly: !!t.adminOnly,
        })),
        servers: servers(loadServerToolsSection(configFile), secretsDir),
        githubAccounts: listGithubAccounts(
          loadServerToolsSection(configFile),
          new Set(listSecrets(secretsDir).map((x) => x.name)),
        ),
        toolGrants: toolGrants(),
        users: knownUsers(),
        maxGrant: '4w',
      });
    } catch (error) {
      refuse(reply, 'listing server tools', error);
    }
  });

  server.put<{ Params: { tool: string }; Body: { level?: unknown } }>(
    '/api/server-tools/permission/:tool',
    write,
    async (request, reply) => {
      const actor = namedAdmin(request, reply, true, REFUSAL);
      if (!actor) return;
      const tool = SERVER_TOOLS_CATALOG.find((t) => t.name === request.params.tool);
      if (!tool) {
        reply.status(404).send({ error: '그런 서버 도구가 없습니다' });
        return;
      }
      if (tool.adminOnly) {
        reply.status(400).send({ error: '관리자 전용 도구라 수준을 바꿀 수 없습니다(코드에 정해져 있음)' });
        return;
      }
      const level = (request.body || {}).level;
      if (level !== null && !isLevel(level)) {
        reply.status(400).send({ error: '수준은 read · write · 없음 중 하나입니다' });
        return;
      }
      try {
        const { from, to } = setToolLevel(paths().configFile, tool.name, level);
        const audited = audit({ actor, action: 'tool.level', name: tool.name, from: from ?? 'none', to: to ?? 'none' });
        logger.info('Server-tools level changed from the settings page', { tool: tool.name, from, to, actor });
        reply.send({ ok: true, from, to, ...(audited ? {} : { warning: AUDIT_FAILED }) });
      } catch (error) {
        refuse(reply, 'changing a server-tools level', error);
      }
    },
  );

  server.post('/api/server-tools/permission', write, async (request, reply) => {
    const actor = namedAdmin(request, reply, true, REFUSAL);
    if (!actor) return;
    try {
      const levels = Object.fromEntries(
        SERVER_TOOLS_CATALOG.filter((t) => !t.adminOnly).map((t) => [t.name, defaultLevel(t)]),
      );
      createPermissionMap(paths().configFile, levels);
      const audited = audit({ actor, action: 'tool.map.create', name: PERMISSION_KEY });
      logger.info('Server-tools permission map created from the settings page', { actor });
      reply.send({ ok: true, levels, ...(audited ? {} : { warning: AUDIT_FAILED }) });
    } catch (error) {
      refuse(reply, 'creating the server-tools permission map', error);
    }
  });

  server.post<{ Body: { userId?: unknown; level?: unknown; duration?: unknown } }>(
    '/api/server-tools/grants',
    write,
    async (request, reply) => {
      const actor = namedAdmin(request, reply, true, REFUSAL);
      if (!actor) return;
      const { userId, level, duration } = request.body || {};
      if (typeof userId !== 'string' || !isLevel(level) || typeof duration !== 'string') {
        reply.status(400).send({ error: 'userId, level(read · write), duration이 필요합니다' });
        return;
      }
      const ms = parseDuration(duration);
      if (ms === null || ms > MAX_GRANT_DURATION_MS) {
        reply.status(400).send({ error: '기간은 24h · 7d · 4w 꼴로, 최대 4주입니다' });
        return;
      }
      try {
        if (!knownUsers().some((u) => u.id === userId)) {
          reply.status(400).send({ error: '승인된 사용자가 아닙니다' });
          return;
        }
        const expiresAt = new Date(Date.now() + ms).toISOString();
        mcpToolGrantStore.setGrant(userId, SERVER, level, expiresAt, actor);
        const audited = audit({ actor, action: 'tool.grant.add', name: SERVER, userId, level, expiresAt });
        logger.info('Server-tools grant added from the settings page', { userId, level, expiresAt, actor });
        reply.send({ ok: true, toolGrants: toolGrants(), ...(audited ? {} : { warning: AUDIT_FAILED }) });
      } catch (error) {
        refuse(reply, 'adding a server-tools grant', error);
      }
    },
  );

  server.delete<{ Params: { userId: string; level: string } }>(
    '/api/server-tools/grants/:userId/:level',
    write,
    async (request, reply) => {
      const actor = namedAdmin(request, reply, true, REFUSAL);
      if (!actor) return;
      const { userId, level } = request.params;
      if (!isLevel(level)) {
        reply.status(400).send({ error: '수준은 read · write 중 하나입니다' });
        return;
      }
      try {
        mcpToolGrantStore.revokeGrant(userId, SERVER, level);
        const audited = audit({ actor, action: 'tool.grant.remove', name: SERVER, userId, level });
        logger.info('Server-tools grant revoked from the settings page', { userId, level, actor });
        reply.send({ ok: true, toolGrants: toolGrants(), ...(audited ? {} : { warning: AUDIT_FAILED }) });
      } catch (error) {
        refuse(reply, 'revoking a server-tools grant', error);
      }
    },
  );

  server.post<{ Params: { envId: string }; Body: { userId?: unknown; allow?: unknown } }>(
    '/api/server-tools/environments/:envId/users',
    write,
    async (request, reply) => {
      const actor = namedAdmin(request, reply, true, REFUSAL);
      if (!actor) return;
      const { envId } = request.params;
      const { userId, allow } = request.body || {};
      if (typeof userId !== 'string' || typeof allow !== 'boolean') {
        reply.status(400).send({ error: 'userId와 allow가 필요합니다' });
        return;
      }
      try {
        if (!loadEnvironments(paths().configFile).some((e) => e.id === envId)) {
          reply.status(404).send({ error: '그런 환경이 없습니다' });
          return;
        }
        if (allow && !knownUsers().some((u) => u.id === userId)) {
          reply.status(400).send({ error: '승인된 사용자가 아닙니다' });
          return;
        }
        if (allow) grantEnvironment(envId, userId);
        else revokeEnvironment(envId, userId);
        const audited = audit({ actor, action: allow ? 'env.grant.add' : 'env.grant.remove', name: envId, userId });
        logger.info('Environment grant changed from the settings page', { envId, userId, allow, actor });
        reply.send({
          ok: true,
          environmentUsers: environmentGrantees(envId),
          ...(audited ? {} : { warning: AUDIT_FAILED }),
        });
      } catch (error) {
        refuse(reply, 'changing an environment grant', error);
      }
    },
  );
  server.put<{ Params: { name: string }; Body: Record<string, unknown> }>(
    '/api/server-tools/github-accounts/:name',
    write,
    async (request, reply) => {
      const actor = namedAdmin(request, reply, true, REFUSAL);
      if (!actor) return;
      const body = request.body && typeof request.body === 'object' ? request.body : {};
      const replace = body.replace === true;
      try {
        const name = checkAccountName(request.params.name);
        const rules = checkRules(body);
        const token = typeof body.token === 'string' ? body.token.trim() : undefined;
        if (token !== undefined && token !== '' && !/^[^\s]+$/.test(token)) {
          reply.status(400).send({ error: '토큰은 공백 없는 한 단어입니다' });
          return;
        }
        const { configFile, secretsDir } = paths();
        const current = readGithubAccount(configFile, name);
        if (current.exists && !replace) {
          reply.status(409).send({ error: '같은 이름의 GitHub 계정이 이미 있습니다 — 덮어쓰려면 바꾸기로 보내세요' });
          return;
        }
        // The token: a new one goes to this account's own secret; none keeps the one the section already names.
        let secret: string;
        let wroteSecret: { created: boolean } | undefined;
        /** The value the account's token had before this change: put back if the config write fails (review P1). */
        let previousToken: string | undefined;
        /** Every audit line of this change landed (the token's and the account's). */
        let audited = true;
        if (token) {
          secret = tokenSecretName(name);
          // The account owns the secret only when its section names it exactly; anything else of that name — in any
          // case, one file on a case-insensitive disk — is another server's or hand-made, and never overwritten.
          const owned = current.tokenSecret === secret;
          const clash = listSecrets(secretsDir).find((x) => sameSecretName(x.name, secret));
          if (clash && !owned) {
            reply.status(409).send({ error: `비밀 ${clash.name}이 이미 있습니다 — 비밀 탭에서 확인하세요` });
            return;
          }
          githubSection(name, rules, secret); // the shape, checked before anything is written
          previousToken = clash ? readSecretForRestore(secret, secretsDir) : undefined;
          // Create-only unless owned: a file that appears under another spelling in between is refused (409), not replaced.
          wroteSecret = writeSecret(secret, token, { overwrite: owned }, secretsDir);
          audited = audit({ actor, action: wroteSecret.created ? 'secret.create' : 'secret.overwrite', name: secret });
          if (!audited) logger.warn('GitHub account token written but not audited', { name, secret });
        } else if (current.tokenSecret) {
          secret = current.tokenSecret;
        } else {
          reply.status(400).send({ error: '토큰이 필요합니다 — 이 계정으로 승인 · 머지할 GitHub 토큰' });
          return;
        }
        let created: boolean;
        try {
          ({ created } = setGithubAccount(configFile, name, githubSection(name, rules, secret), { replace }));
        } catch (error) {
          // The config did not change: neither does the token. A new secret is taken back; an overwritten one gets its
          // old value again, so the account keeps acting with the credential its rules were written for.
          if (wroteSecret) {
            try {
              if (wroteSecret.created) {
                deleteSecret(secret, secretsDir);
                audit({ actor, action: 'secret.delete', name: secret });
              } else if (previousToken !== undefined) {
                writeSecret(secret, previousToken, { overwrite: true }, secretsDir);
                audit({ actor, action: 'secret.overwrite', name: secret });
              }
            } catch {
              // Half a change: the config stayed, the token did not. Said as such — the admin fixes it in the 비밀 tab.
              logger.error('A GitHub account token could not be put back after the config write failed', { secret });
              reply.status(500).send({
                error: `설정을 쓰지 못했고 토큰 비밀 ${secret}도 되돌리지 못했습니다 — 비밀 탭에서 확인하세요`,
              });
              return;
            }
          }
          throw error;
        }
        audited = audit({ actor, action: 'github.account.set', name }) && audited;
        logger.info('GitHub account set from the settings page', { name, created, actor });
        reply.send({ ok: true, created, tokenSecret: secret, ...(audited ? {} : { warning: AUDIT_FAILED }) });
      } catch (error) {
        refuse(reply, 'setting a GitHub account', error);
      }
    },
  );

  server.delete<{ Params: { name: string } }>(
    '/api/server-tools/github-accounts/:name',
    write,
    async (request, reply) => {
      const actor = namedAdmin(request, reply, true, REFUSAL);
      if (!actor) return;
      try {
        const name = checkAccountName(request.params.name);
        const { configFile, secretsDir } = paths();
        const { tokenSecret, section } = removeGithubAccount(configFile, name);
        // The token goes with the account only when it is this account's own and nothing else names it.
        let tokenRemoved = false;
        let tokenLeft: string | undefined;
        let secretAudited = true;
        const usedElsewhere = [...secretUsages(section).keys()].some((n) => sameSecretName(n, tokenSecret ?? ''));
        if (tokenSecret === tokenSecretName(name) && !usedElsewhere) {
          try {
            deleteSecret(tokenSecret, secretsDir);
            tokenRemoved = true;
            secretAudited = audit({ actor, action: 'secret.delete', name: tokenSecret });
          } catch (error) {
            // The account is already gone from the config: its removal stands, and the token left behind is named so
            // the admin deletes it in the 비밀 tab (a new account of this name would refuse to take it over).
            if (!(error instanceof SecretAdminError && error.statusCode === 404)) {
              logger.error('GitHub account removed but its token secret could not be deleted', { secret: tokenSecret });
              tokenLeft = tokenSecret;
            }
          }
        }
        const audited = audit({ actor, action: 'github.account.remove', name });
        logger.info('GitHub account removed from the settings page', { name, tokenRemoved, actor });
        const warnings = [
          ...(audited && secretAudited ? [] : [AUDIT_FAILED]),
          ...(tokenLeft ? [`토큰 비밀 ${tokenLeft}을 지우지 못했습니다 — 비밀 탭에서 지우세요`] : []),
        ];
        reply.send({ ok: true, tokenRemoved, ...(warnings.length > 0 ? { warning: warnings.join(' · ') } : {}) });
      } catch (error) {
        refuse(reply, 'removing a GitHub account', error);
      }
    },
  );
}
