/**
 * What a project's chat needs of the bot (`ChatHost`), made of the parts that serve the dashboard: the board, the
 * new-task launcher, a message into a task's thread, the records of what was said. Nothing here decides what to do.
 */

import { createHash } from 'node:crypto';
import { clampEffortToSupported } from 'soma-lib';
import type { PendingApproval } from 'somalib/permission/shared-store';
import type { HostToolTurnInput, HostToolTurnResult } from '../../agent-runtime/host-tool-turn';
import type { SessionArtifact } from '../../conversation/artifacts';
import type { DashboardNewTaskProvider, KanbanSession } from '../../conversation/dashboard';
import { unfinishedRunOf } from '../../conversation/instruction-history';
import { type NewTaskContext, NewTaskError } from '../../conversation/new-task';
import type { DashboardPermissionRequest } from '../../conversation/permission-prompts';
import { isPrivateTask } from '../../conversation/task-visibility';
import type { ConversationTurn } from '../../conversation/types';
import { Logger } from '../../logger';
import type { PermissionPromptTarget } from '../../permission-prompt-response';
import { openQuestionsOf } from '../../slack/asked-question';
import { handOver, type ReadWorkLog, readLatestFinal } from '../../task-turn/thread-handover';
import type { ConversationSession, UserChoiceQuestion } from '../../types';
import { byNumber, type ProjectBoard, waitingInLine } from '../board';
import { type Project, type ProjectTask, projectVault } from '../vault';
import type { ProjectOrderSend } from './order-route';
import {
  ASK_EFFORT,
  type ChatFileData,
  type ChatHost,
  fitsWait,
  type OrderSent,
  type Reminder,
  type SpokenYes,
  type TaskPermit,
  type TaskWait,
} from './port';
import { reminderMessage } from './reminder';
import type { ChatOrder, ChatResult } from './store';
import { type ActCard, taskNowOf } from './task-now';
import { saidIn } from './words';

const logger = new Logger('ProjectChatHost');

/** How long a task has to take a message. Its turn may first have to be made ready. */
const TAKE_MS = 60_000;
const SAID_SHOWN = 6;
/** Of what a task has sent, each in its last version. */
const MADE_SHOWN = 30;
/** Of a plan or a goal, to tell it from another one. */
const ABOUT_MAX = 300;
const SAID_MAX = 2_000;
const GONE = 'it does not wait for this any more';
const NO_MORE = 'the yes was taken back';
const NOT_TAKEN = '그 작업이 지시를 받지 않았습니다. 이유는 작업의 스레드에 있습니다';

type Card = Pick<KanbanSession, 'pendingPermissions' | 'pendingGoalDecision'> & ActCard;
type LiveSession = Pick<
  ConversationSession,
  | 'conversationId'
  | 'taskId'
  | 'activityState'
  | 'actionPanel'
  | 'taskPlan'
  | 'threadTs'
  | 'channelId'
  | 'currentInitiatorId'
>;

