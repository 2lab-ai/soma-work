/**
 * What a project's chat needs of the bot: its tasks as the board has them, the ways into their threads, and an account
 * to think on. `src/projects/chat/host.ts` is the bot's; the tests have one of their own.
 */

import type { DisplayLang } from '@soma/common/i18n';
import type { HostToolTurnInput, HostToolTurnResult } from '../../agent-runtime/host-tool-turn';
import type { ProjectBoard } from '../board';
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
  /** When it was asked, where that is known. */
  at?: number;
  /** The answers a question offers. */
  choices?: string[];
  /** A permission for no call of its: that its goal goes on, or that its plan starts. */
  card?: 'goal' | 'plan';
  /** Other permissions it waits for as well. */
  more?: { id: string; text: string }[];
}

/** One thing a task waits to be permitted, as far as the host has to know it to hold a person's words against it. */
export interface TaskPermit extends Pick<TaskWait, 'id' | 'text' | 'at' | 'card'> {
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
