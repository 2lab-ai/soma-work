/**
 * What the project pages and the first dashboard screen read, made for one viewer. Everyone signed in with Slack sees
 * a project's work unless its owner keeps it to themselves (`seenProject`); its instructions, its memory and who may
 * instruct it are told only to those they are for. A task in a private channel or a DM is seen by its own people and the
 * project's owner (`canViewTask`), and nothing counts what the viewer does not see.
 */

import { isEnvironmentUser } from '../env-users';
import { getInstructionApprovals } from '../instruction-approval';
import { type ProjectViewer, projectsOn, type SeenProject, seenProjects } from '../projects/access';
import {
  boardOfSeen,
  byNumber,
  byThread,
  type ProjectBoard,
  type ProjectTaskView,
  projectBoard,
} from '../projects/board';
import { getProjectChats, isChatAsk } from '../projects/chat/active';
import { type ChatUsage, openUsage } from '../projects/chat/store';
import { sessionKeyOfTask } from '../projects/lifecycle';
import type { ProjectUsage } from '../projects/usage';
import { type Project, projectVault } from '../projects/vault';
import { userSettingsStore } from '../user-settings-store';
import { liveCardOf, ownerNameOf } from './dashboard';
import { cronsOf, cronsWaiting } from './project-crons';
import { canViewTask, isPrivateTask } from './task-visibility';

/** A project's whole board. */
export type BoardOf = (project: Project) => ProjectBoard;

/** Each project's board made once, however many viewers and views ask for it. */
export function boardsOnce(): BoardOf {
  const made = new Map<string, ProjectBoard>();
  return (project) => {
    let board = made.get(project.id);
    if (!board) {
      board = projectBoard(project, (taskId) => {
        const key = sessionKeyOfTask(taskId);
        const live = key ? liveCardOf(key) : undefined;
        return key && live ? { key, ...live } : undefined;
      });
      made.set(project.id, board);
    }
    return board;
  };
}

/** The tasks the viewer sees; the project's owner sees every task of it. */
export function boardFor(viewer: ProjectViewer, seen: SeenProject, boardOf: BoardOf): ProjectBoard {
  const board = boardOf(seen.project);
  return seen.isOwner ? board : boardOfSeen(board, (task) => canViewTask(viewer, task));
}

const activityOf = (project: Project, board: ProjectBoard) =>
  Math.max(project.updatedAt, board.tasks[0]?.lastActivityAt ?? 0);

/** How many of a project's present tasks its row names. */
const NOW_SHOWN = 3;
const NOW_GROUPS: readonly ProjectTaskView['group'][] = ['answer', 'running', 'review'];

/** What goes on in it now, for one line each. */
function nowOf(board: ProjectBoard) {
  return NOW_GROUPS.flatMap((group) => board.tasks.filter((task) => task.group === group))
    .slice(0, NOW_SHOWN)
    .map(({ taskId, title, request, group, note }) => ({
      taskId,
      title: title || request,
      group,
      ...(note ? { note } : {}),
    }));
}

/**
 * What the project's chat itself used, apart from its tasks. As with the tasks, what went into private ones is in no sum
 * of someone who may not see them: only the owner and the admins see them all. `unread`: it is missing from the sums,
 * and the project says so.
 */
function chatUsageOf(viewer: ProjectViewer, { project, isOwner }: SeenProject): { usage?: ChatUsage; unread?: true } {
  try {
    const chat = getProjectChats()?.chat(project.id);
    if (!chat?.exists()) return {};
    return { usage: isOwner || viewer.isAdmin === true ? chat.read().usage : openUsage(chat.read()) };
  } catch {
    // Why is in the log of the chat's own request, which the page makes beside this.
    return { unread: true };
  }
}