export interface ChatHostDeps {
  board(project: Project): ProjectBoard;
  /** A task's live session, by its number, and its card. */
  live(taskId: string): { key: string; session: LiveSession; card: Card; turn?: number } | undefined;
  /** One of the bot's own routes, asked for this person (`requestAs`). */
  request(
    userId: string,
    method: 'GET' | 'POST',
    url: string,
    body?: object,
    stands?: () => boolean,
  ): Promise<{ status: number; body: Record<string, unknown> }>;
  outside: ChatHost['outside'];
  takeIn: ChatHost['takeIn'];
  takeOut: ChatHost['takeOut'];
  /** `cardGoesOn`, by the session's key. */
  goesOn(sessionKey: string): boolean;
  /** The call a pending permission of this session is about, when it is there and asked of this person. */
  callOf(sessionKey: string, approvalId: string, userId: string): ReturnType<ChatHost['callOf']>;
  answerCall(
    sessionKey: string,
    approvalId: string,
    userId: string,
    decision: 'approve' | 'deny',
    on: { said?: string; stands(): boolean },
  ): ReturnType<ChatHost['answerCall']>;
  /** What was sent from this conversation, the newest first. */
  sentFrom(conversationId: string): readonly SessionArtifact[];
  /** The task that runs in this thread, once it has a card. */
  taskAt(sessionKey: string): string | undefined;
  readWorkLog: ReadWorkLog;
  readTurns(conversationId: string): Promise<readonly ConversationTurn[]>;
  newTasks: Pick<DashboardNewTaskProvider, 'context' | 'start'>;
  /** The board shows a task from its start (`rememberDashboardLaunch`). */
  launched(sessionKey: string): void;
  /** Put a person's message into a task's thread; ends with the turn it starts. */
  send(input: {
    sessionKey: string;
    text: string;
    userId: string;
    files: { name: string; mimetype: string; data: Buffer }[];
    order: ProjectOrderSend;
    /** Asked again when it is about to go in: a task that has gone on meanwhile waits for something else. */
    stillFits(): boolean;
    onAccepted(): void;
  }): Promise<unknown>;
  /** The thread's queue has the message with this number. */
  queuedSend(sessionKey: string, clientRef: string): boolean;
  /** … and no turn has it yet. */
  waitingSend(sessionKey: string, clientRef: string): boolean;
  /** Take the message with this number out of the thread's queue, or its person's line, when no turn has it yet. */
  recallSend(sessionKey: string, clientRef: string): boolean | Promise<boolean>;
  /** `ChatHost.pullState`. */
  pullState(url: string): string | undefined;
  /** A permission prompt that is still open, whole. */
  prompt(approvalId: string): Promise<PendingApproval | null>;
  /** The buttons of a task's card, and all that is asked at a press. The answer is why not. */
  press: {
    allow(
      sessionKey: string,
      approvalId: string,
      thread: PermissionPromptTarget,
      yes: SpokenYes,
    ): Promise<string | undefined>;
    goOn(sessionKey: string, goal: { goalId: string; decisionId: string }, yes: SpokenYes): Promise<string | undefined>;
    startPlan(sessionKey: string, revision: number, yes: SpokenYes): Promise<string | undefined>;
  };
  reopen: ChatHost['reopen'];
  leaveFor: ChatHost['leaveFor'];
  nameOf(userId: string): string;
  langOf: ChatHost['langOf'];
  account(userId: string): Promise<{ env: HostToolTurnInput['env'] }>;
  /** `effort`: another one than the chat's own. */
  modelOf(project: Project, userId: string, effort?: string): Pick<HostToolTurnInput, 'model' | 'effort'>;
  think(input: Parameters<ChatHost['think']>[0]): Promise<HostToolTurnResult>;
  heard(projectId: string, growing: boolean): void;
  reads: ChatHost['reads'];
  /** Whether a person is told in Slack of what waits for them. */
  hears(userId: string): boolean;
  /** A Slack DM. `message` is asked for once there is a place for it: none, and nothing is sent. */
  tell(userId: string, message: () => { text: string; blocks: object[] } | undefined): Promise<unknown>;
  /** The project's page, with its host; none while no page is up. */
  pageOf(projectId: string): string | undefined;
}

const recordOf = (project: Project, taskId: string): ProjectTask | undefined =>
  projectVault()
    .tasks(project.id)
    .find((record) => record.taskId === taskId);

