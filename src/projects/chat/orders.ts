/**
 * Giving a task its order, once. It is written down before it is sent, and the number it has then goes along into the
 * task (`ProjectTask.orderId`, a turn's `clientRef`, a message that waits in a line). A bot that died in between looks
 * for that number when it is back: the order arrived, or it is sent now. The model is not asked to give it again.
 *
 * Whoever gives it — the model, a person's press on a suggestion, a bot that finishes what the last one began — the
 * same two things are asked here before it goes: whether all who read the task's conversation may read what the order
 * was made of, and whether the task waits for something else than this.
 *
 * An order may carry a person's approval (`ChatApproval`). One for a merge that comes after another task's is held here
 * and sent once that one is merged (`release`); a permission a task asks later for the very merge that was approved is
 * given here as well (`permitMerges`). Both are asked again, then, whether the person still may. A task that goes by an
 * approval that stands no more is told so in the same way: that is an order too, and is held until the task takes it.
 */

import { createHash } from 'node:crypto';
import { type DisplayLang, runWithDisplayLang, translateText, trIn } from '@soma/common/i18n';
import { Logger } from '../../logger';
import { byNumber, type ProjectTaskView } from '../board';
import { type Project, projectVault } from '../vault';
import { isPrivate, type Room, readersSee, seesTask } from './access';
import { APPROVAL_LASTS_MS, leaveToMerge } from './approvals';
import { writtenAt } from './ground';
import { type ChatFileData, type ChatHost, fitsWait, type OrderSent } from './port';
import { prKey } from './pull-requests';
import { type ChatApproval, type ChatOrder, type ChatStore, isOrderOf, type Retraction } from './store';
import { answerText, decidedText, earlierTaskText, orderText, sameWords, takenBackText } from './words';

const logger = new Logger('ProjectChatOrders');

/** An order nobody has found in its task for this long did not arrive. */
export const ORDER_LOST_MS = 10 * 60_000;
/** A starting point, not a measurement (.prd/50 O14). */
export const NEW_TASKS_PER_TURN = 8;

export interface OrderInput {
  /** `<turn>#<try>`, or a press. */
  runId: string;
  rootPostId: string;
  words: string;
  /** Only a person's own words go: `some` of their message, and another part is another order, or `all` of it. */
  part?: 'some' | 'all';
  /** What whoever gives those words has read all the same. */
  read?: string[];
  /** The messages the words are of, when there are several. */
  posts?: string[];
  userId: string;
  /** The language of the page a suggestion was pressed on, or of the order it follows from. */
  lang?: DisplayLang;
  letInBy?: string;
  title: string;
  context?: string;
  files?: string[];
  /** The private tasks whose content whoever gives it has read. */
  about: Iterable<string>;
  /** The task it goes on in; none: a new one. */
  task?: ProjectTaskView;
  /** The question it answers: then the person's words go, and nothing the project adds. */
  answers?: string;
  /** The person's words by which they allow what the question asks, as the host found them. */
  leave?: string;
  /** When they wrote them; none: they stand in the instructions. */
  leaveAt?: number;
  /** They stand in the instructions: those are to be the same still when it goes. */
  byRules?: true;
  /** What has to be so first, as those words were read. */
  onlyIf?: string;
  /** `words` are the project's own answer. */
  decided?: true;
  /** What the person approved with their words, already looked up. */
  approval?: ChatApproval;
  /** What was approved before and does not stand beside it. */
  replacing?: Retraction;
  /** Whether whoever gives it still does: asked right before it is written down, and before it goes in. */
  stands?: () => boolean;
  own?: true;
}

export type OrderGiven =
  /** `about`: the task's name, when not everyone may know of the task. */
  | { state: 'sent' | 'unknown' | 'held'; order: ChatOrder; again: boolean; note?: string; about?: string }
  | { state: 'refused'; message: string; limited?: true; about?: string };

/** What became of one that waited; none of `pass`: it waits on, or is over by now. */
type Passed = Extract<OrderGiven, { order: ChatOrder }> | { state: 'refused'; order: ChatOrder; message: string };

const OTHERS_READ =
  '비공개 작업에서 읽은 내용이 들어 있어, 다른 사람도 읽는 대화에는 보내지 않았습니다. 필요한 말은 그 작업에 직접 써 주세요';
const SHUT = '프로젝트를 보관해서 보내지 않았습니다';
const UNSURE = '닿았는지 확인하지 못했습니다';
const NOT_ASKED = '이 작업은 지금 다른 것에 대한 답을 기다립니다. 작업에서 먼저 답해 주세요';
const LAPSED = '승인한 지 하루가 지났습니다';
const OTHER_RULES = '그사이 프로젝트 지침이 바뀌었습니다';
const TAKEN_BACK = '승인을 거두었거나 다시 말했습니다';
const NEWER = '그 뒤에 새로 쓴 말을 먼저 읽습니다';
const STOPPED = '보내기 전에 멈췄습니다';
const NOT_MERGED = '먼저 병합할 PR이 병합되지 않고 닫혔습니다';
const MAY_NOT = '승인한 사람이 이제 이 작업에 지시할 수 없습니다';
const NO_TASK_LEFT = '작업을 찾을 수 없습니다';

