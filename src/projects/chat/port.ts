/**
 * What a project's chat needs of the bot: its tasks as the board has them, the ways into their threads, and an account
 * to think on. `src/projects/chat/host.ts` is the bot's; the tests have one of their own.
 */

import type { DisplayLang } from '@soma/common/i18n';
import type { HostToolTurnInput, HostToolTurnResult } from '../../agent-runtime/host-tool-turn';
import type { ProjectBoard, ProjectTaskView } from '../board';
import type { Project } from '../vault';
import type { ChatFile, ChatOrder, ChatPost } from './store';

/** What became of an order. `unknown`: no answer in time; it may still arrive, so it is not given again. */
export type OrderSent =
  | { state: 'sent'; taskId?: string; threadKey?: string }
  | { state: 'refused'; message: string }
  | { state: 'unknown'; threadKey?: string };

/** What a task waits for a person with. */
export interface TaskWait {
  kind: 'question' | 'permission';
  /** The one that is open now: another one has another id. */
  id: string;
  text: string;
  /** Of a form that is answered in part, also what is over: what it asked about is asked of all of it. */
  all?: string;
  /** When it was asked, where that is known. */
  at?: number;
  /** Who is asked: whose words the turn works on, where that is known. */
  by?: string;
  /** Its person has a Slack DM of it already, from whoever asked. */
  told?: true;
}

/** A task that waits for a person, as they are told of it. A permission's own words are read where it is given. */
export interface Reminder {
  taskId: string;
  /** The number of what it waits with, and when that was asked, where it is known: a turn can ask twice. */
  wait: string;
  at?: number;
  title: string;
  kind: TaskWait['kind'];
  text?: string;
}

/** Whether an order is what the task waits for: the answer to this very question, or work when it asks nothing. */
export const fitsWait = ({ answers }: Pick<ChatOrder, 'answers'>, wait: TaskWait | undefined): boolean =>
  wait ? wait.kind === 'question' && wait.id === answers : answers === undefined;

export interface ChatFileData extends ChatFile {
  data: Buffer;
}

export interface ChatHost {
  /** The project's whole board, as its page shows it. */
  board(project: Project): ProjectBoard;
  /** It runs, waits in a line, or goes on by itself: its goal's next step, a retry, a restart. */
  goesOn(taskId: string): boolean;
  waitsFor(taskId: string): TaskWait | undefined;
  /** All it waits with; the first is the one that is answered first. */
  waitsOf(taskId: string): TaskWait[];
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
  sendToTask(project: Project, order: ChatOrder, files: readonly ChatFileData[]): Promise<OrderSent>;
  /** Whether an order the bot died over arrived. */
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
  /** Something a page shows of the chat changed. */
  changed(projectId: string): void;
  /** The reply that is being written grew. */
  growing(projectId: string): void;
}
