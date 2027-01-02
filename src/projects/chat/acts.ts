/**
 * What a person can do with a task, for its project's chat to do for them (.prd/50 O30). Each act is one request to the
 * route the task's own screen uses, asked as that person (`ChatHost.ask`): the same checks and the same refusals, and
 * nothing they could not do themselves.
 *
 * An act that ends work, loses something or goes on without them needs their word (`needsWord`): they ordered it, in this
 * message or before, or they press the button it is offered with. The others are done when the person who speaks wants
 * them. Nobody speaks: everything needs a word.
 */

type Json = Record<string, unknown>;
export interface Ask {
  method: 'GET' | 'POST';
  /** After `/api/dashboard/session/<key>`, or whole when it starts with `/api`. */
  path: string;
  body?: object;
}

/** What the acts need to know of the task as it is now. */
export interface TaskNow {
  taskId: string;
  sessionKey?: string;
  conversationId?: string;
  title: string;
  model?: string;
  effort?: string;
  efforts?: readonly string[];
  starred?: boolean;
  /** The number of the turn that runs, or ran last. */
  turn?: number;
  /** One runs now. */
  busy?: true;
  /** `place`: a paused goal may still be the task's current one, or lie with those put aside. */
  goals: {
    id: string;
    objective: string;
    state: 'active' | 'paused' | 'queued' | 'complete';
    place?: 'current' | 'queued' | 'paused';
    /** It failed again for the same reason, and its person was asked what to do next. */
    stalled?: true;
  }[];
  goalDecision?: { goalId: string; decisionId: string; objective: string; why?: string; at?: number };
  plan?: { revision: number; state: string; summary?: string; at?: number };
  /** What the task has asked its person to do with their own hands. */
  byHand: { id: string; title: string }[];
  /** Messages that wait for the turn that runs. */
  queue: { id: string; text: string; epoch: number }[];
  turnEpoch: number;
  /**
   * Instructions of others that wait for its owner. `revision`: how many of theirs it shows; an answer is for those, and
   * not for one that came since.
   */
  letIn: { id: string; from: string; text: string; revision: number }[];
  /** It waits in its person's own line for another task to end. */
  line?: string;
}

/** What an act may be given. The tool's own fields. */
export interface ActArgs {
  value?: string;
  id?: string;
  /**
   * What the host writes under a `value` the person did not write themselves (`tells: 'order'`): who reads it takes it for
   * the project's then, and no word of theirs is signed with it.
   */
  note?: string;
}

/** The one thing of a task an act is about, as it was when somebody was asked or read. */
export interface Aim {
  /** Another one: it is not that any more. */
  pin: string;
  /** What it says, where the act's own name does not tell which of several it is. */
  shown?: string;
  /** When it came up, where that is known: words from before mean it only as a rule does. */
  at?: number;
}

export interface Act {
  /** For the model: what it does, and what it takes. */
  about: string;
  /** What a person has to have said; none: it is done when whoever speaks wants it. */
  needsWord?: true;
  /** The same for whoever looks whether the words say it (`reader.ts`); none: `about`, up to its first `;`. */
  reads?: string;
  /** For the page: what was done, and the question it is offered with. */
  name: string;
  offer: string;
  /** Its `value` is read in the task: nothing of a private one goes there. `order`: and is done there. */
  tells?: 'name' | 'order';
  /** The request, or why there is none. `known`: what an earlier read of the act found. */
  ask(now: TaskNow, args: ActArgs, known?: Json): Ask | string;
  /** Read first: what the request is made of. */
  first?(now: TaskNow): Ask;
  /** Of an act that needs a word, and is about one thing among others or one that changes. */
  aim?(now: TaskNow, args: ActArgs, known?: Json): Aim | undefined;
}

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const post = (path: string, body: object = {}): Ask => ({ method: 'POST', path, body });
const NO_ID = 'Say in `id` which one: `read_task` with `part` names them.';
const NO_VALUE = 'Say it in `value`.';

/** The value as it goes into the task. */
const written = ({ value = '', note }: ActArgs): { text: string; unsigned?: true } => ({
  text: note ? `${value.trim()}\n\n${note}` : value.trim(),
  ...(note ? { unsigned: true as const } : {}),
});

const goalOf = (now: TaskNow, id: string | undefined, state?: string) =>
  now.goals.find((goal) => (id ? goal.id === id : goal.state === (state ?? 'active')));
