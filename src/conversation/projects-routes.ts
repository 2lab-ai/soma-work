/**
 * The project pages and what they read and write.
 *
 *   GET    /dashboard/projects · /dashboard/projects/:id     the pages (static shells)
 *   GET    /api/projects                                     the signed-in user's projects
 *   POST   /api/projects                   { name, goal?, instructions?, channelId?, repo?, model?, effort? }
 *   GET    /api/projects/:id                                 the project, its tasks, and the list beside it
 *   PATCH  /api/projects/:id               { rev, patch }    409 with the latest when it changed meanwhile
 *   GET    /api/projects/:id/earlier                         the goal and instructions before each change
 *   POST   /api/projects/:id/archive       { archived }
 *   DELETE /api/projects/:id               { name }          its name typed again
 *   POST   /api/projects/:id/tasks         { sessionKey }    프로젝트에 넣기: a task that runs already
 *   GET    /api/projects/:id/memory
 *   POST   /api/projects/:id/memory        { kind, title, body }
 *   GET    /api/projects/:id/memory/:item                    one item with its earlier versions
 *   PATCH  /api/projects/:id/memory/:item  { rev, kind?, title?, body? } or { rev, pinned }
 *   DELETE /api/projects/:id/memory/:item  { rev }
 *   POST   /api/projects/:id/memory/:item/restore   { rev, version }
 *   POST   /api/projects/:id/proposals/:proposal    { accept, rev }
 *   WS     /ws/projects[?id=]                                the same JSON as the GET, sent when it changes
 *
 * A project is there for the person who made it alone, signed in with Slack, with `projects` on. Everyone else, an
 * admin too, gets the same 404 as for an id that never was (`ownProject`). New tasks and commands go through the
 * dashboard's own routes (`POST /api/dashboard/new-task` with `projectId`, `/session/:key/command`).
 */

import { isDeepStrictEqual } from 'node:util';
import type { ItemKind, MemoryItem, MemoryView, Proposal, Refusal } from '@soma/process-shared/projects/memory.js';
import {
  CORE_MEMORY_LIMIT,
  coreMemoryLine,
  ITEM_BODY_MAX,
  ITEM_TITLE_MAX,
} from '@soma/process-shared/projects/memory.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Logger } from '../logger';
import { NO_PROJECT_TEXT, ownProject, projectsOn } from '../projects/access';
import { type ProjectBoard, projectBoard } from '../projects/board';
import { archiveProject, deleteProject, sessionKeyOfTask } from '../projects/lifecycle';
import { putIntoProject } from '../projects/task';
import { ARCHIVED_TEXT, type Project, type ProjectPatch, type ProjectRefusal, projectVault } from '../projects/vault';
import {
  broadcastSingleSessionUpdate,
  liveCardOf,
  onBoardChange,
  signedInUserId,
  stripSelfInstancePrefix,
  wsAuthDeadline,
} from './dashboard';
import { sameOrigin } from './dictation-routes';
import { renderNoProjectPage, renderProjectPage, renderProjectsPage } from './projects-page';

const logger = new Logger('ProjectsRoutes');

type Middleware = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

const PATCH_KEYS = ['name', 'goal', 'instructions', 'channelId', 'repo', 'model', 'effort'] as const;
const MAX_SOCKETS = 100;
/** The pages hear of a change at most this often. */
const PUSH_MS = 1_000;

// ── What the pages read ──────────────────────────────────────────────────────────────────────────────────────────

const boardOf = (project: Project): ProjectBoard =>
  projectBoard(project, (taskId) => {
    const key = sessionKeyOfTask(taskId);
    const live = key ? liveCardOf(key) : undefined;
    return key && live ? { key, ...live } : undefined;
  });

const activityOf = (project: Project, board: ProjectBoard) =>
  Math.max(project.updatedAt, board.tasks[0]?.lastActivityAt ?? 0);