/** How the pull requests stand on the cards of a project's tasks. */
export function pullRequestStates(tasks: readonly Pick<ProjectTaskView, 'links'>[]): ReadonlyMap<string, string> {
  const states = new Map<string, string>();
  for (const { kind, url, state = '' } of tasks.flatMap(({ links }) => links)) {
    const key = kind === 'pr' ? prKey(url) : undefined;
    // One that several tasks have: a merge that one of them knows of has happened.
    if (key && states.get(key) !== 'merged') states.set(key, state);
  }
  return states;
}

/** Asked of the project as it is now, whatever a turn began with. */
export function mayNow(projectId: string, userId: string, taskId?: string): boolean {
  const project = projectVault().get(projectId);
  return project?.status === 'active' && projectVault().mayInstruct(project, userId, taskId);
}

/** What an order takes along, and from which messages. */
type Sent = Pick<
  ChatOrder,
  'rootPostId' | 'posts' | 'words' | 'read' | 'files' | 'approval' | 'decided' | 'takenBack'
> & { id?: string };
export class OrderDesk {
  /** The orders that are being sent now: what becomes of them is not to be guessed at. */
  private readonly flying = new Set<string>();
  /** Those a task has not answered yet, and will: until then no other sign of them counts. */
  private readonly awaited = new Set<string>();
  /** What is being taken out of a line now, by its order. */
  private readonly recalls = new Map<string, Promise<void>>();

  constructor(
    private readonly host: ChatHost,
    private readonly chat: ChatStore,
    private readonly filesOf: (ids: readonly string[]) => ChatFileData[],
  ) {}

  async give(project: Project, input: OrderInput): Promise<OrderGiven> {
    const { task, answers, context, approval } = input;
    if (!task) return this.once(project, input);
    const about = [...input.about];
    // What is held is held against what the task waits for when it goes.
    if (approval?.after) {
      const readable = this.mayRead(project, about, task);
      return readable ? this.once(project, input) : { state: 'refused', message: OTHERS_READ };
    }
    const no = this.refusal(project, { ...input, about, answers }, task) ?? this.letIn(project, input, task);
    if (no) return { state: 'refused', message: no };
    if (task.sessionKey && !task.over) return this.once(project, input);
    // A closed one comes back with its conversation; when it cannot, a new task gets what is on record of it.
    const { shuts } = this.chat;
    const back = await this.host.reopen(project, task.taskId, input.userId);
    if (this.chat.shuts !== shuts) return { state: 'refused', message: SHUT };
    if (back.ok) return this.once(project, { ...input, task: { ...task, taskId: back.taskId } });
    // Neither an answer nor an approval is for another task. A new task would also get what is on record of the old one,
    // and be somewhere else: that is not a person's words alone.
    if (answers || approval || input.part) return { state: 'refused', message: back.message };
    const { task: _closed, ...rest } = input;
    const told = (lang: DisplayLang) => [earlierTaskText(task, lang), context].filter(Boolean).join('\n\n');
    const given = await this.once(
      project,
      { ...rest, context: told(this.langFor(input)), about: isPrivate(task) ? [...about, task.taskId] : about },
      // The same order whatever language it is written in: one that was given before a restart is found again.
      told('ko'),
    );
    return given.state === 'refused'
      ? given
      : { ...given, note: `The closed task could not be opened again: ${back.message}` };
  }

  /** Why an order may not go into this task now. */
  private refusal(
    project: Project,
    order: Sent & Pick<ChatOrder, 'about' | 'answers'>,
    task: ProjectTaskView,
  ): string | undefined {
    if (!this.mayRead(project, order.about, task) || this.wentPrivate(project, order, task)) return OTHERS_READ;
    return fitsWait(order, this.host.waitsFor(task.taskId)) ? undefined : NOT_ASKED;
  }

