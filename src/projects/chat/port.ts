/**
 * What a project's chat needs of the bot: its tasks as the board has them, the ways into their threads, and an account
 * to think on. `src/projects/chat/host.ts` is the bot's; the tests have one of their own.
 */

import type { DisplayLang } from '@soma/common/i18n';
import type { HostToolTurnInput, HostToolTurnResult } from '../../agent-runtime/host-tool-turn';
import type { ProjectBoard, ProjectTaskView } from '../board';
import type { OutsideTask } from '../outside';
import type { Project } from '../vault';
import type { Ask, TaskNow } from './acts';
import type { PermissionCall } from './grades';
import type { ChatFile, ChatOrder, ChatPost, ChatResult } from './store';

type OrderEnd = { state: 'sent'; taskId?: string; threadKey?: string } | { state: 'refused'; message: string };
/**
 * What became of an order. `unknown`: no answer in time; it may still arrive, so it is not given again. `later`: the
 * answer, once there is one.
 */
export type OrderSent = OrderEnd | { state: 'unknown'; threadKey?: string; later?: Promise<OrderEnd> };

/** What a task waits for a person with. */
export interface TaskWait {
  kind: 'question' | 'permission';
  /** The one that is open now: another one has another id. */
  id: string;
  text: string;
  /** What it is about in the task's own words, where `text` says only its kind: the plan, the goal. */
  about?: string;
  /** Of a form that is answered in part, also what is over: what it asked about is asked of all of it. */
  all?: string;
  /** When it was asked, where that is known. */
  at?: number;
  /** A question whose answer the task itself says can, or cannot, be taken back. */
  reversible?: boolean;
  /** What hangs on the answer to a question, as the task says it: what it holds up, what is at stake, why there is a way back. */
  weighs?: string;
  /** The answers a question offers. */
  choices?: string[];
  /** Of a form that is answered in parts: the number of the whole of it, which stays as they are answered. */
  form?: string;
  /** A permission for no call of its: that its goal goes on, or that its plan starts. */
  card?: 'goal' | 'plan';
  /** Who is asked: whose words the turn works on, where that is known. */
  by?: string;
  /** Its person has a Slack DM of it already, from whoever asked. */
  told?: true;
}

/** What a wait is called for whoever reads what a person meant: two plans of one task are not the same. */
export const waitName = ({ text, about }: Pick<TaskWait, 'text' | 'about'>): string =>
  about ? `${text}: “${about}”` : text;

/** What came of the project's answer to a permission. */
export type PermissionAnswered = { ok: true } | { ok: false; gone?: true; message: string };

/** What a route said. `message`: why not, in the words of the page. */
export type Asked = { ok: true; body: Record<string, unknown> } | { ok: false; message: string };

/**
 * Whoever is at the page answers there: only what waits longer than this is told in Slack, and shown on the page though
 * the project has not looked at it.
 */
export const REMIND_AFTER_MS = 60_000;

/** A task that waits for a person, as they are told of it. A permission's own words are read where it is given. */
export interface Reminder {
  taskId: string;
  /** The number of what it waits with (of a form, that of the whole), and when that was asked, where it is known: a turn can ask twice. */
  wait: string;
  at?: number;
  title: string;
  kind: TaskWait['kind'];
  text?: string;
}

/** One thing a task waits to be permitted, as far as the host has to know it to hold a person's words against it. */
export interface TaskPermit extends Pick<TaskWait, 'id' | 'text' | 'about' | 'at' | 'card'> {
  /** The one person who may, where it is one. */
  by?: string;
  /** What it would do cannot be undone. */
  irreversible?: true;
  /** The bot's own look at the call says no: it runs only when that is read in the task, and answered twice. */
  advisedAgainst?: true;
  /** The call, whole. It may hold a secret: it is compared, and neither the model nor a page gets it. */
  call?: { tool: string; input: unknown };
}

/** Who said yes, in which words (for the task's record), and whether it still holds: asked again right before it counts. */
export interface SpokenYes {
  userId: string;
  quote: string;
  stands(): boolean;
}

/**
 * Whether an order is what the task waits for: the answer to this very question, or work when it asks nothing. A task
 * that waits for a permission is in the middle of a turn: work goes in, and is read once that goes on.
 */
export const fitsWait = ({ answers }: Pick<ChatOrder, 'answers'>, wait: TaskWait | undefined): boolean =>
  wait?.kind === 'question' ? wait.id === answers : answers === undefined && !wait?.card;

/** The effort of `ChatHost.ask`. */
export const ASK_EFFORT = 'low';

export interface ChatFileData extends ChatFile {
  data: Buffer;
}