const aimAt = (item: { id: string } | undefined, shown: string | undefined, version = ''): Aim | undefined =>
  item && { pin: `${item.id} ${version} ${shown ?? ''}`, ...(shown ? { shown } : {}) };
const goalAim =
  (state?: string) =>
  (now: TaskNow, { id }: ActArgs): Aim | undefined => {
    const goal = goalOf(now, id, state);
    // Where it stands as well: one that waited and runs by now is another thing to drop.
    return aimAt(goal, goal?.objective, goal?.state);
  };
const itemOf = ({ queue }: TaskNow, id: string | undefined) =>
  queue.find((each) => each.id === id) ?? (id ? undefined : queue[0]);
const queueAct =
  (op: string) =>
  (now: TaskNow, args: ActArgs): Ask | string => {
    const item = itemOf(now, args.id);
    if (!item) return now.queue.length ? NO_ID : 'Nothing waits in it.';
    if (op === 'edit' && !args.value?.trim()) return NO_VALUE;
    const at = { epoch: item.epoch, turnEpoch: now.turnEpoch };
    return post(`/queue/${encodeURIComponent(item.id)}/${op}`, op === 'edit' ? { ...at, ...written(args) } : at);
  };
const goalAct =
  (action: 'pause' | 'resume', from: string) =>
  (now: TaskNow, { id }: ActArgs): Ask | string => {
    const goal = goalOf(now, id, from);
    return goal ? post('/goal', { action, goalId: goal.id }) : 'It has no such goal.';
  };
const decide =
  (decision: 'continue' | 'cancel') =>
  ({ goalDecision }: TaskNow): Ask | string =>
    goalDecision
      ? post('/goal-decision', { goalId: goalDecision.goalId, decisionId: goalDecision.decisionId, decision })
      : 'It does not ask whether its goal goes on.';
const decisionAim = ({ goalDecision }: TaskNow): Aim | undefined =>
  goalDecision && {
    ...{ pin: goalDecision.decisionId, shown: goalDecision.objective },
    ...(goalDecision.at ? { at: goalDecision.at } : {}),
  };
/** One message that waits in the line: when it has gone, another of the same task is another thing. */
const lineAim = ({ line }: TaskNow): Aim | undefined => (line ? { pin: line } : undefined);
const planAim = ({ plan }: TaskNow): Aim | undefined =>
  plan && {
    pin: String(plan.revision),
    ...(plan.summary ? { shown: plan.summary } : {}),
    ...(plan.at ? { at: plan.at } : {}),
  };
const planAct =
  (decision: 'start' | 'cancel') =>
  ({ plan }: TaskNow): Ask | string =>
    plan?.state === 'awaiting' ? post('/plan', { decision, revision: plan.revision }) : 'No plan of it waits.';
const oneOf = <T extends { id: string }>(all: readonly T[], id: string | undefined): T | undefined =>
  id ? all.find((each) => each.id === id) : all.length === 1 ? all[0] : undefined;
const byHandAim = ({ byHand: all }: TaskNow, { id }: ActArgs): Aim | undefined => {
  const item = oneOf(all, id);
  return aimAt(item, item?.title);
};
const byHand =
  (status: 'done' | 'failed') =>
  ({ byHand: all }: TaskNow, { id }: ActArgs): Ask | string => {
    const item = oneOf(all, id);
    return item ? post('/user-action', { id: item.id, status }) : all.length ? NO_ID : 'It asks for nothing by hand.';
  };
const letInAim = ({ letIn: all }: TaskNow, { id }: ActArgs): Aim | undefined => {
  const item = oneOf(all, id);
  return aimAt(item, item && `${item.from}: ${item.text}`, String(item?.revision));
};
const letIn =
  (decision: 'approve' | 'deny') =>
  ({ letIn: all }: TaskNow, { id }: ActArgs): Ask | string => {
    const item = oneOf(all, id);
    if (!item) return all.length ? NO_ID : 'None waits.';
    const { id: requestId, revision } = item;
    return post('/instruction-approval', { requestId, decision, revision });
  };
const processOf = (known: Json | undefined, id: string | undefined) => {
  type One = { pid: number; startToken: string; name?: string; command?: string };
  const { processes } = (known?.session ?? {}) as { processes?: One[] };
  return processes?.find(({ pid }) => String(pid) === id);
};
const processAct =
  (op: 'pause' | 'resume') =>
  (_now: TaskNow, { id }: ActArgs, known?: Json): Ask | string => {
    const found = processOf(known, id);
    return found ? post(`/processes/${found.pid}/${op}`, { startToken: found.startToken }) : NO_ID;
  };