  /**
   * Whether all of a message would go where others read it, though it went to a private task. Asked of every order, for
   * also a press, what the project goes on with and what is sent again after a restart take the words of a message along.
   */
  private wentPrivate(project: Project, order: Sent, room: Room): boolean {
    // Of an approval only the sentences go that were read as one; the project's own answer, and that an approval stands no
    // more, are not the message.
    if (order.approval || order.decided || order.takenBack) return false;
    // What a report suggests by itself comes from no message.
    const from = (order.posts ?? [order.rootPostId]).filter(Boolean);
    if (!from.length) return false;
    // The part that is for there has been looked at; that it is one is seen in its message.
    const isPart = (id: string) => {
      const post = this.chat.post(id);
      return !!post && post.text.trim() !== order.words.trim();
    };
    if (order.read && from.every(isPart)) return false;
    const { tasks } = this.host.board(project);
    const others = this.chat
      .read()
      .orders.filter(
        (each) =>
          each.id !== order.id &&
          // What had nothing of the message does not say where it has been.
          !each.decided &&
          !(each.takenBack && !each.words.trim()) &&
          (each.posts ?? [each.rootPostId]).some((id) => from.includes(id)),
      )
      .map((each) => ({ each, task: tasks.find((task) => isOrderOf(each, task)) }));
    // Of a damaged record it is not known where the task is.
    const isOpen = (task: ProjectTaskView | undefined) => !!task?.channelId && !isPrivate(task);
    const known = others.some(
      ({ each, task }) =>
        each.state === 'sent' &&
        !each.hidden &&
        isOpen(task) &&
        each.words === order.words &&
        (order.files ?? []).every((file) => each.files?.includes(file)),
    );
    if (known) return false;
    const quiet = others.filter(({ each, task }) => each.hidden || (!!task && !isOpen(task)));
    return !this.mayRead(
      project,
      quiet.map(({ each, task }) => task?.taskId ?? hiddenName(each)),
      room,
    );
  }

  /** Whether others read this task who may not know of all that was read: only a person's own words go there. */
  readByOthers(project: Project, about: Iterable<string>, task: ProjectTaskView): boolean {
    return !this.mayRead(project, [...about], task);
  }

  private mayRead(project: Project, about: readonly string[] | undefined, room: Room): boolean {
    if (!about?.length) return true;
    const tasks = byNumber(this.host.board(project));
    return about.every((name) => {
      // By its own number too: it may have got another name since.
      const order = tasks.get(name)?.channelId
        ? undefined
        : this.chat.read().orders.find((each) => hiddenName(each) === name || each.id === name);
      const { userId: ownerId, channelId } = order ?? {};
      // A damaged record does not say where its task is.
      const task = tasks.get(name)?.channelId ? tasks.get(name) : undefined;
      const other = task ?? (ownerId && channelId ? { taskId: name, ownerId, channelId } : undefined);
      // One nothing is known of any more goes nowhere.
      return !!other && readersSee(project, room, other);
    });
  }

  /** Their own choice, else that of the page the words came from or the press was made on. */
  private langFor({ userId, rootPostId, lang }: Pick<OrderInput, 'userId' | 'rootPostId' | 'lang'>): DisplayLang {
    const post = this.chat.read().posts.find(({ id }) => id === rootPostId);
    return this.host.langOf(userId) ?? lang ?? post?.lang ?? 'ko';
  }

  private async once(project: Project, input: OrderInput, known = input.context): Promise<OrderGiven> {
    const {
      task,
      context,
      answers,
      about: read,
      part,
      leave,
      leaveAt,
      byRules,
      onlyIf,
      stands = () => true,
      replacing,
      ...given
    } = input;
    const lang = this.langFor(input);
    const target = task ? task.taskId : `new:${sameWords(input.title)}`;
    const { approval } = input;
    // An approval is the same one by what it is for, however the words for it are cut.
    const { merge, deploy, other, after } = approval ?? {};
    const keys = (urls: readonly string[] = []) => urls.map((url) => prKey(url) ?? url).sort();
    const ofPart = part === 'some' && !answers ? [input.words.replace(/\s+/g, ' ')] : [];
    const same = approval
      ? [input.rootPostId, target, answers, 'approved', keys(merge), deploy, other, keys(after)]
      : [input.rootPostId, target, answers ?? sameWords(known ?? ''), ...ofPart];
    const key = createHash('sha256').update(JSON.stringify(same)).digest('hex');
    if (!task && this.startedIn(input.runId) >= NEW_TASKS_PER_TURN) {
      const message = `${NEW_TASKS_PER_TURN} new tasks are the most for one turn. Say what is left.`;
      return { state: 'refused', message, limited: true };
    }
    const about = [...read];
    // Else what they have written since comes first, and it waits.
    const fresh = () =>
      !approval ||
      (!this.chat.isAwaiting(input.userId) && !this.chat.unanswered({ ...input, asOf: approval.asOf }).length);
    if (replacing) {
      await this.reconcile(project);
      if (!stands()) return { state: 'refused', message: STOPPED };
    }
    const waits = !!approval?.after || !fresh();
    const { order: written, made } = this.chat.beginOrder(
      {
        ...given,
        lang,
        key,
        how: task ? 'again' : 'new',
        text:
          !answers || approval
            ? orderText(input.words, context, lang, approval)
            : input.decided
              ? decidedText(input.words, lang, leave, onlyIf)
              : answerText(input.words, lang),
        ...(task ? { taskId: task.taskId } : {}),
        ...(answers ? { answers } : {}),
        ...(leave
          ? {
              grounded: {
                asOf: this.lastOf(input.userId),
                ...(leaveAt === undefined ? {} : { at: leaveAt }),
                ...(byRules ? { rules: rulesOf(projectVault().get(project.id) ?? project) } : {}),
              },
            }
          : {}),
        ...(approval && context ? { context } : {}),
        ...(about.length ? { about } : {}),
      },
      // It does not go before what it takes the place of is out of the way: should that fail, it waits, and is not taken
      // for one that may have arrived.
      waits || replacing ? 'held' : 'begun',
      replacing,
    );
    let order = written;
    if (replacing) {
      const out = await this.recall().then(
        () => true,
        (error) => {
          logger.warn('What was approved before was not taken out of a line', { projectId: project.id, error });
          return false;
        },
      );
      if (made && !waits && out) order = this.chat.start(order.id) ?? this.current(order);
    }
    const { state } = order;
    // Once it was turned down for their new words it stays so: they may be answered by the time the thread says it.
    let newer = false;
    const mayGo = () => {
      newer ||= !fresh();
      return stands() && !newer;
    };
    let said: OrderGiven =
      made && state !== 'held'
        ? await this.send(project, order, mayGo, () => !stands())
        : { state: state === 'sent' || state === 'held' ? state : 'unknown', order, again: !made };
    if (said.state === 'refused' && stands() && (newer || !fresh()) && this.chat.stands(order.id)) {
      this.chat.putBack(order.id);
      said = { state: 'held', order: this.current(order), again: false };
    }
    if (said.state === 'refused') {
      this.chat.settleOrder(order.id, 'refused');
      if (!stands()) return { ...said, message: STOPPED };
    }
    if (said.state === 'refused' || said.about) return said;
    const room = byNumber(this.host.board(project)).get(said.order.taskId ?? said.order.threadKey ?? '');
    return room && isPrivate(room) ? { ...said, about: room.taskId } : said;
  }

