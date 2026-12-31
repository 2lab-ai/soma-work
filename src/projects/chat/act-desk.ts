/**
 * Doing one act with one task (`acts.ts`), for a person: the only way there is, for a turn of the chat and for a press on
 * what it offered. Whether it may be done is asked before; here the task's own route says whether it can.
 */

import type { ProjectTaskView } from '../board';
import type { Project } from '../vault';
import { type ActArgs, type ActName, isListAct, type PartName, pointsOf, taskActOf } from './acts';
import type { Asked, ChatHost } from './port';

const no = (message: string): Asked => ({ ok: false, message });
const OVER = '끝난 작업입니다. 먼저 다시 열어 주세요';
const MISSING = '작업을 찾을 수 없습니다';

/** `task`: as the person sees it, or for `take_in` only its number. */
export async function doAct(
  host: ChatHost,
  project: Project,
  userId: string,
  name: ActName,
  task: ProjectTaskView | { taskId: string },
  args: ActArgs = {},
): Promise<Asked> {
  if (name === 'take_in') return host.takeIn(project, task.taskId, userId);
  if (name === 'take_out') return host.takeOut(project, task.taskId, userId);
  if (isListAct(name) || !('group' in task)) return no(MISSING);
  const act = taskActOf(name);
  const now = host.now(task);
  // Nothing else can be done with one that is over, and nothing is to be opened of one that is not.
  if (!now.sessionKey && !now.line && name !== 'reopen') return no(OVER);
  let known: Record<string, unknown> | undefined;
  if (act.first) {
    const read = await host.request(userId, project, task, act.first(now));
    if (!read.ok) return read;
    known = read.body;
  }
  const ask = act.ask(now, args, known);
  return typeof ask === 'string' ? no(ask) : host.request(userId, project, task, ask);
}

const TEXT_MAX = 12_000;
const clip = (value: unknown): unknown => {
  const text = JSON.stringify(value);
  return text.length <= TEXT_MAX ? value : `${text.slice(0, TEXT_MAX)}… (there is more)`;
};
const list = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter((each) => typeof each === 'object' && each) : [];

/** One part of a task, as its person reads it on their page. */
export async function readPart(
  host: ChatHost,
  project: Project,
  userId: string,
  part: PartName,
  task: ProjectTaskView,
  before?: string,
): Promise<Asked> {
  const get = (path: string) => host.request(userId, project, task, { method: 'GET', path });
  const conversation = task.conversationId && `/api/dashboard/session/${encodeURIComponent(task.conversationId)}`;
  const found = (read: Asked, body: (body: Record<string, unknown>) => Record<string, unknown>): Asked =>
    read.ok ? { ok: true, body: body(read.body) } : read;
  switch (part) {
    case 'conversation': {
      const at = before ? `?before=${encodeURIComponent(before)}` : '';
      return found(await get(`/api/projects/:project/tasks/${encodeURIComponent(task.taskId)}${at}`), (body) => {
        const posts = list(body.posts);
        return {
          said: clip(posts.map(({ at, by, text, name }) => ({ at, by, ...(name ? { name } : {}), text }))),
          ...(body.more === true && posts[0] ? { before: String(posts[0].id) } : {}),
        };
      });
    }
    case 'work_log': {
      if (!conversation) return no('It has none.');
      const at = before ? `&beforeSeq=${encodeURIComponent(before)}` : '';
      return found(await get(`${conversation}/worklog?limit=60${at}`), ({ entries, hasMore }) => {
        const all = list(entries);
        return { steps: clip(all), ...(hasMore && all[0]?.seq !== undefined ? { before: String(all[0].seq) } : {}) };
      });
    }
    case 'changes':
      if (!conversation) return no('It has none.');
      return found(await get(`${conversation}/changes`), (body) => ({ changes: clip(body) }));
    case 'plan':
      return found(await get('/plan'), (body) => ({ plan: clip(body) }));
    case 'rollback':
      return found(await get('/rollback-points'), (body) => ({
        points: clip(pointsOf(body).map(({ n, label, at }) => ({ id: String(n), before: label, at }))),
      }));
    case 'processes':
      return found(await get('/processes'), (body) => ({ processes: clip(body.session) }));
    case 'settings': {
      const now = host.now(task);
      const { sessionKey: _key, conversationId: _conversation, taskId: _id, ...rest } = now;
      return { ok: true, body: rest };
    }
  }
}
