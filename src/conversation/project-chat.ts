/**
 * A project's chat as its page reads and writes it (.prd/50). Who may write without asking, and what waits for the
 * project's owner, is `ProjectVault.mayInstruct`'s to say; what each viewer sees of the chat, `seesPost`'s.
 *
 *   GET    /api/projects/:id/chat[?before=<post>]     the chat, or the posts before one
 *   POST   /api/projects/:id/chat                     { requestId, text, attachments? }   say something
 *   POST   /api/projects/:id/chat/stop                { turn }   stop that reply, while it is being written
 *   POST   /api/projects/:id/chat/posts/:post/again   answer one's own post whose answer failed
 *   POST   /api/projects/:id/chat/suggestions/:suggestion   start what the project suggests
 *   GET    /api/projects/:id/chat/files/:file         a file someone attached
 *
 * Over the page's socket (projects-routes.ts) it comes as `{ type: 'chat', chat }`, and the reply that is being written
 * as `{ type: 'reply', reply }`.
 */

import { t } from '@soma/common/i18n';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ProjectViewer, SeenProject } from '../projects/access';
import { newTaskRefusal } from '../projects/access';
import { byNumber, type ProjectTaskView } from '../projects/board';
import { seesPost, seesTask } from '../projects/chat/access';
import { getProjectChats } from '../projects/chat/active';
import { POST_ASKS_MS } from '../projects/chat/approvals';
import type { ProjectChats } from '../projects/chat/service';
import { type ChatPost, type ChatTaskRef, permissionsAsked } from '../projects/chat/store';
import { type Project, projectVault } from '../projects/vault';
import { adminModeOpts, ownerNameOf } from './dashboard';
import { NEW_TASK_BODY_LIMIT, NEW_TASK_LIMITS, parseAttachments } from './new-task';
import { isRequestId } from './once-per-request';
import { type BoardOf, boardsOnce } from './project-views';
import type { OnProject, RunOnProject } from './projects-routes';

/** The door every route under a project has (projects-routes.ts). */
type OnProjectRoute = (
  need: 'see',
  run: RunOnProject,
) => (request: FastifyRequest<OnProject>, reply: FastifyReply) => Promise<void>;

/** How many posts the page gets at once. */
const PAGE = 60;

interface Seeing {
  viewer: ProjectViewer;
  project: Project;
  tasks: ReadonlyMap<string, ProjectTaskView>;
  /** Whether a task waits for this very permission now. */
  stillWaits: ProjectChats['stillWaits'];
}

function seeing(chats: ProjectChats, viewer: ProjectViewer, project: Project, boardOf: BoardOf): Seeing {
  const stillWaits: Seeing['stillWaits'] = (taskId, id) => chats.stillWaits(taskId, id);
  return { viewer, project, tasks: byNumber(boardOf(project)), stillWaits };
}

/** A task under a post, for someone who may see it. One without a number is known by its thread. */
function refSeen({ viewer, project, tasks }: Seeing, ref: Pick<ChatTaskRef, 'taskId' | 'threadKey'>): boolean {
  const task = tasks.get(ref.taskId ?? ref.threadKey ?? '');
  return !!task && seesTask(viewer, project, task);
}

/** `old`: of an older file. It is only read there: nobody asks it again or starts its suggestions. */
function postJson(see: Seeing, post: ChatPost, old: boolean) {
  const { userId, state, error, files, cut, answers } = post;
  const tasks = post.tasks?.filter((ref) => refSeen(see, ref));
  const suggestions = post.suggestions?.filter(({ taskId }) => !taskId || refSeen(see, { taskId }));
  // What a “go ahead” after this post can mean: the host shows it, whatever the post says of it, while that is so.
  const asks = !old && Date.now() - post.at <= POST_ASKS_MS;
  const inParts = (text: string) =>
    text
      .split(' · ')
      .map((part) => t(part))
      .join(' · ');
  const waits = (asks ? permissionsAsked(post) : [])
    .filter(({ taskId, id }) => refSeen(see, { taskId }) && see.stillWaits(taskId, id))
    .map(({ taskId, text, card, at }) => ({
      taskId,
      ...(card ? { card } : { text: inParts(text) }),
      ...(at ? { at } : {}),
    }));
  return {
    id: post.id,
    at: post.at,
    by: post.by,
    text: post.text,
    ...(old ? { old: true as const } : {}),
    ...(post.by === 'person' ? { name: ownerNameOf(userId), state } : {}),
    ...(post.by === 'person' && userId === see.viewer.userId ? { mine: true as const } : {}),
    // The page's own copy of what it sent goes when this comes.
    ...(post.requestId && userId === see.viewer.userId ? { requestId: post.requestId } : {}),
    ...(error ? { error } : {}),
    ...(post.holdsUp ? { holdsUp: true as const } : {}),
    ...(files?.length ? { files } : {}),
    ...(answers?.length ? { answers } : {}),
    ...(cut ? { cut } : {}),
    ...(tasks?.length ? { tasks } : {}),
    ...(waits.length ? { waits } : {}),
    ...(suggestions?.length
      ? {
          suggestions: suggestions.map((each) => {
            const started = { taskId: each.startedTaskId, threadKey: each.startedThreadKey };
            return {
              id: each.id,
              title: each.title,
              context: each.context,
              state: each.state,
              ...(refSeen(see, started) ? { started } : {}),
            };
          }),
        }
      : {}),
  };
}