  /** What is approved no more leaves the lines of its tasks, where nobody has read it there, and the others hear of it. */
  async takeBack(project: Project, retraction: Retraction, stands: () => boolean = () => true): Promise<boolean> {
    await this.reconcile(project);
    if (!stands()) return false;
    this.chat.retract(retraction);
    await this.recall();
    return true;
  }

  /**
   * What an earlier one began to take out of a line and did not write to its end: the task has it when a turn took it, and
   * when it is nowhere it was taken out.
   */
  private async reconcile(project: Project): Promise<void> {
    for (const order of this.chat.unsettledOrders()) {
      if (!order.recalling) continue;
      const nowhere = async () => !(await this.host.findOrder(project, order));
      await this.takeFromLine(order, nowhere);
    }
  }

  private async recall(): Promise<void> {
    for (const order of this.chat.unsettledOrders()) if (order.recalling) await this.takeFromLine(order);
  }

  /** Once for one order: who asks while it is asked hears the same, and not that it is there no more. */
  private async takeFromLine(order: ChatOrder, orElse = async () => false): Promise<void> {
    const under = this.recalls.get(order.id);
    if (under) return under;
    const run = (async () => {
      const out = (await this.host.recall(order)) || (await orElse());
      this.chat.recalled(order.id, out);
    })();
    this.recalls.set(order.id, run);
    try {
      await run;
    } finally {
      this.recalls.delete(order.id);
    }
  }

  /** How many new tasks a turn started, over all of its runs. */
  private startedIn(runId: string): number {
    const turn = runId.split('#')[0];
    return this.chat
      .read()
      .orders.filter((each) => each.how === 'new' && each.state !== 'refused' && each.runId.split('#')[0] === turn)
      .length;
  }

  /** Why an approval that was given a while ago is none any more. */
  private lapsed(
    project: Project,
    { approval, grounded, userId, at: given }: ChatOrder,
    taskId: string,
  ): string | undefined {
    if (!approval && !grounded) return undefined;
    if (!mayNow(project.id, userId, taskId)) return MAY_NOT;
    const now = projectVault().get(project.id);
    // One from before the instructions were kept with it cannot be looked at either.
    const byRules = !!grounded && !approval && (!!grounded.rules || grounded.at === undefined);
    if (byRules && (!now || rulesOf(now) !== grounded.rules)) return OTHER_RULES;
    // Instructions have no end, but what was said since is not at hand for ever: a day later they are read anew.
    const { at = given } = approval ?? grounded ?? {};
    return this.chat.now() - at > APPROVAL_LASTS_MS ? LAPSED : undefined;
  }

  /** The last that this person has written here. */
  private lastOf = (userId: string): string =>
    this.chat.read().posts.reduce((id, post) => (post.by === 'person' && post.userId === userId ? post.id : id), '');

