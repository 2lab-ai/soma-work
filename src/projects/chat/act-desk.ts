/**
 * Doing one act with one task (`acts.ts`), for a person: the only way there is, for a turn of the chat and for a press on
 * what it offered. Whether it may be done is asked before; here the task's own route says whether it can.
 */

import type { DisplayLang } from '@soma/common/i18n';
import type { ProjectTaskView } from '../board';
import type { Project } from '../vault';
import {
  type ActArgs,
  type ActName,
  type Aim,
  type Ask,
  actOf,
  isAct,
  isListAct,
  type PartName,
  pointsOf,
  taskActOf,
} from './acts';
import type { Asked, ChatHost } from './port';
import type { ChatAct } from './store';
import { WROTE_ITSELF } from './words';

const no = (message: string): Extract<Asked, { ok: false }> => ({ ok: false, message });
const OVER = '끝난 작업입니다. 먼저 다시 열어 주세요';
const MISSING = '작업을 찾을 수 없습니다';

/** What an act on record is done with. `lang`: of whoever it is done for. */
export const actArgsOf = (
  { act, value, ref, own }: Pick<ChatAct, 'act' | 'value' | 'ref' | 'own'>,
  lang: DisplayLang = 'ko',
): ActArgs => ({
  ...(value ? { value } : {}),
  ...(ref ? { id: ref } : {}),
  ...(value && !own && isAct(act) && actOf(act).tells === 'order' ? { note: WROTE_ITSELF[lang] } : {}),
});

const CHANGED = '그사이 달라져서 하지 않았습니다. 지금 것을 보고 다시 정해 주세요';

/** The request an act makes now, and what it is about; or why there is none. */
export async function planAct(
  host: ChatHost,
  project: Project,
  userId: string,
  name: ActName,
  task: ProjectTaskView,
  args: ActArgs = {},
): Promise<{ ok: true; ask: Ask; aim?: Aim } | { ok: false; message: string }> {
  if (isListAct(name)) return no(MISSING);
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
  if (typeof ask === 'string') return no(ask);
  const aim = act.aim?.(now, args, known);
  return { ok: true, ask, ...(aim ? { aim } : {}) };
}

const NO_MORE = '그사이 멈췄거나 새로 하신 말이 있어 하지 않았습니다';

/**
 * `task`: as the person sees it, or for `take_in` only its number. `pin`: what they were asked about, or what was read
 * with their words (`Aim`); it is done with nothing else. `stands`: whether it is still wanted, asked last. `wanted`: the
 * same, for a route that is doing it already: what it changes by that is no reason to stop (a plan waits no more then).
 */
export async function doAct(
  host: ChatHost,
  project: Project,
  userId: string,
  name: ActName,
  task: ProjectTaskView | { taskId: string },
  args: ActArgs = {},
  { pin, stands = () => true, wanted = stands }: { pin?: string; stands?: () => boolean; wanted?: () => boolean } = {},
): Promise<Asked> {
  if (!stands()) return no(NO_MORE);
  if (name === 'take_in') return host.takeIn(project, task.taskId, userId, stands);
  if (name === 'take_out') return host.takeOut(project, task.taskId, userId);
  if (isListAct(name) || !('group' in task)) return no(MISSING);
  const plan = await planAct(host, project, userId, name, task, args);
  if (!plan.ok) return plan;
  if (pin !== undefined && plan.aim?.pin !== pin) return no(CHANGED);
  // What it is about was looked up first.
  if (!stands()) return no(NO_MORE);
  return host.request(userId, project, task, plan.ask, wanted);
}

const TEXT_MAX = 12_000;
const clip = (value: unknown): unknown => {
  const text = JSON.stringify(value);
  return text.length <= TEXT_MAX ? value : `${text.slice(0, TEXT_MAX)}… (there is more)`;
};
/** As many as fit, from the newest back: what is left out is before them, and is asked for with the oldest that is there. */
function newest<T>(
  all: readonly T[],
  shown: (each: T) => unknown = (each) => each,
): { kept: readonly T[]; seen: unknown[] } {
  const seen: unknown[] = [];
  let room = TEXT_MAX;
  for (const each of [...all].reverse()) {
    const one = clip(shown(each));
    room -= JSON.stringify(one).length;
    if (room < 0 && seen.length) break;
    seen.unshift(one);
  }
  return { kept: all.slice(all.length - seen.length), seen };
}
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
        const { kept, seen } = newest(posts, ({ at, by, text, name }) => ({ at, by, ...(name ? { name } : {}), text }));
        const more = body.more === true || kept.length < posts.length;
        return { said: seen, ...(more && kept[0] ? { before: String(kept[0].id) } : {}) };
      });
    }
    case 'work_log': {
      if (!conversation) return no('It has none.');
      const at = before ? `&beforeSeq=${encodeURIComponent(before)}` : '';
      return found(await get(`${conversation}/worklog?limit=60${at}`), ({ entries, hasMore }) => {
        const all = list(entries);
        const { kept, seen } = newest(all);
        const more = hasMore || kept.length < all.length;
        return { steps: seen, ...(more && kept[0]?.seq !== undefined ? { before: String(kept[0].seq) } : {}) };
      });
    }
    case 'changes':
      if (!conversation) return no('It has none.');
      return found(await get(`${conversation}/changes`), (body) => ({ changes: clip(body) }));
    case 'plan':
      return found(await get('/plan'), (body) => ({ plan: clip(body) }));
    case 'rollback':
      return found(await get('/rollback-points'), (body) => ({
        // Not by their place in the list: that is another one once more was said.
        points: newest(pointsOf(body), ({ anchor, label, at }) => ({ id: anchor, before: label, at })).seen,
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