interface Point {
  anchor: string;
  label: string;
  text?: string;
  at?: number;
}
/** The points a conversation can go back to, the newest last, each with its number. */
export function pointsOf(view: Json): (Point & { source: 'input' | 'worklog'; n: number })[] {
  const inputs = (Array.isArray(view.inputs) ? view.inputs : []) as Point[];
  return [...inputs]
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    .map(({ anchor, label, text, at }, i) => ({ anchor, label, text, at, source: 'input', n: i + 1 }));
}
const pointAt = (known: Json | undefined, id: string | undefined) =>
  pointsOf(known ?? {}).find((point) => String(point.n) === id || point.anchor === id);

/**
 * What a person types into a task's field that is no instruction: whole, with nothing behind it that the task would read as
 * their words. So no `%nogoal`, which is there for an instruction.
 */
const COMMANDS =
  /^\/?(compact( --yes)?|context|queue|autocompact( [\w.-]{1,24})?)$|^%((verbosity|thinking|thinking_summary|model|effort)( [\w.[\]-]{1,60})?)?$/i;
const LINK = /^(issue|pr|doc) https?:\/\/\S+$/i;

export const ACTS = {
  model: {
    about: 'change its model; value: the model’s nickname',
    name: '모델 변경',
    offer: '모델을 바꿀까요?',
    ask: (_now, { value }) => (value ? post('/model', { model: value }) : NO_VALUE),
  },
  effort: {
    about: 'change its effort; value: one of its levels',
    name: '추론 강도 변경',
    offer: '추론 강도를 바꿀까요?',
    ask: (_now, { value }) => (value ? post('/effort', { effort: value }) : NO_VALUE),
  },
  title: {
    about: 'give it another title; value: the title',
    tells: 'name',
    name: '제목 변경',
    offer: '제목을 바꿀까요?',
    ask: (_now, { value }) => (value?.trim() ? post('/title', { title: value.trim() }) : NO_VALUE),
  },
  star: {
    about: 'pin it on the board, and keep it awake',
    name: '즐겨찾기',
    offer: '즐겨찾기할까요?',
    ask: () => post('/star', { starred: true }),
  },
  unstar: {
    about: 'unpin it',
    name: '즐겨찾기 해제',
    offer: '즐겨찾기를 풀까요?',
    ask: () => post('/star', { starred: false }),
  },
  stop: {
    about: 'stop what it does now, and its goal with it; it can take more afterwards',
    needsWord: true,
    name: '하던 일 멈춤',
    offer: '하던 일을 멈출까요?',
    // Its goal stops with it: one that was set since is another thing to stop.
    aim: ({ turn, goals }) => {
      const goal = goals.find(({ state }) => state === 'active');
      return { pin: JSON.stringify([turn, goal?.id]), ...(goal ? { shown: goal.objective } : {}) };
    },
    ask: ({ taskId, turn, goals }) => {
      const goal = goals.find(({ state }) => state === 'active');
      return post('/stop', {
        task: taskId,
        ...(turn === undefined ? {} : { turn }),
        ...(goal ? { pauseGoalId: goal.id } : {}),
      });
    },
  },
  close: {
    about: 'end the task by force and close its card; it can be opened again',
    needsWord: true,
    name: '작업 종료',
    offer: '작업을 종료할까요?',
    ask: () => post('/close'),
  },
  trash: {
    about: 'put it in the bin',
    needsWord: true,
    name: '휴지통으로 이동',
    offer: '휴지통으로 옮길까요?',
    ask: () => post('/trash'),
  },
  reopen: {
    about: 'open a closed one again, without telling it anything',
    name: '다시 열기',
    offer: '다시 열까요?',
    ask: ({ taskId }) => post(`/api/projects/:project/tasks/${encodeURIComponent(taskId)}/reopen`),
  },
  rollback: {
    about: 'take its conversation back to just before an input; id: the number of the point (`part: rollback`)',
    needsWord: true,
    name: '대화 되돌리기',
    offer: '대화를 되돌릴까요?',
    aim: (_now, { id }, known) => {
      const point = pointAt(known, id);
      return point && { pin: point.anchor, shown: point.label };
    },
    first: () => ({ method: 'GET', path: '/rollback-points' }),
    ask: (_now, { id }, known) => {
      const point = pointAt(known, id);
      if (!point) return NO_ID;
      const { anchor, label, source, at, text } = point;
      return post('/rollback', {
        anchor,
        label: cut(label, 300),
        source,
        ...(at === undefined ? {} : { at }),
        ...(text ? { text: text.slice(0, 4_000) } : {}),
      });
    },
  },
  rollback_cancel: {
    about: 'take back a rollback that waits for its next turn',
    name: '되돌리기 취소',
    offer: '되돌리기를 취소할까요?',
    ask: () => post('/rollback', { cancel: true }),
  },
  rollback_redo: {
    about: 'undo the last rollback',
    name: '되돌린 대화 복원',
    offer: '되돌린 대화를 다시 살릴까요?',
    ask: () => post('/rollback', { redo: true }),
  },
  fork: {
    about:
      'start another task that knows all this one knows; value: what the new one is to do; id: only up to this point (`part: rollback`)',
    tells: 'order',
    name: '작업 복제',
    offer: '작업을 복제할까요?',
    aim: (_now, { id }, known) => {
      const point = id ? pointAt(known, id) : undefined;
      return point && { pin: point.anchor, shown: point.label };
    },
    first: () => ({ method: 'GET', path: '/rollback-points' }),
    ask: (_now, args, known) => {
      const { id, value } = args;
      if (!value?.trim()) return NO_VALUE;
      const point = id ? pointAt(known, id) : undefined;
      if (id && !point) return NO_ID;
      const { text: message, ...by } = written(args);
      return post('/fork', { message, ...by, ...(point ? { anchor: point.anchor } : {}) });
    },
  },
  goal_add: {
    about: 'give it a goal to work towards by itself; value: the goal',
    tells: 'order',
    name: '목표 추가',
    offer: '목표를 더할까요?',
    ask: ({ goalDecision, goals }, args) => {
      // The route takes another goal for a yes to that, and only its person may give it.
      if (goalDecision) return 'It waits for a yes to whether its goal goes on. That comes first.';
      // Another goal counts as its person's word on that one, and starts it again.
      if (goals.some(({ stalled }) => stalled))
        return 'Its goal has stopped over the same failure twice, and another one would start that again. Its person says first what becomes of it.';
      const { text: objective, ...by } = written(args);
      return args.value?.trim() ? post('/goal', { action: 'add', objective, ...by }) : NO_VALUE;
    },
  },
  goal_edit: {
    about: 'change a goal that waits; id, value',
    tells: 'order',
    name: '목표 수정',
    offer: '목표를 고칠까요?',
    ask: (now, args) => {
      const goal = goalOf(now, args.id, 'queued');
      if (!goal) return 'It has no such goal.';
      const { text: objective, ...by } = written(args);
      return args.value?.trim() ? post('/goal', { action: 'edit', goalId: goal.id, objective, ...by }) : NO_VALUE;
    },
  },
  goal_move: {
    about: 'move a goal that waits; id, value: its place, from 0',
    name: '목표 순서 변경',
    offer: '목표의 순서를 바꿀까요?',
    ask: (now, { id, value }) => {
      const goal = goalOf(now, id, 'queued');
      return goal && /^\d{1,3}$/.test(value ?? '')
        ? post('/goal', { action: 'move', goalId: goal.id, to: Number(value) })
        : NO_ID;
    },
  },
  goal_pause: {
    about: 'pause its goal',
    needsWord: true,
    reads: 'pause its goal',
    name: '목표 멈춤',
    offer: '목표를 멈출까요?',
    aim: goalAim('active'),
    ask: goalAct('pause', 'active'),
  },
  goal_resume: {
    about: 'go on with a paused goal; id',
    name: '목표 재개',
    offer: '목표를 이어 갈까요?',
    ask: goalAct('resume', 'paused'),
  },
  goal_delete: {
    about: 'drop a goal; id',
    needsWord: true,
    reads: 'drop one of its goals',
    name: '목표 삭제',
    offer: '목표를 지울까요?',
    aim: goalAim(),
    ask: (now, { id }) => {
      const goal = goalOf(now, id);
      return goal ? post('/goal', { action: 'delete', goalId: goal.id, expect: goal.place }) : 'It has no such goal.';
    },
  },
  goal_continue: {
    about: 'say yes when it asks whether its goal goes on',
    needsWord: true,
    reads: 'let its goal go on',
    name: '목표 계속',
    offer: '목표를 계속할까요?',
    aim: decisionAim,
    ask: decide('continue'),
  },
  goal_give_up: {
    about: 'say no to that',
    needsWord: true,
    reads: 'give up its goal',
    name: '목표 그만두기',
    offer: '목표를 그만둘까요?',
    aim: decisionAim,
    ask: decide('cancel'),
  },
  plan_start: {
    about: 'let its plan start',
    needsWord: true,
    reads: 'let its plan start',
    name: '계획대로 시작',
    offer: '계획대로 시작할까요?',
    aim: planAim,
    ask: planAct('start'),
  },
  plan_cancel: {
    about: 'turn its plan down',
    needsWord: true,
    reads: 'turn its plan down',
    name: '계획 취소',
    offer: '계획을 취소할까요?',
    aim: planAim,
    ask: planAct('cancel'),
  },
  by_hand_done: {
    about: 'what it asked its person to do by hand is done, as they said; id',
    needsWord: true,
    reads: 'tell it that the person has done what it asked them to do by hand',
    name: '직접 할 일 완료',
    offer: '직접 할 일을 마쳤나요?',
    aim: byHandAim,
    ask: byHand('done'),
  },
  by_hand_failed: {
    about: '… or did not work, as they said; id',
    needsWord: true,
    reads: 'tell it that what it asked the person to do by hand did not work',
    name: '직접 할 일 안 됨',
    offer: '직접 할 일이 안 됐나요?',
    aim: byHandAim,
    ask: byHand('failed'),
  },
  queue_now: {
    about: 'give it a waiting message now; id',
    name: '대기 중인 말 바로 전달',
    offer: '기다리는 말을 지금 전할까요?',
    ask: queueAct('promote'),
  },
  queue_edit: {
    about: 'change a waiting message; id, value',
    tells: 'order',
    name: '대기 중인 말 수정',
    offer: '기다리는 말을 고칠까요?',
    ask: queueAct('edit'),
  },
  queue_cancel: {
    about: 'take a waiting message out; id',
    needsWord: true,
    reads: 'take out a message that waits in it',
    name: '대기 중인 말 취소',
    offer: '기다리는 말을 뺄까요?',
    aim: (now, { id }) => {
      const item = itemOf(now, id);
      return aimAt(item, item?.text);
    },
    ask: queueAct('cancel'),
  },
  line_first: {
    about: 'let it go first in its person’s own line',
    needsWord: true,
    reads: 'let it go before the person’s other tasks',
    name: '먼저 진행',
    offer: '먼저 진행할까요?',
    aim: lineAim,
    ask: ({ line }) =>
      line ? post(`/api/dashboard/user-queue/${encodeURIComponent(line)}/bypass`) : 'It waits in no line.',
  },
  line_cancel: {
    about: 'take it out of that line: it does not start',
    needsWord: true,
    reads: 'not start it: take it out of the line it waits in',
    name: '대기 취소',
    offer: '대기를 취소할까요?',
    aim: lineAim,
    ask: ({ line }) =>
      line ? post(`/api/dashboard/user-queue/${encodeURIComponent(line)}/cancel`) : 'It waits in no line.',
  },
  let_in: {
    about: 'let in an instruction somebody else sent it; id',
    needsWord: true,
    reads: 'let in what somebody else told it to do',
    name: '다른 사람의 지시 허락',
    offer: '다른 사람의 지시를 허락할까요?',
    aim: letInAim,
    ask: letIn('approve'),
  },
  turn_away: {
    about: 'turn it down; id',
    needsWord: true,
    reads: 'turn down what somebody else told it to do',
    name: '다른 사람의 지시 거절',
    offer: '다른 사람의 지시를 거절할까요?',
    aim: letInAim,
    ask: letIn('deny'),
  },
  process_pause: {
    about: 'pause a process it runs; id: the pid',
    needsWord: true,
    name: '프로세스 일시중지',
    offer: '프로세스를 멈출까요?',
    first: () => ({ method: 'GET', path: '/processes' }),
    aim: (_now, { id }, known) => {
      const found = processOf(known, id);
      return (
        found && { pin: `${found.pid} ${found.startToken}`, shown: found.command || found.name || String(found.pid) }
      );
    },
    ask: processAct('pause'),
  },
  process_resume: {
    about: 'let it go on',
    name: '프로세스 재개',
    offer: '프로세스를 이어 실행할까요?',
    first: () => ({ method: 'GET', path: '/processes' }),
    ask: processAct('resume'),
  },
  start_over: {
    about: 'empty its conversation, which it then goes on without; value: `renew` keeps a summary, `new` nothing',
    needsWord: true,
    name: '대화 비우고 새로 시작',
    offer: '대화를 비우고 새로 시작할까요?',
    ask: ({ taskId, busy }, { value }) => {
      // The route says only that it heard the command: in the middle of a turn that is turned down in the thread.
      if (busy) return 'It is in the middle of something: stop it first.';
      return value === 'renew' || value === 'new' ? post('/command', { message: `/${value}`, task: taskId }) : NO_VALUE;
    },
  },
  link: {
    about:
      'write down an issue, a pull request or a document of it; value: `issue`, `pr` or `doc`, a space, its address',
    tells: 'name',
    name: '링크 추가',
    offer: '링크를 추가할까요?',
    ask: ({ taskId }, { value }) =>
      LINK.test(value?.trim() ?? '')
        ? post('/command', { message: `/link ${value?.trim()}`, task: taskId })
        : 'Say `issue`, `pr` or `doc` and its address.',
  },
  command: {
    about:
      'a command of the task’s own field, such as `/compact --yes`, `/context`, `%verbosity detail`, `%thinking off`; value. Its answer is in the thread',
    name: '명령 보내기',
    offer: '작업에 명령을 보낼까요?',
    ask: ({ taskId }, { value }) =>
      COMMANDS.test(value?.trim() ?? '')
        ? post('/command', { message: value?.trim(), task: taskId })
        : 'Not a command of a task.',
  },
} satisfies Record<string, Act>;