  /**
   * An answer that rests on words they take back now, and that nobody in the task has read yet: it goes there no more.
   * False: a turn has it. Throws when it is there still and cannot be taken out.
   */
  async takeOut(project: Project, { id }: ChatOrder): Promise<boolean> {
    const order = this.chat.read().orders.find((each) => each.id === id);
    if (!order || !this.host.inLine(project, order) || !(await this.host.recall(order))) return false;
    this.chat.loseOrder(id, undefined, true);
    return true;
  }

  /** Someone let in for one message: into the task it goes to, and no other. */
  private letIn(project: Project, input: OrderInput, { taskId }: ProjectTaskView): string | undefined {
    const { userId, letInBy } = input;
    const vault = projectVault();
    if (!letInBy || vault.mayInstruct(project, userId, taskId)) return undefined;
    const done = vault.allow(project.id, { userId, name: this.host.nameOf(userId), by: letInBy }, taskId);
    return done.ok ? undefined : done.message;
  }

  /**
   * `refused` is not written down here: whoever sent it says it somewhere, in the same write where it can be. `stopped`:
   * whoever gave it does not any more, for good; else what holds it up may pass.
   */
  private async send(
    project: Project,
    order: ChatOrder,
    mayGo = () => true,
    stopped = () => false,
  ): Promise<OrderGiven> {
    let sent: OrderSent;
    const { shuts } = this.chat;
    const goes = (channelId: string): string | undefined => {
      if (this.chat.shuts !== shuts) return SHUT;
      const room = { channelId, ownerId: order.userId };
      // One that was on its way to a private channel before a restart goes nowhere else.
      if (order.hidden && order.channelId && order.channelId !== channelId) return OTHERS_READ;
      // Before a word of it is there: whatever becomes of it, what is said of it here is not for everyone.
      if (isPrivate(room)) this.chat.settleOrder(order.id, 'begun', { hidden: true, channelId });
      return this.mayRead(project, order.about, room) && !this.wentPrivate(project, order, room)
        ? undefined
        : OTHERS_READ;
    };
    const whole = says(order);
    const stands = () =>
      mayGo() &&
      this.chat.shuts === shuts &&
      this.chat.stands(order.id) &&
      says(this.current(order)) === whole &&
      !(order.taskId && this.lapsed(project, order, order.taskId));
    this.flying.add(order.id);
    try {
      const files = this.filesOf(order.files ?? []);
      // What the thread is told on the way is for the person who asked, also when the bot sends it by itself.
      sent = await runWithDisplayLang(this.langFor(order), () =>
        order.how === 'new'
          ? this.host.startTask(project, order, files, goes)
          : this.host.sendToTask(project, order, files, stands),
      );
    } catch (error) {
      // It may have arrived all the same: it stays open, and `finish` looks for it.
      logger.error('An order of a project’s chat failed on its way', {
        projectId: project.id,
        orderId: order.id,
        error,
      });
      sent = { state: 'unknown' };
    } finally {
      this.flying.delete(order.id);
    }
    if (sent.state === 'unknown' && sent.later) {
      this.awaited.add(order.id);
      void sent.later
        .then((end) => this.late(project, order, end, mayGo, stopped))
        .catch((error) => {
          logger.warn('What became of an order was not kept', { projectId: project.id, orderId: order.id, error });
        })
        .finally(() => this.awaited.delete(order.id));
    }
    const went = sent.state === 'refused' ? {} : sent;
    const now = this.chat.settleOrder(order.id, sent.state === 'sent' ? 'sent' : 'begun', went) ?? order;
    const about = now.hidden ? { about: hiddenName(now) } : {};
    if (sent.state === 'refused') return { state: 'refused', message: sent.message, ...about };
    return { state: sent.state, order: now, again: false, ...about };
  }

  /** A task answered after all, when nobody waited for that any more. */
  private late(
    project: Project,
    order: ChatOrder,
    end: Exclude<OrderSent, { state: 'unknown' }>,
    mayGo: () => boolean,
    stopped: () => boolean,
  ): void {
    if (end.state === 'sent') this.chat.settleOrder(order.id, 'sent', end);
    else if (!this.knownWhy(order, mayGo, stopped)) this.lose(project, order, end.message);
    this.host.changed(project.id);
  }

  /**
   * One that did not go in, for sure. True: there is nothing to say of that. An approval that somebody's newer words held
   * up, or changed, waits once more, and so does what a task has to hear while that asks something else; one that was taken
   * back, or whose turn was stopped, goes nowhere, and whoever did so knows.
   */
  private knownWhy(order: ChatOrder, mayGo: () => boolean, stopped = () => false): boolean {
    const now = this.current(order);
    if (now.state !== 'begun') return true;
    if (!this.chat.stands(order.id) || (order.approval && stopped())) {
      this.chat.settleOrder(order.id, 'refused');
      return true;
    }
    const asks = !!order.takenBack && !!order.taskId && !fitsWait({}, this.host.waitsFor(order.taskId));
    if (says(now) === says(order) && !asks && (!order.approval || mayGo())) return false;
    this.chat.putBack(order.id);
    return true;
  }