/** The projects the viewer sees, the last used first. */
export function projectRows(viewer: ProjectViewer, boardOf: BoardOf = boardsOnce()) {
  return seenProjects(viewer)
    .map((seen) => {
      const { project } = seen;
      const board = boardFor(viewer, seen, boardOf);
      const asks = seen.isOwner ? asksOf(viewer, seen).filter((ask) => !ask.mine).length + cronsWaiting(project) : 0;
      return {
        id: project.id,
        name: project.name,
        goal: project.goal,
        status: project.status,
        ownerId: project.ownerId,
        ownerName: ownerNameOf(project.ownerId),
        ...(seen.isOwner ? { mine: true as const } : {}),
        ...(seen.instructs ? { instructs: true as const } : {}),
        counts: board.counts,
        costUsd: board.costUsd + (chatUsageOf(viewer, seen).usage?.costUsd ?? 0),
        lastActivityAt: activityOf(project, board),
        now: project.status === 'archived' ? [] : nowOf(board),
        ...(asks ? { asks } : {}),
      };
    })
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

export const listView = (viewer: ProjectViewer, boardOf?: BoardOf) => ({
  projects: projectRows(viewer, boardOf),
  canCreate: projectsOn(viewer.userId),
});

/** The project as its owner gets it, or as the viewer may read it. */
export function projectJson(project: Project, seen?: SeenProject) {
  const { earlier: _earlier, guests: _guests, instructions, channelId, ...rest } = project;
  const hidden = !!seen && !seen.isOwner;
  return {
    ...rest,
    ...(hidden && !seen.inside ? {} : { instructions }),
    // A private channel is not named to those outside it.
    ...(channelId && !(hidden && isPrivateTask(channelId)) ? { channelId } : {}),
  };
}

/** The memory's revision, for the page to know when to read it again; null while its file cannot be read. */
function memoryRevOf(projectId: string): number | null {
  try {
    return projectVault().memory(projectId).view().rev;
  } catch {
    return null;
  }
}

export interface ProjectPerson {
  userId: string;
  name: string;
  /** They may instruct all of it. */
  whole?: { byName: string; at: number };
  /** The tasks they may instruct, one by one. */
  tasks: { taskId: string; title: string }[];
}

/** Everyone who was let in, for its owner and the admins. */
export function peopleOf(project: Project, titleOf: (taskId: string) => string | undefined): ProjectPerson[] {
  const people = new Map<string, ProjectPerson>();
  const person = (guest: { userId: string; name?: string }): ProjectPerson => {
    const name = ownerNameOf(guest.userId);
    const known = people.get(guest.userId) ?? {
      userId: guest.userId,
      name: name === guest.userId ? (guest.name ?? name) : name,
      tasks: [],
    };
    people.set(guest.userId, known);
    return known;
  };
  for (const guest of project.guests ?? []) person(guest).whole = { byName: ownerNameOf(guest.by), at: guest.at };
  for (const cards of byThread(project, projectVault().tasks(project.id))) {
    // The card the board shows for the thread; its title is there.
    const shown = cards.find((card) => titleOf(card.taskId) !== undefined) ?? cards[0];
    const guests = new Map(cards.flatMap((card) => card.allowed ?? []).map((guest) => [guest.userId, guest]));
    for (const guest of guests.values()) {
      person(guest).tasks.push({
        taskId: shown.taskId,
        title: titleOf(shown.taskId) || shown.title || shown.request,
      });
    }
  }
  return [...people.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Whom its owner or an admin can let in: the bot's people who may not instruct all of it yet. */
export function peopleToAdd(project: Project): { id: string; name: string }[] {
  return userSettingsStore
    .getAllUsers()
    .filter(
      ({ userId, accepted }) => accepted && !isEnvironmentUser(userId) && !projectVault().mayInstruct(project, userId),
    )
    .map(({ userId }) => ({ id: userId, name: ownerNameOf(userId) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The instructions that wait for its owner's word: all of them for the owner and the admins, else the viewer's own. */
function asksOf(viewer: ProjectViewer, seen: SeenProject) {
  const all = getInstructionApprovals()?.pendingForProject(seen.project.id) ?? [];
  const answers = seen.isOwner || viewer.isAdmin === true;
  return all
    .filter((ask) => answers || ask.requesterId === viewer.userId)
    .map(
      ({ requestId, requesterId, requesterName, count, preview, createdAt, expiresAt, sessionKey, newTask, held }) => ({
        requestId,
        requesterId,
        requesterName: requesterName || ownerNameOf(requesterId),
        ...(requesterId === viewer.userId && !seen.isOwner ? { mine: true as const } : {}),
        count,
        preview,
        createdAt,
        expiresAt,
        newTask,
        sessionKey,
        // Written in the project's chat: the page asks under those posts.
        ...(isChatAsk(sessionKey) ? { posts: held } : {}),
      }),
    );
}

const withChat = (usage: ProjectUsage, chat: ChatUsage): ProjectUsage => ({
  ...usage,
  tokens: {
    input: usage.tokens.input + chat.tokens.input,
    output: usage.tokens.output + chat.tokens.output,
    cacheWrite: usage.tokens.cacheWrite + chat.tokens.cacheWrite,
    cacheRead: usage.tokens.cacheRead + chat.tokens.cacheRead,
  },
});

export function projectView(viewer: ProjectViewer, seen: SeenProject, boardOf: BoardOf = boardsOnce()) {
  const { project, isOwner, inside, instructs } = seen;
  const board = boardFor(viewer, seen, boardOf);
  const manages = isOwner || viewer.isAdmin === true;
  const { usage: chat, unread } = chatUsageOf(viewer, seen);
  const tasks = byNumber(board);
  const vault = projectVault();
  return {
    project: projectJson(project, seen),
    owner: { id: project.ownerId, name: ownerNameOf(project.ownerId) },
    /** Whose view it is: what is written on the page is theirs. */
    ...(viewer.userId ? { me: viewer.userId } : {}),
    can: {
      own: isOwner,
      inside,
      instruct: instructs,
      /** Let people in and out, and answer who waits; an admin who is not the owner in 관리자 모드 only. */
      manage: manages,
      /** Make projects of their own. */
      create: projectsOn(viewer.userId),
    },
    ...board,
    ...(chat ? { chatUsage: chat, costUsd: board.costUsd + chat.costUsd, usage: withChat(board.usage, chat) } : {}),
    ...(unread ? { chatUnread: true as const } : {}),
    tasks: board.tasks.map((task) => {
      // Of the project's owner who is not in that conversation: its card and its log are not theirs to open.
      const { sessionKey, conversationId, ...rest } = task;
      const opens = canViewTask(viewer, task);
      const may = instructs || vault.mayInstruct(project, viewer.userId, task.taskId);
      return {
        ...rest,
        ...(sessionKey ? { sessionKey } : {}),
        ...(conversationId ? { conversationId } : {}),
        ...(opens ? {} : { closed: true as const }),
        ...(task.ownerId !== project.ownerId ? { ownerName: ownerNameOf(task.ownerId ?? project.ownerId) } : {}),
        // What they send to it goes to the project's owner first.
        ...(may ? {} : { asks: true as const }),
        /** They can open it again. */
        ...(task.over && opens && may && project.status === 'active' ? { reopen: true as const } : {}),
      };
    }),
    lastActivityAt: activityOf(project, board),
    ...(inside ? { memoryRev: memoryRevOf(project.id) } : {}),
    ...(manages
      ? { people: peopleOf(project, (taskId) => board.tasks.find((task) => task.taskId === taskId)?.title) }
      : {}),
    asks: asksOf(viewer, seen),
    crons: cronsOf(viewer, seen, (sessionKey) => {
      const taskId = vault.lastOfThread(sessionKey)?.record.taskId;
      return taskId && tasks.get(taskId)?.taskId;
    }),
    /** The list beside the project. */
    projects: projectRows(viewer, boardOf),
  };
}