/** A question as the chat's model reads it, with the answers it offers. */
const questionText = (asked: readonly Pick<UserChoiceQuestion, 'question' | 'context' | 'choices'>[]): string =>
  asked
    .map(({ question: asked, context, choices }) =>
      [
        asked,
        context,
        ...choices.map(({ label, description }) => `- ${[label, description].filter(Boolean).join(': ')}`),
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .join('\n\n');

/** What everyone may know of a call: its tool, and what of it cannot be undone. The call itself may hold a secret. */
const permitText = ({ toolName, irreversible }: DashboardPermissionRequest): string =>
  [toolName, irreversible].filter(Boolean).join(' · ');

/** The question a session is stopped at; of a form that is answered in parts, what is left of it. */
function questionOf(session: LiveSession): TaskWait | undefined {
  const { pendingChoice, pendingQuestion, questionTurnId, questionAskedAt } = session.actionPanel ?? {};
  const question = pendingQuestion ?? pendingChoice?.question;
  if (session.activityState !== 'waiting' || !question) return undefined;
  const asked = question.type === 'user_choices' ? openQuestionsOf(session, question.questions) : [question];
  // What stands over the questions of a form says what they are for: it weighs as much as they do.
  const head = question.type === 'user_choices' ? [question.title, question.description] : [];
  const whole = (questions: Parameters<typeof questionText>[0]): string =>
    [...head, questionText(questions)].filter(Boolean).join('\n\n');
  const text = whole(asked);
  // By the turn that asked, and what is still open of it: the same words asked again are another question.
  const turn = pendingChoice?.turnId ?? questionTurnId;
  const parts = pendingChoice?.formIds?.length ? pendingChoice.formIds : undefined;
  const at = pendingChoice?.createdAt ?? questionAskedAt;
  // One turn can ask twice, one after the other.
  const id =
    turn && !parts
      ? [turn, ...(at ? [at] : [])].join('@')
      : createHash('sha256')
          .update(JSON.stringify([turn, parts, text]))
          .digest('hex');
  const choices = asked.flatMap((each) => each.choices.map(({ label }) => label));
  // Of a form that is answered in part all of it counts: the last answer lets it happen.
  const everyOne = question.type === 'user_choices' ? question.questions : asked;
  const reversible = everyOne.some((each) => each.reversible === false)
    ? { reversible: false }
    : everyOne.every((each) => each.reversible === true)
      ? { reversible: true }
      : {};
  const weighs = everyOne
    .flatMap(({ blockedWork, stakes, reversibleWhy }) => [blockedWork, stakes, reversibleWhy])
    .filter(Boolean)
    .join('\n');
  const all = question.type === 'user_choices' ? whole(question.questions) : text;
  const form = parts ? (turn ?? createHash('sha256').update(all).digest('hex')) : undefined;
  return {
    ...{ kind: 'question', id, text, choices },
    ...reversible,
    ...(weighs ? { weighs } : {}),
    ...(all === text ? {} : { all }),
    ...(form ? { form } : {}),
    ...(at ? { at } : {}),
    ...(session.currentInitiatorId ? { by: session.currentInitiatorId } : {}),
  };
}

/** What a task waits for a person with, the one that is answered first at the front. */
export function waitsOf({ session, card }: { session: LiveSession; card: Card }): TaskWait[] {
  // Its turn is over then: a permission that is still on the card was answered a moment ago.
  const question = questionOf(session);
  if (question) return [question];
  const waits = (card.pendingPermissions ?? []).map((permission): TaskWait => {
    // Only the one it was raised for may answer it.
    const by = permission.requesterId ?? session.currentInitiatorId;
    const { approvalId: id, createdAt: at } = permission;
    return { kind: 'permission', id, text: permitText(permission), ...(at ? { at } : {}), ...(by ? { by } : {}) };
  });
  // Neither is a question in words.
  const { pendingGoalDecision: goal } = card;
  if (goal) {
    const text = 'whether its goal goes on after so many turns';
    waits.push({
      kind: 'permission',
      id: goal.decisionId,
      text,
      about: goal.objective.slice(0, ABOUT_MAX),
      card: 'goal',
      at: goal.askedAt,
      by: goal.ownerId,
      told: true,
    });
  }
  const { taskPlan: plan } = session;
  if (plan?.state === 'awaiting' && session.activityState !== 'working') {
    const at = plan.plan?.submittedAt ?? plan.updatedAt;
    const text = 'whether its plan may start';
    const about = plan.plan?.summary.slice(0, ABOUT_MAX);
    waits.push({
      ...{ kind: 'permission', id: `plan:${plan.revision}`, text, card: 'plan' },
      ...(about ? { about } : {}),
      ...(at ? { at } : {}),
    });
  }
  return waits;
}

export function waitOf(live: Parameters<typeof waitsOf>[0]): TaskWait | undefined {
  const [first, ...rest] = waitsOf(live);
  const more = rest.filter(({ kind, card }) => kind === 'permission' && !card).map(({ id, text }) => ({ id, text }));
  return first && { ...first, ...(more.length ? { more } : {}) };
}

/** The channel, model and effort of a new task: the project's own where the person can use them, else their own. */
function placeOf(project: Project, context: NewTaskContext) {
  const own = project.channelId && context.channels.find(({ id }) => id === project.channelId);
  if (project.channelId && !own && isPrivateTask(project.channelId)) {
    // Elsewhere others would read what this project keeps to a private channel.
    return '프로젝트의 비공개 채널에 작업 스레드를 만들 수 없습니다. 시키는 사람과 봇이 그 채널에 있는지 확인해 주세요';
  }
  const channelId = own ? own.id : context.defaultChannelId;
  if (!channelId) return '작업 스레드를 만들 Slack 채널이 없습니다. 저장소가 연결된 채널에 먼저 들어가 주세요';
  const named = (nickname: string | undefined) => context.models.find((each) => each.nickname === nickname);
  const model = named(project.model) ?? named(context.defaultModel) ?? context.models[0];
  if (!model) return '쓸 수 있는 모델이 없습니다. 잠시 뒤에 다시 시도해 주세요';
  const wanted = project.effort ?? context.defaultEffort;
  const levels = model.effortLevels;
  const effort = levels?.length && !levels.includes(wanted) ? clampEffortToSupported(levels, wanted) : wanted;
  return { channelId, nickname: model.nickname, model: model.model, effort };
}

const filesOf = (files: readonly ChatFileData[]) => files.map(({ name, mimetype, data }) => ({ name, mimetype, data }));

const sendOf = (order: ChatOrder): ProjectOrderSend => ({
  id: order.id,
  title: order.title,
  ...(order.letInBy ? { letInBy: order.letInBy } : {}),
  // Nor does the count of automatic runs start again with what the project decided by itself.
  ...(order.own || order.decided ? { own: true as const } : {}),
  ...(order.answers ? { answers: true as const } : {}),
});

export function createChatHost(deps: ChatHostDeps): ChatHost {
  const conversationOf = (taskId: string): string | undefined => {
    const live = deps.live(taskId)?.session.conversationId;
    if (live) return live;
    const membership = projectVault().membershipOf(taskId);
    return membership?.kind === 'project' ? recordOf(membership.project, taskId)?.conversationId : undefined;
  };

  return {
    board: deps.board,
    goesOn: (taskId) => {
      const live = deps.live(taskId);
      return !!live && deps.goesOn(live.key);
    },
    waitsFor: (taskId) => {
      const live = deps.live(taskId);
      return live && waitOf(live);
    },
    callOf: async (taskId, approvalId, userId) => {
      const live = deps.live(taskId);
      return live && deps.callOf(live.key, approvalId, userId);
    },
    answerCall: async (taskId, approvalId, userId, decision, on) => {
      const live = deps.live(taskId);
      if (!live) return { ok: false, gone: true, message: 'The task is closed.' };
      return deps.answerCall(live.key, approvalId, userId, decision, on);
    },
    now: (task) => taskNowOf(task, deps.live(task.taskId)),
    request: async (userId, project, task, { method, path, body }, stands) => {
      const key = deps.live(task.taskId)?.key ?? '';
      const url = path.startsWith('/api')
        ? path.replace(':project', encodeURIComponent(project.id))
        : `/api/dashboard/session/${encodeURIComponent(key)}${path}`;
      const answer = await deps.request(userId, method, url, body, stands);
      const { error, message, unfulfilled } = answer.body;
      // The route was heard, and what was asked for did not come about: a message taken back that had just been read.
      if (unfulfilled === true) return { ok: false, message: typeof message === 'string' ? message : '(unfulfilled)' };
      if (answer.status < 400) return { ok: true, body: answer.body };
      return { ok: false, message: typeof error === 'string' && error ? error : `(${answer.status})` };
    },
    outside: deps.outside,
    takeIn: deps.takeIn,
    takeOut: deps.takeOut,
    madeBy: (taskId) => {
      const conversationId = conversationOf(taskId);
      if (!conversationId) return [];
      const seen = new Set<string>();
      return deps
        .sentFrom(conversationId)
        .filter(({ key, id }) => !seen.has(key ?? id) && !!seen.add(key ?? id))
        .slice(0, MADE_SHOWN)
        .flatMap(({ id, kind, name, title, url, stored }): ChatResult[] => {
          const about = { taskId, kind, title: title || name };
          if (stored) return [{ ...about, artifact: { id, conversationId } }];
          return url ? [{ ...about, url }] : [];
        });
    },
    waitsOf: (taskId) => {
      const live = deps.live(taskId);
      return live ? waitsOf(live) : [];
    },
    permitsOf: async (taskId) => {
      const live = deps.live(taskId);
      if (!live) return [];
      const { pendingPermissions = [], pendingGoalDecision: goal } = live.card;
      const read = waitsOf(live).map(async ({ kind, id, text, about, at, card }): Promise<TaskPermit[]> => {
        if (kind !== 'permission') return [];
        const permit = { id, text, ...(about ? { about } : {}), ...(at ? { at } : {}) };
        if (card) return [{ ...permit, card, ...(card === 'goal' && goal?.ownerId ? { by: goal.ownerId } : {}) }];
        const asked = pendingPermissions.find((each) => each.approvalId === id);
        const pending = asked && (await deps.prompt(id));
        if (!pending) return [];
        return [
          {
            ...permit,
            ...(asked.requesterId ? { by: asked.requesterId } : {}),
            ...(asked.irreversible ? { irreversible: true } : {}),
            ...(pending.advice?.recommendation === 'deny' ? { advisedAgainst: true } : {}),
            call: { tool: pending.tool_name, input: pending.input },
          },
        ];
      });
      return (await Promise.all(read)).flat();
    },
    permit: async (taskId, { id, card }, yes) => {
      const live = deps.live(taskId);
      if (!live) return GONE;
      const { key, session } = live;
      const { pendingGoalDecision: goal } = live.card;
      if (!yes.stands()) return NO_MORE;
      if (card === 'goal') return goal?.decisionId === id ? deps.press.goOn(key, goal, yes) : GONE;
      if (card === 'plan') {
        const revision = session.taskPlan?.revision;
        return id === `plan:${revision}` ? deps.press.startPlan(key, revision as number, yes) : GONE;
      }
      const thread = { channel: session.channelId, ...(session.threadTs ? { threadTs: session.threadTs } : {}) };
      return deps.press.allow(key, id, thread, yes);
    },
    lastAnswer: async (taskId) => {
      const conversationId = conversationOf(taskId);
      return conversationId ? readLatestFinal(deps.readWorkLog, conversationId) : undefined;
    },
    lastSaid: async (taskId) => {
      const conversationId = conversationOf(taskId);
      if (!conversationId) return [];
      const turns = (await deps.readTurns(conversationId)).filter(
        // A person may quote such a run: their own words stay.
        (turn) =>
          turn.role === 'user' &&
          !turn.compact &&
          (turn.origin?.by === 'user' || unfinishedRunOf(turn.rawContent) === undefined),
      );
      return turns.slice(-SAID_SHOWN).map((turn) => ({
        at: turn.timestamp,
        by: turn.origin?.by === 'system' ? 'the bot' : turn.userId ? deps.nameOf(turn.userId) : 'someone',
        text: saidIn(turn.rawContent, turn.clientRef).slice(0, SAID_MAX),
      }));
    },
    linkOf: (project, taskId) => `/dashboard/projects/${project.id}#task=${encodeURIComponent(taskId)}`,

    startTask: async (project, order, files, goes): Promise<OrderSent> => {
      const context = await deps.newTasks.context(order.userId, { fresh: true });
      const place = placeOf(project, context);
      // It was meant for a private channel, also when that is out of reach: what is said of it stays with who may know.
      if (typeof place === 'string' && isPrivateTask(project.channelId)) goes(project.channelId as string);
      const no = typeof place === 'string' ? place : goes(place.channelId);
      if (typeof place === 'string' || no) return { state: 'refused', message: no ?? '' };
      try {
        const started = await deps.newTasks.start(order.userId, {
          requestId: order.id,
          prompt: order.text,
          ...place,
          autogoal: context.autogoalDefault,
          autoz: false,
          attachments: filesOf(files),
          projectId: project.id,
          projectOrder: sendOf(order),
        });
        deps.launched(started.sessionKey);
        const taskId = deps.taskAt(started.sessionKey);
        return started.status === 'running'
          ? { state: 'sent', threadKey: started.sessionKey, ...(taskId ? { taskId } : {}) }
          : { state: 'unknown', threadKey: started.sessionKey };
      } catch (error) {
        // Its words are for the person who asked, and nothing started.
        if (error instanceof NewTaskError) return { state: 'refused', message: error.message };
        throw error;
      }
    },

    sendToTask: async (_project, order, files, stands): Promise<OrderSent> => {
      const { taskId = '' } = order;
      const live = deps.live(taskId);
      if (!live) return { state: 'refused', message: '그 작업은 지금 지시를 받을 수 없습니다' };
      const stillFits = () => {
        const now = deps.live(taskId);
        return stands() && !!now && fitsWait(order, waitOf(now));
      };
      const took = { state: 'sent' as const, taskId, threadKey: live.key };
      const not = { state: 'refused' as const, message: NOT_TAKEN };
      let late: (end: typeof took | typeof not) => void = () => {};
      const later = new Promise<typeof took | typeof not>((resolve) => (late = resolve));
      const handed = await handOver(
        (onAccepted) =>
          deps.send({
            sessionKey: live.key,
            text: order.text,
            userId: order.userId,
            files: filesOf(files),
            order: sendOf(order),
            stillFits,
            onAccepted,
          }),
        TAKE_MS,
        logger,
        (end) => late(end === 'taken' ? took : not),
      );
      return handed === 'timeout' ? { state: 'unknown', later } : handed === 'taken' ? took : not;
    },

    recall: ({ id, taskId = '', threadKey = deps.live(taskId)?.key }) => !!threadKey && deps.recallSend(threadKey, id),
    inLine: (project, { id, taskId = '', threadKey = deps.live(taskId)?.key }) =>
      (!!threadKey && deps.queuedSend(threadKey, id)) ||
      waitingInLine(project).some(({ message }) => message?.dashboardClientRef === id),
    isUnread: (project, { id, taskId = '', threadKey = deps.live(taskId)?.key }) =>
      (!!threadKey && deps.waitingSend(threadKey, id)) ||
      waitingInLine(project).some(({ message }) => message?.dashboardClientRef === id),
    pullState: deps.pullState,

    findOrder: async (project, order) => {
      const waits = waitingInLine(project).find(({ message }) => message?.dashboardClientRef === order.id);
      if (waits) return { threadKey: waits.sessionKey, ...(order.taskId ? { taskId: order.taskId } : {}) };
      const records = projectVault()
        .tasks(project.id)
        .filter((record) => (order.taskId ? record.taskId === order.taskId : record.joinedAt >= order.at));
      for (const { taskId, sessionKey, conversationId, took } of records) {
        const found = { taskId, threadKey: sessionKey };
        if (took?.includes(order.id) || deps.queuedSend(sessionKey, order.id)) return found;
        if (conversationId && (await deps.readTurns(conversationId)).some((turn) => turn.clientRef === order.id)) {
          return found;
        }
      }
      return undefined;
    },

    reopen: deps.reopen,
    leaveFor: deps.leaveFor,
    nameOf: deps.nameOf,
    langOf: deps.langOf,
    account: async (project, userId) => ({ ...(await deps.account(userId)), ...deps.modelOf(project, userId) }),
    think: deps.think,
    reads: deps.reads,
    remind: async (project, userId, waits, still = () => true) => {
      if (!deps.hears(userId)) return;
      const page = deps.pageOf(project.id);
      const linkOf = (taskId: string) => page && `${page}#task=${encodeURIComponent(taskId)}`;
      await deps.tell(userId, () => {
        // Slack takes its time: they may have answered, or may not see it any more, or the project was put away.
        if (!still()) return undefined;
        const tasks = byNumber(deps.board(project));
        const open = waits.flatMap((each): Reminder[] => {
          const task = tasks.get(each.taskId);
          const live = deps.live(each.taskId);
          const isIt = ({ id, form = id, kind, at }: TaskWait) =>
            form === each.wait && kind === each.kind && at === each.at;
          const wait = live && waitsOf(live).find(isIt);
          if (!task || !wait || !deps.reads(project, userId, task)) return [];
          // Of a form that is answered in part only what is still open.
          return [each.kind === 'question' ? { ...each, text: wait.text } : each];
        });
        return open.length && deps.hears(userId) ? reminderMessage(project.name, open, linkOf, page) : undefined;
      });
    },
    ask: async (project, userId, { text, ...question }) =>
      deps.think({
        ...question,
        ...(await deps.account(userId)),
        ...deps.modelOf(project, userId, ASK_EFFORT),
        userId,
        server: 'reader',
        tools: [],
        content: [{ type: 'text', text }],
        maxSteps: 1,
      }),
    changed: (projectId) => deps.heard(projectId, false),
    growing: (projectId) => deps.heard(projectId, true),
  };
}