  /**
   * The orders whose end is not known. `boot`: nothing of the last process is on its way any more, so one that is
   * nowhere is sent now. Otherwise it may still arrive; one that did not for long is given up. One that goes nowhere is
   * said in the chat: the turn that gave it is over. True: something was.
   */
  async finish(project: Project, boot: boolean): Promise<boolean> {
    let said = false;
    const { shuts } = this.chat;
    await this.reconcile(project).catch((error) => {
      logger.warn('What was taken out of a line was not settled', { projectId: project.id, error });
    });
    for (const order of this.chat.unsettledOrders()) {
      if (this.flying.has(order.id) || order.recalling) continue;
      const late = this.chat.now() - (order.freedAt ?? order.at) > ORDER_LOST_MS;
      // That its turn was opened is no word yet that the task took it: that comes, or it is late.
      if (this.awaited.has(order.id) && !late) continue;
      try {
        const found = await this.host.findOrder(project, order);
        // Archived while it was looked for: that has closed them all.
        if (this.chat.shuts !== shuts) return said;
        if (found) this.chat.settleOrder(order.id, 'sent', found);
        else if (!this.chat.stands(order.id)) this.chat.settleOrder(order.id, 'refused');
        else if (boot && (order.approval || order.takenBack)) {
          // It goes like any that waits: as its approval stands by now.
          const no = this.never(project, order);
          if (no) said = this.lose(project, order, no);
          else this.chat.putBack(order.id);
        } else if (boot && order.grounded) {
          // What its person wrote since may be a no, and nobody has read it yet: the task's request is looked at anew.
          this.chat.settleOrder(order.id, 'refused');
        } else if (boot) said = (await this.sendNow(project, order)) || said;
        else if (late) said = this.lose(project, order);
      } catch (error) {
        const { id: orderId } = order;
        logger.warn('An open order of a project’s chat was not looked for', { projectId: project.id, orderId, error });
        if (late && !boot) said = this.lose(project, order, UNSURE);
      }
    }
    return said;
  }

  /**
   * Those that wait and whose turn has come go into their tasks; an approval that will not come is said in the chat.
   * True: one moved.
   */
  async release(project: Project): Promise<boolean> {
    let moved = false;
    for (const { id } of this.chat.heldOrders()) {
      const { shuts } = this.chat;
      const given = await this.pass(project, id);
      if (given?.state === 'refused' && this.chat.shuts === shuts) this.lose(project, given.order, given.message);
      if (!this.chat.heldOrders().some((order) => order.id === id)) moved = true;
    }
    return moved;
  }

  /**
   * The tasks a run found to go by something that stands no more hear of it now. What is not known yet, or cannot be, is
   * for whoever asked to say; one that cannot hear it now does so later (`release`).
   */
  async tell(project: Project, runId: string): Promise<{ state: OrderGiven['state']; message?: string }[]> {
    const ends: { state: OrderGiven['state']; message?: string }[] = [];
    for (const { id } of this.chat.heldOrders().filter((order) => order.takenBack && order.runId === runId)) {
      const given = (await this.pass(project, id)) ?? { state: 'held' as const };
      // The reply may never come: that somebody has to tell the task stands in the chat at once.
      if (given.state === 'refused') this.lose(project, given.order, given.message);
      ends.push(given);
    }
    return ends;
  }

  /** How the pull requests stand that come before it. */
  private before(project: Project, { approval }: ChatOrder): (string | undefined)[] {
    const states = pullRequestStates(this.host.board(project).tasks);
    // One that has left its card's links is still the one it waits for.
    return (approval?.after ?? []).map((url) => states.get(prKey(url) ?? '') ?? this.host.pullState(url));
  }

  /** Why one that waits will not go any more. */
  private never(project: Project, order: ChatOrder): string | undefined {
    const task = this.host.board(project).tasks.find((each) => isOrderOf(order, each));
    if (!task) return NO_TASK_LEFT;
    const lapsed = this.lapsed(project, order, task.taskId);
    if (lapsed) return lapsed;
    if (this.before(project, order).includes('closed')) return NOT_MERGED;
    return this.mayRead(project, order.about, task) ? undefined : OTHERS_READ;
  }