export type TaskActName = keyof typeof ACTS;

/** What is done with the project's list, and not with the task: no route of the task's own. */
export const LIST_ACTS = {
  take_in: {
    about: 'take tasks into this project; their ids: `find_tasks_outside`',
    needsWord: true,
    name: '프로젝트에 추가',
    offer: '이 작업을 프로젝트에 추가할까요?',
  },
  take_out: {
    about: 'take them out of it; they go on as ordinary tasks of their person',
    needsWord: true,
    name: '프로젝트에서 빼기',
    offer: '이 작업을 프로젝트에서 뺄까요?',
  },
} satisfies Record<string, Pick<Act, 'about' | 'needsWord' | 'reads' | 'name' | 'offer'>>;
export type ListActName = keyof typeof LIST_ACTS;

export type ActName = TaskActName | ListActName;
const ALL: Record<ActName, Pick<Act, 'about' | 'needsWord' | 'reads' | 'name' | 'offer' | 'tells'>> = {
  ...ACTS,
  ...LIST_ACTS,
};
export const ACT_NAMES = Object.keys(ALL) as [ActName, ...ActName[]];
export const isAct = (name: string): name is ActName => name in ALL;
export const isListAct = (name: ActName): name is ListActName => name in LIST_ACTS;
export const actOf = (name: ActName): Pick<Act, 'about' | 'needsWord' | 'reads' | 'name' | 'offer' | 'tells'> =>
  ALL[name];