export interface ChatHost {
  /** The project's whole board, as its page shows it. */
  board(project: Project): ProjectBoard;
  /** It runs, waits in a line, or goes on by itself: its goal's next step, a retry, a restart. */
  goesOn(taskId: string): boolean;
  waitsFor(taskId: string): TaskWait | undefined;
  /** What the permission a task waits for would run, for the one it is asked of. */
  callOf(taskId: string, approvalId: string, userId: string): Promise<(PermissionCall & { tool: string }) | undefined>;
  /**
   * Answer it for that person: as the project, which its record says. `said`: their words it rests on. `stands`: asked
   * again right before it counts; no, and nothing is answered.
   */
  answerCall(
    taskId: string,
    approvalId: string,
    userId: string,
    decision: 'approve' | 'deny',
    on: { said?: string; stands(): boolean },
  ): Promise<PermissionAnswered>;
  /** How the task stands now, for what can be done with it. One that is over has no `sessionKey`. */
  now(task: ProjectTaskView): TaskNow;
  /**
   * Ask one of the bot's own routes what this person's page would ask it, with their rights and no more. `stands`: whether
   * it is still wanted, for a route that waits for something before it does it (`host-actor.ts`).
   */
  request(userId: string, project: Project, task: ProjectTaskView, ask: Ask, stands?: () => boolean): Promise<Asked>;
  /** This person's tasks that are in no project. */
  outside(userId: string): Promise<OutsideTask[]>;
  /** `stands`: asked once more right before it is taken in. */
  takeIn(project: Project, taskId: string, by: string, stands: () => boolean): Promise<Asked>;
  takeOut(project: Project, taskId: string, by: string): Asked;
  /** The files and pages a task has sent, the newest first. */
  madeBy(taskId: string): ChatResult[];
  /** All it waits with; the first is the one that is answered first. */
  waitsOf(taskId: string): TaskWait[];
  /** All it waits to be permitted now, the oldest first. */
  permitsOf(taskId: string): Promise<TaskPermit[]>;
  /**
   * A person's yes to one of them: what a press on the task's card does, with everything that is asked there. The answer
   * is why not.
   */
  permit(taskId: string, permit: TaskPermit, yes: SpokenYes): Promise<string | undefined>;
  /** The task's last whole answer. Throws when it cannot be read. */
  lastAnswer(taskId: string): Promise<{ text: string; clipped: boolean } | undefined>;
  /** What was last said to it, by whom, the newest last. Throws when it cannot be read. */
  lastSaid(taskId: string): Promise<{ at: number; by: string; text: string }[]>;
  /** The address its card has, for whoever has to answer there. */
  linkOf(project: Project, taskId: string): string;
  /** `goes`: asked with the channel the task would be in, right before it is made there; its answer is why not. */
  startTask(
    project: Project,
    order: ChatOrder,
    files: readonly ChatFileData[],
    goes: (channelId: string) => string | undefined,
  ): Promise<OrderSent>;
  /** `stands`: asked again right before it goes in; no, and it does not. */
  sendToTask(
    project: Project,
    order: ChatOrder,
    files: readonly ChatFileData[],
    stands: () => boolean,
  ): Promise<OrderSent>;
  /**
   * Take an order back that nobody has read in its task yet. False: it is not waiting there, or not any more. Throws when
   * it still is.
   */
  recall(order: ChatOrder): boolean | Promise<boolean>;
  /** The task's line has it, where its person can still take it out or write it anew. */
  inLine(project: Project, order: ChatOrder): boolean;
  /** … and no turn has it yet: what one took stays in the line as done. */
  isUnread(project: Project, order: ChatOrder): boolean;
  /** How a pull request stands, as far as the bot has seen: also of one that no card shows any more. */
  pullState(url: string): string | undefined;
  /** Whether an order arrived: it waits in a line, or a turn took it. */
  findOrder(project: Project, order: ChatOrder): Promise<{ taskId?: string; threadKey?: string } | undefined>;
  /** Bring a closed task back, with its conversation. */
  reopen(
    project: Project,
    taskId: string,
    by: string,
  ): Promise<{ ok: true; taskId: string } | { ok: false; message: string }>;
  /**
   * Whether the project's owner lets a post in whose writer may not instruct the project: who did, that they do not, or
   * no word yet. It asks them when nobody has.
   */
  leaveFor(project: Project, post: ChatPost): { by: string } | 'refused' | undefined;
  nameOf(userId: string): string;
  /** The language this person has chosen to read, if they have. */
  langOf(userId: string): DisplayLang | undefined;
  /** The account a turn runs on. Throws `LlmuxUnavailableError`, whose words are for the person. */
  account(project: Project, userId: string): Promise<Pick<HostToolTurnInput, 'env' | 'model' | 'effort'>>;
  think(input: Omit<HostToolTurnInput, 'cwd' | 'prices'>): Promise<HostToolTurnResult>;
  /** Whether this person sees the project and the task now. */
  reads(project: Project, userId: string, task: ProjectTaskView): boolean;
  /** Tell a person in Slack, in one message, what waits for them. Asked once for each wait, whatever comes of it. */
  /** `still`: asked again right before it goes. */
  remind(project: Project, userId: string, waits: readonly Reminder[], still?: () => boolean): Promise<void>;
  /** A question of a few lines to the project's model, with no tool and nothing the chat has read. A person waits for it. */
  ask(
    project: Project,
    userId: string,
    question: Pick<HostToolTurnInput, 'systemPrompt' | 'signal'> & { text: string },
  ): Promise<HostToolTurnResult>;
  /** Something a page shows of the chat changed. */
  changed(projectId: string): void;
  /** The reply that is being written grew. */
  growing(projectId: string): void;
}