/** The person's projects, the last used first; `known` is a board that was made already. */
function listOf(userId: string, known?: { id: string; board: ProjectBoard }) {
  return projectVault()
    .ofOwner(userId)
    .map((project) => {
      const board = known?.id === project.id ? known.board : boardOf(project);
      return {
        id: project.id,
        name: project.name,
        goal: project.goal,
        status: project.status,
        counts: board.counts,
        costUsd: board.costUsd,
        lastActivityAt: activityOf(project, board),
      };
    })
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

const listView = (userId: string) => ({ projects: listOf(userId) });

function projectJson(project: Project) {
  const { earlier: _earlier, ...rest } = project;
  return rest;
}

/** The memory's revision, for the page to know when to read it again; null while its file cannot be read. */
function memoryRevOf(projectId: string): number | null {
  try {
    return projectVault().memory(projectId).view().rev;
  } catch {
    return null;
  }
}

function projectView(project: Project) {
  const board = boardOf(project);
  return {
    project: projectJson(project),
    ...board,
    lastActivityAt: activityOf(project, board),
    memoryRev: memoryRevOf(project.id),
    /** The list beside the project. */
    projects: listOf(project.ownerId, { id: project.id, board }),
  };
}

function itemJson(item: MemoryItem) {
  const { earlier, ...rest } = item;
  return {
    ...rest,
    /** What it takes of the memory's limit: its line there and the line break. */
    chars: coreMemoryLine(item).length + 1,
    earlier: earlier.map(({ rev, at, title, deleted }) => ({ rev, at, title, ...(deleted ? { deleted } : {}) })),
  };
}

function memoryJson(view: MemoryView) {
  return { ...view, items: view.items.map(itemJson), deleted: view.deleted.map(itemJson) };
}

// ── Refusals ─────────────────────────────────────────────────────────────────────────────────────────────────────

const STATUS = { conflict: 409, archived: 409, missing: 404, gone: 404 } as const;
const statusOf = (reason: string): number => STATUS[reason as keyof typeof STATUS] ?? 400;

const MEMORY_REFUSAL: Record<Refusal['reason'], string> = {
  conflict: '다른 곳에서 먼저 바뀌었습니다',
  missing: '메모리 항목을 찾을 수 없습니다',
  invalid: `제목(${ITEM_TITLE_MAX}자까지)을 쓰고 내용은 ${ITEM_BODY_MAX}자까지 써 주세요`,
  'over-limit': `결정과 사실 제목을 합쳐 ${CORE_MEMORY_LIMIT}자를 넘어 저장하지 않았습니다. 항목을 합치거나 줄이거나 지운 뒤 다시 저장해 주세요`,
  protected: '직접 고칠 수 없는 항목입니다',
  archived: ARCHIVED_TEXT,
  gone: NO_PROJECT_TEXT,
};

const FAILED_TEXT = '프로젝트 파일을 읽거나 쓰지 못했습니다. 관리자에게 봇 로그 확인을 요청해 주세요';
const NOTHING_TEXT = '바꿀 내용이 없습니다';

function refuseMemory(reply: FastifyReply, refusal: Refusal): void {
  reply.status(statusOf(refusal.reason)).send({
    error: MEMORY_REFUSAL[refusal.reason],
    reason: refusal.reason,
    ...(refusal.item ? { item: itemJson(refusal.item) } : {}),
    ...(refusal.usage ? { usage: refusal.usage } : {}),
  });
}

function refuseProject(reply: FastifyReply, refusal: ProjectRefusal): void {
  reply.status(statusOf(refusal.reason)).send({
    error: refusal.message,
    reason: refusal.reason,
    ...(refusal.project ? { project: projectJson(refusal.project) } : {}),
  });
}

/** The revision the page had read; without one no write is taken as up to date. */
const revOf = (body: { rev?: unknown } | null | undefined) => (typeof body?.rev === 'number' ? body.rev : -1);

/** The body's project fields; the vault checks their values. */
function patchOf(body: unknown): ProjectPatch {
  const given = (body ?? {}) as Record<string, unknown>;
  return Object.fromEntries(PATCH_KEYS.flatMap((key) => (given[key] === undefined ? [] : [[key, given[key]]])));
}

/**
 * What the accepted proposal makes of the goal or the instructions. The text is saved before the proposal is settled:
 * a proposal whose words are at the end already was only half answered, and they are not added again.
 */
function proposedText(now: string, proposal: Proposal): string {
  if (proposal.action !== 'append') return proposal.text;
  return `\n\n${now}`.endsWith(`\n\n${proposal.text}`) ? now : [now, proposal.text].filter(Boolean).join('\n\n');
}

/** What a route under a project may be sent; each one checks the fields it reads. */
interface OnProject {
  Params: { id: string; item: string; proposal: string };
  Body: Partial<
    Record<'rev' | 'patch' | 'archived' | 'sessionKey' | 'pinned' | 'version' | 'accept', unknown> & {
      // The memory checks these itself: a value of another type is refused as invalid.
      name: string;
      kind: ItemKind;
      title: string;
      body: string;
    }
  > | null;
}

export function registerProjectsRoutes(
  server: FastifyInstance,
  authMiddleware: Middleware,
  csrfMiddleware?: Middleware,
): void {
  const read = { preHandler: [authMiddleware] };
  const write = { preHandler: [authMiddleware, ...(csrfMiddleware ? [csrfMiddleware] : [])] };

  const page = (reply: FastifyReply, html: string, status = 200) =>
    reply.status(status).header('Cache-Control', 'no-store').type('text/html; charset=utf-8').send(html);

  /** An answer whatever happens: a file that cannot be read or written is told as that, without its path. */
  const answered =
    (run: (request: FastifyRequest<OnProject>, reply: FastifyReply, userId: string | undefined) => void) =>
    async (request: FastifyRequest<OnProject>, reply: FastifyReply): Promise<void> => {
      try {
        run(request, reply, signedInUserId(request));
      } catch (error) {
        logger.error('A project request failed', {
          projectId: request.params.id,
          url: request.routeOptions?.url,
          error,
        });
        reply.status(500).send({ error: FAILED_TEXT });
      }
    };

  /** Every route under a project: its owner's request, and the project as it stands. */
  const onProject = (
    run: (project: Project, request: FastifyRequest<OnProject>, reply: FastifyReply, userId: string) => void,
  ) =>
    answered((request, reply, userId) => {
      const project = ownProject(userId, request.params.id);
      if (!userId || !project) return void reply.status(404).send({ error: NO_PROJECT_TEXT });
      try {
        run(project, request, reply, userId);
      } finally {
        if (request.method !== 'GET') changed();
      }
    });

  server.get<OnProject>(
    '/dashboard/projects',
    read,
    answered((_request, reply, userId) => {
      if (projectsOn(userId)) page(reply, renderProjectsPage());
      else page(reply, renderNoProjectPage(), 404);
    }),
  );
  server.get<OnProject>(
    '/dashboard/projects/:id',
    read,
    answered((request, reply, userId) => {
      if (ownProject(userId, request.params.id)) page(reply, renderProjectPage());
      else page(reply, renderNoProjectPage(), 404);
    }),
  );

  // ── Projects ──

  server.get<OnProject>(
    '/api/projects',
    read,
    answered((_request, reply, userId) => {
      if (!projectsOn(userId)) return void reply.status(404).send({ error: NO_PROJECT_TEXT });
      reply.send(listView(userId));
    }),
  );

  server.post<OnProject>(
    '/api/projects',
    write,
    answered((request, reply, userId) => {
      if (!projectsOn(userId)) return void reply.status(404).send({ error: NO_PROJECT_TEXT });
      const made = projectVault().create(userId, patchOf(request.body));
      if (!made.ok) return refuseProject(reply, made);
      changed();
      reply.send({ ok: true, project: projectJson(made.project), redacted: made.redacted });
    }),
  );

  server.get<OnProject>(
    '/api/projects/:id',
    read,
    onProject((project, _request, reply) => {
      reply.send(projectView(project));
    }),
  );

  server.patch<OnProject>(
    '/api/projects/:id',
    write,
    onProject((project, request, reply) => {
      const patch = patchOf(request.body?.patch);
      if (!Object.keys(patch).length) return void reply.status(400).send({ error: NOTHING_TEXT });
      const saved = projectVault().update(project.id, revOf(request.body), patch);
      if (!saved.ok) return refuseProject(reply, saved);
      reply.send({ ok: true, project: projectJson(saved.project), redacted: saved.redacted });
    }),
  );

  server.get<OnProject>(
    '/api/projects/:id/earlier',
    read,
    onProject((project, _request, reply) => {
      reply.send({ earlier: [...project.earlier].reverse() });
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/archive',
    write,
    onProject((project, request, reply) => {
      if (request.body?.archived !== true && request.body?.archived !== false) {
        return void reply.status(400).send({ error: 'archived must be a boolean' });
      }
      const { result, notStopped } = request.body.archived
        ? archiveProject(project.id)
        : { result: projectVault().setArchived(project.id, false), notStopped: 0 };
      if (!result.ok) return refuseProject(reply, result);
      reply.send({ ok: true, project: projectJson(result.project), notStopped });
    }),
  );

  server.delete<OnProject>(
    '/api/projects/:id',
    write,
    onProject((project, request, reply) => {
      if (request.body?.name !== project.name) {
        return void reply.status(400).send({ error: '프로젝트 이름이 다릅니다. 이름을 그대로 써야 삭제합니다' });
      }
      const { notStopped } = deleteProject(project.id);
      logger.info('A project was deleted by its owner', { projectId: project.id });
      reply.send({ ok: true, notStopped });
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/tasks',
    write,
    onProject((project, request, reply, userId) => {
      const wireKey = request.body?.sessionKey;
      const key = typeof wireKey === 'string' ? stripSelfInstancePrefix(wireKey) : null;
      const live = key ? liveCardOf(key) : undefined;
      if (!key || !live || live.session.ownerId !== userId) {
        return void reply.status(404).send({ error: '작업을 찾을 수 없습니다' });
      }
      const put = putIntoProject(live.session, key, project.id, userId);
      if (!put.ok) return void reply.status(put.status).send({ error: put.message });
      broadcastSingleSessionUpdate(key);
      reply.send({ ok: true });
    }),
  );

  // ── Memory ──

  const memoryOf = (project: Project) => projectVault().memory(project.id);

  server.get<OnProject>(
    '/api/projects/:id/memory',
    read,
    onProject((project, _request, reply) => {
      reply.send(memoryJson(memoryOf(project).view()));
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/memory',
    write,
    onProject((project, request, reply, userId) => {
      const { kind, title, body } = request.body ?? {};
      const saved = memoryOf(project).add({ type: 'user', userId }, { kind, title, body });
      if (!saved.ok) return refuseMemory(reply, saved);
      reply.send({ ok: true, item: itemJson(saved.item), usage: saved.usage, redacted: saved.redacted });
    }),
  );

  server.get<OnProject>(
    '/api/projects/:id/memory/:item',
    read,
    onProject((project, request, reply) => {
      const { items, deleted } = memoryOf(project).view();
      const item = [...items, ...deleted].find(({ id }) => id === request.params.item);
      if (!item) return void reply.status(404).send({ error: MEMORY_REFUSAL.missing });
      reply.send({ item });
    }),
  );

  server.patch<OnProject>(
    '/api/projects/:id/memory/:item',
    write,
    onProject((project, request, reply, userId) => {
      const { kind, title, body, pinned } = request.body ?? {};
      const memory = memoryOf(project);
      const rev = revOf(request.body);
      // An edit that says nothing would still make the owner its author.
      if (typeof pinned !== 'boolean' && [kind, title, body].every((given) => given == null)) {
        return void reply.status(400).send({ error: NOTHING_TEXT });
      }
      const saved =
        typeof pinned === 'boolean'
          ? memory.pin(request.params.item, rev, pinned)
          : memory.edit({ type: 'user', userId }, request.params.item, rev, { kind, title, body });
      if (!saved.ok) return refuseMemory(reply, saved);
      reply.send({ ok: true, item: itemJson(saved.item), usage: saved.usage, redacted: saved.redacted });
    }),
  );

  server.delete<OnProject>(
    '/api/projects/:id/memory/:item',
    write,
    onProject((project, request, reply, userId) => {
      const saved = memoryOf(project).remove({ type: 'user', userId }, request.params.item, revOf(request.body));
      if (!saved.ok) return refuseMemory(reply, saved);
      reply.send({ ok: true, item: itemJson(saved.item), usage: saved.usage });
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/memory/:item/restore',
    write,
    onProject((project, request, reply) => {
      const version = request.body?.version;
      const saved = memoryOf(project).restore(
        request.params.item,
        revOf(request.body),
        typeof version === 'number' ? version : -1,
      );
      if (!saved.ok) return refuseMemory(reply, saved);
      reply.send({ ok: true, item: itemJson(saved.item), usage: saved.usage });
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/proposals/:proposal',
    write,
    onProject((project, request, reply, userId) => {
      const memory = memoryOf(project);
      const proposal = memory.view().proposals.find(({ id }) => id === request.params.proposal);
      if (!proposal) return void reply.status(404).send({ error: '이미 답했거나 없어진 제안입니다' });
      if (request.body?.accept === true) {
        if (typeof proposal.target === 'string') {
          const saved = projectVault().update(project.id, revOf(request.body), {
            [proposal.target]: proposedText(project[proposal.target], proposal),
          });
          if (!saved.ok) return refuseProject(reply, saved);
          memory.settleProposal(proposal.id);
        } else {
          const saved = memory.accept(proposal.id, revOf(request.body), userId);
          if (!saved.ok) return refuseMemory(reply, saved);
        }
      } else if (!memory.settleProposal(proposal.id)) {
        return void reply.status(409).send({ error: ARCHIVED_TEXT });
      }
      reply.send({ ok: true });
    }),
  );

  // ── Live updates ──

  interface Watcher {
    userId: string;
    projectId?: string;
    last: unknown;
    send(message: object): void;
    close(code: number, reason: string): void;
  }
  const watchers = new Set<Watcher>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** Tell a page what it shows, when that changed; a project that is no longer there closes its page's socket. */
  function push(watcher: Watcher): void {
    let view: object | undefined;
    if (watcher.projectId === undefined) view = projectsOn(watcher.userId) ? listView(watcher.userId) : undefined;
    else {
      const project = ownProject(watcher.userId, watcher.projectId);
      view = project && projectView(project);
    }
    if (!view) {
      watcher.send({ type: 'gone' });
      watcher.close(1008, 'gone');
      return;
    }
    if (isDeepStrictEqual(view, watcher.last)) return;
    watcher.last = view;
    watcher.send({ type: 'view', view });
  }

  function changed(): void {
    if (timer || !watchers.size) return;
    timer = setTimeout(() => {
      timer = undefined;
      for (const watcher of watchers) {
        try {
          push(watcher);
        } catch (error) {
          logger.error('A project page was not told of a change', { projectId: watcher.projectId, error });
        }
      }
    }, PUSH_MS);
    timer.unref();
  }
  const unhear = onBoardChange(changed);
  server.addHook('onClose', async () => {
    unhear();
    clearTimeout(timer);
  });

  // Registered only where @fastify/websocket is (dashboard.ts registers it); the pages read again every minute anyway.
  if (typeof (server as unknown as { injectWS?: unknown }).injectWS !== 'function') return;

  server.get(
    '/ws/projects',
    { websocket: true, preHandler: [authMiddleware] } as never,
    // biome-ignore lint/suspicious/noExplicitAny: the socket of @fastify/websocket, registered in dashboard.ts
    ((socket: any, request: any) => {
      const userId = signedInUserId(request);
      const until = wsAuthDeadline(request?.authContext?.mode, request?.headers?.cookie);
      if (!userId || !sameOrigin(request?.headers ?? {})) return socket.close(1008, 'refused');
      if (watchers.size >= MAX_SOCKETS) return socket.close(1013, 'busy');
      const projectId = request?.query?.id;
      const watcher: Watcher = {
        userId,
        ...(projectId === undefined ? {} : { projectId: String(projectId) }),
        last: undefined,
        send: (message) => {
          try {
            socket.send(JSON.stringify(message));
          } catch {
            /* closed */
          }
        },
        close: (code, reason) => {
          watchers.delete(watcher);
          clearTimeout(expiry);
          try {
            socket.close(code, reason);
          } catch {
            /* closed */
          }
        },
      };
      // A sign-in outlasts a timer's longest wait only with a very long session: the page then reconnects.
      const expiry =
        until === undefined
          ? undefined
          : setTimeout(
              () => watcher.close(4401, 'Sign-in expired'),
              Math.min(Math.max(until - Date.now(), 0), 2 ** 31 - 1),
            );
      expiry?.unref();
      watchers.add(watcher);
      socket.on('close', () => {
        watchers.delete(watcher);
        clearTimeout(expiry);
      });
      socket.on('error', () => watcher.close(1011, 'error'));
      try {
        push(watcher);
      } catch (error) {
        logger.error('A project page’s first view failed', { projectId: watcher.projectId, error });
      }
    }) as never,
  );
}