  /** One that waits goes into its task, if its turn has come. Undefined: it waits on, or is over by now. */
  private async pass(project: Project, id: string): Promise<Passed | undefined> {
    // As it is now: what went before it took its time.
    const order = this.chat.heldOrders().find((each) => each.id === id);
    if (!order) return undefined;
    const { takenBack } = order;
    if (takenBack && this.chat.now() - order.at > APPROVAL_LASTS_MS) {
      return { state: 'refused', order, message: LAPSED };
    }
    const task = this.host.board(project).tasks.find((each) => isOrderOf(order, each));
    const no = this.never(project, order);
    if (no || !task) return { state: 'refused', order, message: no ?? NO_TASK_LEFT };
    if (!this.before(project, order).every((state) => state === 'merged')) return undefined;
    // What it takes the place of may still be in the task's line, and would be read after it.
    if (this.chat.unsettledOrders().some((each) => each.recalling && isOrderOf(each, task))) return undefined;
    if (this.chat.unreadSince(order).length) return undefined;
    const wait = this.host.waitsFor(task.taskId);
    const answers = wait?.kind === 'question' && wait.id === order.answers ? order.answers : undefined;
    // It asks something else now: that is answered first.
    if (!fitsWait({ answers }, wait)) return undefined;
    let { taskId } = task;
    if (!task.sessionKey || task.over) {
      // Nobody works there. It hears of it when it is opened again.
      if (takenBack) return undefined;
      const back = await this.host.reopen(project, taskId, order.userId);
      if (!back.ok) return { state: 'refused', order, message: back.message };
      taskId = back.taskId;
    }
    let newer = false;
    const mayGo = () => {
      newer ||= !takenBack && (this.chat.hasNewWords() || !!this.chat.unreadSince(order).length);
      return !newer;
    };
    // Not ahead of what someone has just written.
    if (!mayGo()) return undefined;
    const free = this.chat.letGo(id, { task, taskId, answers }, (now) => this.textOf(now));
    if (!free) return undefined;
    const given = await this.send(project, free, mayGo);
    if (given.state !== 'refused') return given;
    return this.knownWhy(free, mayGo) ? undefined : { state: 'refused', order: free, message: given.message };
  }

  /** What goes into the task later than it was said, by what of it stands then. */
  private textOf(order: ChatOrder): string {
    const { words, context, approval, takenBack } = order;
    const lang = this.langFor(order);
    const added = takenBack ? takenBackText(takenBack.things, takenBack.after ?? [], lang) : context;
    return orderText(words, added, lang, approval);
  }

  /**
   * What this person has approved here that waits for them: they wrote something since that nobody could read
   * (`ChatStore.unreadSince`).
   */
  suspended(project: Project, userId: string, failing: readonly string[] = []): ChatOrder[] {
    const states = pullRequestStates(this.host.board(project).tasks);
    return this.chat.read().orders.filter((order) => {
      const { approval, state } = order;
      if (order.userId !== userId || !approval || approval.over || state === 'refused') return false;
      if (!this.chat.unreadSince(order, failing).length) return false;
      if (this.chat.now() - approval.at > APPROVAL_LASTS_MS) return false;
      // One that is not known to have arrived can still be held back, whatever it is for.
      return (
        state !== 'sent' ||
        this.host.isUnread(project, order) ||
        !!approval.merge?.some((url) => states.get(prKey(url) ?? '') !== 'merged')
      );
    });
  }

  /**
   * Whether their tasks have these. Somebody may have taken one out of its task's line there, or written it anew: then
   * the task has no word of it, whatever became of it here. So what comes back is asked again where it counts: whether
   * those that nobody had read are still there.
   */
  async has(project: Project, orders: readonly ChatOrder[]): Promise<(() => boolean) | undefined> {
    const waiting = orders.filter((order) => this.host.inLine(project, order));
    const found = await Promise.all(orders.map((order) => this.host.findOrder(project, order)));
    if (!found.every(Boolean)) return undefined;
    return () => waiting.every((order) => this.host.inLine(project, order));
  }

  /**
   * Why an order that waited in its task's line is not to start a turn there any more, in the words of the thread. Then it
   * leaves the line; `ask`: it does not yet, and nothing is written down.
   */
  passed(project: Project, id: string, ask = false): string | undefined {
    const order = this.chat.read().orders.find((each) => each.id === id);
    if (order?.grounded && !order.approval) {
      const newer = this.chat.hasNewer(order.userId, order.grounded.asOf) ? NEWER : undefined;
      const no = this.chat.stands(id) ? (this.lapsed(project, order, order.taskId ?? '') ?? newer) : TAKEN_BACK;
      // Its question is closed: what they have written since, or write now, says what the task is to do.
      if (no && !ask && this.chat.stands(id)) this.lose(project, order, no, true);
      return no;
    }
    if (!order?.approval) return undefined;
    if (order.recalling) {
      // It is to come out of the line, and now it does: what of it still stands goes anew.
      if (!ask) this.chat.recalled(id, true);
      return TAKEN_BACK;
    }
    const no = this.chat.stands(id) ? this.lapsed(project, order, order.taskId ?? '') : TAKEN_BACK;
    const { asOf } = order.approval;
    if (!no && (this.chat.isAwaiting(order.userId) || this.chat.unanswered({ ...order, asOf }).length)) {
      // It may be a no. Should it stand after that is answered, it goes in once more (`release`).
      if (!ask) this.chat.hold(id);
      return NEWER;
    }
    if (no && !ask && this.chat.stands(id)) this.lose(project, order, no, true);
    return no;
  }