export const taskActOf = (name: TaskActName): Act => ACTS[name];
/** For the page; one that a later version of the bot does not know is its number. */
export const actWords = (name: string): { name: string; offer?: string } => {
  if (!isAct(name)) return { name };
  const { name: done, offer } = ALL[name];
  return { name: done, offer };
};
/** What is done, in words that say all of it. `shown`: which one of the task's it is about. */
export const actReads = (name: ActName, { value }: ActArgs, shown?: string): string =>
  [ALL[name].reads ?? ALL[name].about.split(/[;:]/)[0].trim(), value, shown && `“${cut(shown, 600)}”`]
    .filter(Boolean)
    .join(': ');
/** Every act with what it takes, for the model. */
export const actsText = (): string => ACT_NAMES.map((name) => `${name}: ${ALL[name].about}`).join('\n');

/** What can be read of a task beyond `read_task`, by the route that gives it. */
export const PARTS = {
  conversation: 'all that was said in it, the newest first page; `before`: what came before that',
  work_log: 'what it did, step by step',
  changes: 'the files it changed',
  plan: 'its plan',
  rollback: 'the points its conversation can go back to, or be forked from',
  processes: 'the processes it runs',
  settings: 'its model, effort, goals, what waits in it, and which models there are',
} as const;
export type PartName = keyof typeof PARTS;
export const PART_NAMES = Object.keys(PARTS) as [PartName, ...PartName[]];