const NOTHING_YET = { posts: [], more: false };

/** The last posts the viewer sees, or those before one of them. None: the bot's chats are not up yet. */
export function chatView(viewer: ProjectViewer, seen: SeenProject, boardOf: BoardOf, before?: string) {
  const chats = getProjectChats();
  const { project } = seen;
  if (!chats) return undefined;
  const chat = chats.chat(project.id);
  if (!chat.exists()) return NOTHING_YET;
  const see = seeing(chats, viewer, project, boardOf);
  const visible = (post: ChatPost) => seesPost(viewer, project, post, see.tasks);
  const { turn, rolled, posts } = chat.read();
  const endIn = (all: readonly ChatPost[]) =>
    before === undefined ? all.length : all.findIndex((post) => post.id === before);
  let all = posts.filter(visible);
  // The older files one by one, and only as far as the page reaches.
  let left = rolled;
  for (; left > 0 && endIn(all) <= PAGE; left -= 1) all = [...chat.olderFile(left).filter(visible), ...all];
  const end = Math.max(endIn(all), 0);
  return {
    posts: all.slice(Math.max(end - PAGE, 0), end).map((post) => postJson(see, post, !posts.includes(post))),
    more: end > PAGE || left > 0,
    ...(turn
      ? { busy: { turn: turn.id, kind: turn.kind, at: turn.at, stops: mayStop(viewer, project, turn.userId) } }
      : {}),
  };
}

const mayStop = (viewer: ProjectViewer, project: Project, userId: string): boolean =>
  viewer.userId === userId || projectVault().mayInstruct(project, viewer.userId);

/** The reply that is being written: for whoever asked and the project's owner, who may see all it is made of. */
export function replyView(viewer: ProjectViewer, seen: SeenProject) {
  const growing = getProjectChats()?.growing(seen.project.id);
  if (!growing || (growing.userId !== viewer.userId && !seen.isOwner)) return undefined;
  return { text: growing.text, ...(growing.doing ? { doing: growing.doing } : {}) };
}