  /** The permissions tasks have come to ask for merges a person approved here, and for nothing besides. */
  async permitMerges(project: Project): Promise<void> {
    const orders = () => this.chat.read().orders.filter((order) => !this.chat.unreadSince(order).length);
    const approved = orders().filter(({ approval }) => approval?.merge);
    const tasks = this.host.board(project).tasks.filter((task) => approved.some((order) => isOrderOf(order, task)));
    for (const task of tasks) {
      const wait = this.host.waitsFor(task.taskId);
      if (wait?.kind !== 'permission' || wait.card) continue;
      for (const permit of await this.host.permitsOf(task.taskId)) {
        const leave = () => {
          const now = leaveToMerge(permit.call, task, orders(), this.chat.now());
          return typeof now === 'object' && now.userId === permit.by && !permit.advisedAgainst ? now : undefined;
        };
        const yes = leave();
        if (!yes) continue;
        const there = await this.has(project, yes.orders);
        if (!there) continue;
        // Asked again right before it counts: taken back, or the project archived, while it was on its way.
        const stands = () =>
          !!leave() && there() && !this.chat.hasNewWords() && mayNow(project.id, yes.userId, task.taskId);
        const { userId, quote } = yes;
        const no = await this.host.permit(task.taskId, permit, { userId, quote, stands });
        if (no) logger.warn('An approved merge was not permitted', { projectId: project.id, taskId: task.taskId, no });
      }
    }
  }

  /** Work the last process did not live to send, into the task as it is now. True: it went nowhere, and that is said. */
  private async sendNow(project: Project, order: ChatOrder): Promise<boolean> {
    const task = this.host.board(project).tasks.find((each) => isOrderOf(order, each));
    if (!task && order.how === 'again') return this.lose(project, order, NO_TASK_LEFT);
    const no = task && this.refusal(project, order, task);
    if (no) return this.lose(project, order, no);
    // By the number the task has now: it has another one since it was closed and opened again.
    const goes =
      task && order.taskId && order.taskId !== task.taskId
        ? (this.chat.settleOrder(order.id, 'begun', { taskId: task.taskId }) ?? order)
        : order;
    const given = await this.send(project, goes);
    return given.state === 'refused' ? this.lose(project, goes, given.message) : false;
  }

  private current(order: ChatOrder): ChatOrder {
    return this.chat.read().orders.find(({ id }) => id === order.id) ?? order;
  }

  private lose(project: Project, order: ChatOrder, why?: string, unread = false): true {
    const { id, title, how, taskId, takenBack, about = [] } = order;
    // It stays in the chat as it is written now, so in the language of the one who asked.
    const lang = this.langFor(order);
    const inLang = (strings: TemplateStringsArray, ...values: unknown[]) => trIn(lang, strings, ...values);
    const what =
      how === 'new' ? inLang`“${title}” 작업을 시작하지 못했습니다` : inLang`“${title}” 작업에 지시가 닿지 않았습니다`;
    const because = why ? `: ${translateText(why, lang)}` : '';
    const text = takenBack
      ? inLang`앞의 승인이 이제 유효하지 않다는 말이 “${title}” 작업에 닿지 않았습니다${because}. 작업에 직접 말해 주세요.`
      : inLang`${what}${because}. 다시 시키려면 말해 주세요.`;
    const task = this.host.board(project).tasks.find((each) => isOrderOf(order, each));
    const now = [...this.chat.unsettledOrders(), ...this.chat.heldOrders()].find((each) => each.id === id);
    const hidden = new Set(about);
    if (task && isPrivate(task)) hidden.add(task.taskId);
    else if (now?.hidden) hidden.add(hiddenName(now));
    const post = {
      text,
      // Their word may have ended an approval in a task they do not know of: that is for whoever's task it is.
      ...(task && !seesTask({ userId: order.userId }, project, task)
        ? { userId: task.ownerId ?? project.ownerId }
        : {}),
      ...(taskId ? { tasks: [{ taskId, how }] } : {}),
      ...(hidden.size ? { about: [...hidden] } : {}),
    };
    this.chat.loseOrder(id, post, unread);
    return true;
  }
}

/** The instructions as they are: written anew with the same words they begin anew (`ground.ts`). */
const rulesOf = (project: Project): string =>
  createHash('sha256')
    .update(JSON.stringify([writtenAt(project), project.instructions]))
    .digest('hex')
    .slice(0, 16);

/** What an order has to say by now: some of it may be over since it was sent on its way. */
const says = ({ approval, takenBack }: ChatOrder): string => JSON.stringify([approval, takenBack]);

/** What names a task not everyone may know of, as well as it is known. By an order's number alone only its people see it. */
const hiddenName = ({ id, taskId, threadKey }: ChatOrder): string => taskId ?? threadKey ?? id;