/** A name in a header (RFC 5987): `encodeURIComponent` leaves these four, and `'` ends the word there. */
const headerWord = (name: string): string =>
  encodeURIComponent(name).replace(/['()*]/g, (each) => `%${each.charCodeAt(0).toString(16).toUpperCase()}`);

const NO_CHAT = '프로젝트 채팅이 아직 준비되지 않았습니다. 잠시 뒤에 다시 시도해 주세요';
const PICTURES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export function registerProjectChatRoutes(
  server: FastifyInstance,
  read: object,
  write: object,
  onProject: OnProjectRoute,
): void {
  /** Every route here: with the bot's chats, which come up a moment after its pages. */
  const onChat = (
    run: (chats: ProjectChats, ...rest: Parameters<RunOnProject>) => void | Promise<void>,
  ): ReturnType<typeof onProject> =>
    onProject('see', (project, request, reply, viewer, seen) => {
      const chats = getProjectChats();
      if (!chats) return void reply.status(503).send({ error: NO_CHAT });
      return run(chats, project, request, reply, viewer, seen);
    });

  server.get<OnProject>(
    '/api/projects/:id/chat',
    read,
    onChat((chats, project, request, reply, viewer, seen) => {
      // Someone who may speak here looks: from now on there is somebody to tell the news to.
      if (seen.instructs && project.status === 'active') chats.open(project.id);
      const { before } = request.query as { before?: unknown };
      reply.send(chatView(viewer, seen, boardsOnce(), typeof before === 'string' ? before : undefined));
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/chat',
    { ...write, bodyLimit: NEW_TASK_BODY_LIMIT },
    onChat((chats, project, request, reply, viewer) => {
      const { requestId, text, attachments } = request.body ?? {};
      const refuse = (status: number, error: string) => void reply.status(status).send({ error });
      if (!isRequestId(requestId) || typeof text !== 'string') return refuse(400, '잘못된 요청입니다');
      // It was taken and the answer got lost: that stays so, whatever became of the project since.
      const known = chats.said(project.id, viewer.userId, requestId);
      const taken = (post: ChatPost) =>
        void reply.send({ ok: true, post: post.id, ...(post.state === 'held' ? { held: true } : {}) });
      if (known) return taken(known);
      if (text.length > NEW_TASK_LIMITS.maxPromptChars) {
        return refuse(400, `한 번에 ${NEW_TASK_LIMITS.maxPromptChars.toLocaleString('en-US')}자까지 보낼 수 있습니다`);
      }
      const files = parseAttachments(attachments);
      if (!files.ok) return refuse(400, '붙인 파일을 읽지 못했습니다. 파일 수와 크기를 확인해 주세요');
      if (!text.trim() && !files.value.length) return refuse(400, '보낼 내용을 적어 주세요');
      const refused = newTaskRefusal(viewer, project.id, {});
      if (refused) return refuse(refused.status, refused.message);
      const may = projectVault().mayInstruct(project, viewer.userId);
      const said = chats.say(project, {
        userId: viewer.userId,
        text: text.trim(),
        requestId,
        files: files.value,
        ...(may ? {} : adminModeOpts(request) ? { letInBy: viewer.userId } : { held: true }),
      });
      if (!said) return refuse(409, NO_CHAT);
      taken(said.post);
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/chat/stop',
    write,
    onChat((chats, project, request, reply, viewer) => {
      const { turn } = chats.chat(project.id).read();
      if (turn && !mayStop(viewer, project, turn.userId)) {
        return void reply
          .status(403)
          .send({ error: '물어본 사람과 이 프로젝트에 지시할 수 있는 사람만 멈출 수 있습니다' });
      }
      // The one the person saw. By now it may have ended and the next one may be answering someone else.
      const { turn: seen } = request.body ?? {};
      reply.send({ ok: true, stopped: typeof seen === 'string' && chats.stop(project.id, seen) });
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/chat/posts/:post/again',
    write,
    onChat((chats, project, request, reply, viewer) => {
      const { posts } = chats.chat(project.id).read();
      const post = posts.find((each) => each.id === request.params.post);
      if (!post)
        return void reply.status(409).send({ error: '오래된 말이라 다시 물을 수 없습니다. 새로 적어 보내 주세요' });
      // It is answered on their account.
      if (post.userId !== viewer.userId) {
        return void reply.status(403).send({ error: '쓴 사람만 다시 물을 수 있습니다' });
      }
      const refused = newTaskRefusal(viewer, project.id, {});
      if (refused) return void reply.status(refused.status).send({ error: refused.message });
      if (!chats.sayAgain(project.id, request.params.post)) {
        return void reply.status(409).send({ error: '이미 답하고 있거나 답한 말입니다' });
      }
      reply.send({ ok: true });
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/chat/suggestions/:suggestion',
    write,
    onChat(async (chats, project, request, reply, viewer) => {
      if (!projectVault().mayInstruct(project, viewer.userId)) {
        return void reply.status(403).send({ error: '이 프로젝트에 지시할 수 있는 사람만 제안을 시작할 수 있습니다' });
      }
      const refused = newTaskRefusal(viewer, project.id, {});
      if (refused) return void reply.status(refused.status).send({ error: refused.message });
      const given = await chats.start(project, request.params.suggestion, viewer.userId);
      if (given.state === 'refused') return void reply.status(409).send({ error: given.message });
      reply.send({ ok: true });
    }),
  );

  server.get<OnProject>(
    '/api/projects/:id/chat/files/:file',
    read,
    onChat((chats, project, request, reply, viewer) => {
      const chat = chats.chat(project.id);
      const see = seeing(chats, viewer, project, boardsOnce());
      const has = (post: ChatPost) => post.files?.some((file) => file.id === request.params.file);
      const post = chat.exists() ? (chat.read().posts.find(has) ?? chat.older().find(has)) : undefined;
      const file = post?.files?.find(({ id }) => id === request.params.file);
      if (!post || !file || !seesPost(viewer, project, post, see.tasks)) {
        return void reply.status(404).send({ error: '파일을 찾을 수 없습니다' });
      }
      const picture = PICTURES.has(file.mimetype);
      reply
        // Who may see it is asked every time.
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Security-Policy', "default-src 'none'; sandbox")
        .header(
          'Content-Disposition',
          `${picture ? 'inline' : 'attachment'}; filename*=UTF-8''${headerWord(file.name)}`,
        )
        .type(picture ? file.mimetype : 'application/octet-stream')
        .send(chats.file(project.id, file).data);
    }),
  );
}
