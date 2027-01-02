/** A project's chat over a real directory. A bot that dies is a second store opened on the same folder. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { projectDir } from '@soma/process-shared/projects/memory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ChatOrder, ChatStore, isOrderOf } from '../store';

const PROJECT = 'p-0123456789abcdef';
const OWNER = 'U0OWNER';
const TOKENS = { input: 10, output: 5, cacheWrite: 2, cacheRead: 1 };

let dataDir: string;
let clock: number;
let chat: ChatStore;
const open = () => new ChatStore(dataDir, PROJECT, () => clock);
const chatFile = () => path.join(projectDir(dataDir, PROJECT), 'chat.json');

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-chat-'));
  fs.mkdirSync(projectDir(dataDir, PROJECT), { recursive: true });
  clock = 1_000;
  chat = open();
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const say = (text: string, requestId?: string) => chat.say({ text, userId: OWNER, requestId }).post;
const order = (over: Partial<ChatOrder> = {}) => ({
  key: 'k1',
  runId: 't1#1',
  rootPostId: 'u1',
  words: 'review A',
  userId: OWNER,
  how: 'new' as const,
  title: 'Review A',
  text: 'Review A',
  ...over,
});

describe('one chat for good', () => {
  it('is made at the first question and is the same one after a restart', () => {
    expect(chat.exists()).toBe(false);
    const { createdAt } = chat.read();
    const post = say('hello');
    clock = 9_000;
    chat = open();
    expect(chat.read().createdAt).toBe(createdAt);
    expect(chat.read().posts).toEqual([post]);
  });

  it('a file that cannot be read is an error and not an empty chat', () => {
    say('hello');
    fs.writeFileSync(chatFile(), '{');
    fs.rmSync(`${chatFile()}.bak`, { force: true });
    expect(() => open().read()).toThrow();
    expect(fs.readFileSync(chatFile(), 'utf8')).toBe('{');
  });

  it('is not written back into the folder of a deleted project', () => {
    say('hello');
    fs.rmSync(projectDir(dataDir, PROJECT), { recursive: true });
    expect(() => say('again')).toThrow('the project is gone');
    expect(fs.existsSync(projectDir(dataDir, PROJECT))).toBe(false);
  });

  it('a change that cannot be written changes nothing', () => {
    say('hello');
    fs.chmodSync(projectDir(dataDir, PROJECT), 0o500);
    try {
      expect(() => say('lost')).toThrow();
    } finally {
      fs.chmodSync(projectDir(dataDir, PROJECT), 0o700);
    }
    expect(chat.read().posts.map((post) => post.text)).toEqual(['hello']);
  });
});

describe('what a person writes', () => {
  it('the same request again is the same post, also after a restart; another person’s is not', () => {
    const first = say('hello', 'r1');
    chat = open();
    expect(chat.say({ text: 'hello', userId: OWNER, requestId: 'r1' })).toEqual({ post: first, made: false });
    expect(chat.say({ text: 'hello', userId: 'U0OTHER', requestId: 'r1' }).made).toBe(true);
  });

  it('moves on from the state it is in, and once', () => {
    const { post } = chat.say({ text: 'let me in', userId: 'U0OTHER', held: true });
    expect(post.state).toBe('held');
    expect(chat.movePost(post.id, ['held'], 'queued', { letInBy: OWNER })).toMatchObject({
      state: 'queued',
      letInBy: OWNER,
    });
    expect(chat.movePost(post.id, ['held'], 'refused')).toBeUndefined();
  });

  it('old posts go to files of their own and are still found, in order', () => {
    const few = () => new ChatStore(dataDir, PROJECT, () => clock, 4);
    chat = few();
    const texts = Array.from({ length: 7 }, (_, n) => `post ${n}`);
    for (const text of texts) {
      const post = say(text);
      chat.movePost(post.id, ['queued'], 'answered');
    }
    chat = few();
    const { posts, rolled } = chat.read();
    expect(rolled).toBe(2);
    expect([...chat.older().reverse(), ...posts].map((post) => post.text)).toEqual(texts);
    expect(chat.post(chat.older()[0].id)?.text).toBe(chat.older()[0].text);
    // Who has to know all of them is told when a file of them is lost, and not given the rest as all.
    expect(chat.allSince(0)?.map((post) => post.text)).toEqual(texts);
    const dir = projectDir(dataDir, PROJECT);
    for (const name of fs.readdirSync(dir)) if (/^chat-2\.json/.test(name)) fs.rmSync(path.join(dir, name));
    expect(few().allSince(0)).toBeUndefined();
    expect(few().since(0).length).toBeLessThan(texts.length);
  });

  it('one that holds an approval up stays where it is looked for, as long as an approval lasts', () => {
    chat = new ChatStore(dataDir, PROJECT, () => clock, 4);
    const approved = say('13 병합해');
    const failed = say('13 취소해');
    const turn = chat.startTurn({ kind: 'person', postIds: [failed.id], eventIds: [], userId: OWNER });
    chat.endTurn(turn.id, { posts: 'failed', holdsUp: true });
    chat.movePost(approved.id, ['queued'], 'answered');
    const more = () => {
      for (let n = 0; n < 6; n += 1) chat.movePost(say(`post ${n}`).id, ['queued'], 'answered');
    };
    const order = { userId: OWNER, approval: { quote: '13 병합해', at: 1, asOf: approved.id } } as ChatOrder;
    more();
    expect(chat.read().rolled).toBeGreaterThan(0);
    expect(chat.unreadSince(order).map(({ id }) => id)).toEqual([failed.id]);
    clock += 25 * 60 * 60_000;
    more();
    expect(chat.read().posts.some(({ id }) => id === failed.id)).toBe(false);
  });
});

describe('a report is told exactly once', () => {
  const event = { id: 'task1:500', taskId: 'task1', kind: 'done' as const, at: 500 };
  const run = () => chat.startTurn({ kind: 'report', postIds: [], eventIds: [event.id], userId: OWNER });
  const told = () => chat.read().posts.filter((post) => post.by === 'project');

  it('the same end reported twice is one event, also after a restart', () => {
    expect(chat.addEvent(event)).toBe(true);
    expect(chat.addEvent(event)).toBe(false);
    chat = open();
    expect(chat.addEvent(event)).toBe(false);
    expect(chat.pending()).toHaveLength(1);
  });

  it('the bot dies while it writes the report: the turn is there to run again, and there is one post', () => {
    chat.addEvent(event);
    const turn = run();
    chat = open();
    expect(chat.read().turn).toEqual(turn);
    expect(chat.pending()).toHaveLength(1);
    expect(chat.retryTurn()).toMatchObject({ id: turn.id, tries: 2 });
    expect(chat.endTurn(turn.id, { post: { id: 'a1', text: 'A is done' }, posts: 'answered' })).toBe(true);
    chat = open();
    expect(chat.pending()).toEqual([]);
    expect(chat.read().turn).toBeUndefined();
    expect(told()).toHaveLength(1);
    expect(chat.read().events[0]).toMatchObject({ state: 'told', postId: 'a1' });
  });

  it('a second end of the same turn writes nothing', () => {
    chat.addEvent(event);
    const turn = run();
    chat.endTurn(turn.id, { post: { id: 'a1', text: 'A is done' }, posts: 'answered' });
    expect(chat.endTurn(turn.id, { post: { id: 'a2', text: 'A is done' }, posts: 'answered' })).toBe(false);
    expect(told()).toHaveLength(1);
  });

  it('nothing new to say: told, and no post', () => {
    chat.addEvent(event);
    chat.endTurn(run().id, { posts: 'answered' });
    expect(chat.pending()).toEqual([]);
    expect(told()).toEqual([]);
  });

  it('what was told of a task last is known however much was told since: a wait that is still open is no news', () => {
    chat.addEvent({ id: 'task1:0', taskId: 'task1', kind: 'done', at: 0 });
    chat.dropEvents(['task1:0']);
    // Hundreds more, all in one write.
    const state = JSON.parse(fs.readFileSync(chatFile(), 'utf8'));
    const [first] = state.events;
    for (let n = 1; n < 600; n += 1) state.events.push({ ...first, id: `busy:${n}`, taskId: 'busy', at: n });
    fs.writeFileSync(chatFile(), JSON.stringify(state));
    chat = open();
    chat.addEvent({ id: 'busy:600', taskId: 'busy', kind: 'done', at: 600 });
    expect(chat.read().events.length).toBeLessThan(510);
    expect(chat.addEvent({ ...event, id: 'task1:0' })).toBe(false);
    expect(chat.addEvent({ ...event, id: 'busy:1' })).toBe(true);
  });

  it('a report that failed is told by the next one', () => {
    chat.addEvent(event);
    chat.endTurn(run().id, { posts: 'failed', error: 'no answer' });
    expect(chat.pending()).toHaveLength(1);
  });
});

describe('a turn', () => {
  it('ends with its post, what it answered, what it is about and what it cost in one write', () => {
    const asked = say('review A');
    const turn = chat.startTurn({ kind: 'person', postIds: [asked.id], eventIds: [], userId: OWNER });
    expect(chat.post(asked.id)?.state).toBe('running');
    chat.endTurn(turn.id, {
      post: { id: 'a1', text: 'Started', tasks: [{ taskId: 'task1', how: 'new' }] },
      posts: 'answered',
      about: ['task1'],
      usage: { tokens: TOKENS, costUsd: 0.5 },
    });
    chat = open();
    expect(chat.read().posts).toMatchObject([
      { id: asked.id, state: 'answered', about: ['task1'] },
      { id: 'a1', by: 'project', userId: OWNER, answers: [asked.id] },
    ]);
    expect(chat.read().usage).toEqual({ tokens: TOKENS, costUsd: 0.5, turns: 1 });
  });

  it('that ends after the project was archived says nothing; what it cost counts', () => {
    const asked = say('review A');
    say('and B');
    chat.addEvent({ id: 'task1:1', taskId: 'task1', kind: 'done', at: 1 });
    const { order: open_ } = chat.beginOrder(order());
    const turn = chat.startTurn({ kind: 'person', postIds: [asked.id], eventIds: [], userId: OWNER });
    chat.shut();
    const usage = { tokens: TOKENS, costUsd: 0.5 };
    expect(chat.endTurn(turn.id, { post: { id: 'a1', text: 'Late' }, posts: 'answered', usage })).toBe(false);
    chat = open();
    const { posts, events, orders, usage: used, turn: left } = chat.read();
    expect(posts.map((post) => post.state)).toEqual(['dropped', 'dropped']);
    expect([events[0].state, orders.find(({ id }) => id === open_.id)?.state, left]).toEqual([
      'dropped',
      'refused',
      undefined,
    ]);
    expect(used.costUsd).toBe(0.5);
  });
});

describe('orders', () => {
  it('the same one is given once; one that went nowhere can be given again', () => {
    const { order: first } = chat.beginOrder(order());
    chat = open();
    expect(chat.beginOrder(order())).toEqual({ order: first, made: false });
    chat.settleOrder(first.id, 'refused');
    expect(chat.beginOrder(order()).made).toBe(true);
  });

  it('an answer on somebody’s words is on record for as long as it may wait in its task’s line', () => {
    const { order: kept } = chat.beginOrder(order({ key: 'kept', grounded: { asOf: 'u1' } } as never));
    chat.settleOrder(kept.id, 'sent');
    for (let n = 0; n < 510; n += 1) chat.settleOrder(chat.beginOrder(order({ key: `k${n}` })).order.id, 'sent');
    expect(chat.read().orders.some(({ id }) => id === kept.id)).toBe(true);
  }, 60_000);

  it('one the bot died over is there to be finished', () => {
    const { order: made } = chat.beginOrder(order());
    chat = open();
    expect(chat.unsettledOrders()).toEqual([made]);
    chat.settleOrder(made.id, 'sent', { threadKey: 'work:C1:1.1' });
    expect(open().unsettledOrders()).toEqual([]);
    expect(chat.workOrderOf({ taskId: 'task1', thread: 'work:C1:1.1' })?.id).toBe(made.id);
    expect(chat.workOrderOf({ taskId: 'task2', thread: 'work:C1:2.2' })).toBeUndefined();
  });

  it('a task’s work is the last it was given: no answer to a question, nothing that went nowhere', () => {
    const give = (over: object, state: 'sent' | 'refused' | undefined) => {
      const { order: made } = chat.beginOrder(order({ how: 'again', taskId: 'task1', ...over }));
      if (state) chat.settleOrder(made.id, state);
      return made.id;
    };
    const work = give({ key: 'a' }, 'sent');
    give({ key: 'b', answers: 'q1' }, 'sent');
    give({ key: 'c' }, 'refused');
    expect(chat.workOrderOf({ taskId: 'task9', earlier: ['task1'] })?.id).toBe(work);
    // Perhaps it arrived: whose work it is now is not known.
    const open_ = give({ key: 'd' }, undefined);
    expect(chat.workOrderOf({ taskId: 'task1' })).toMatchObject({ id: open_, state: 'begun' });
  });

  it('by a number it is that task’s alone; by a thread, the task of who asked for it', () => {
    const { order: numbered } = chat.beginOrder(order({ key: 'a', taskId: 'task1', threadKey: 'work:C1:1.1' }));
    const { order: bare } = chat.beginOrder(order({ key: 'b', threadKey: 'work:C1:1.1' }));
    const row = { thread: 'work:C1:1.1' };
    expect(isOrderOf(numbered, { ...row, taskId: 'task2' })).toBe(false);
    expect(isOrderOf(bare, { ...row, taskId: 'task2', ownerId: 'U0OTHER' })).toBe(false);
    expect(isOrderOf(bare, { ...row, taskId: 'task2', ownerId: OWNER })).toBe(true);
  });

  it('what became of one is said once: a later word does not open or change it', () => {
    const { order: made } = chat.beginOrder(order());
    chat.settleOrder(made.id, 'begun', { threadKey: 'work:C1:1.1', hidden: true });
    chat.settleOrder(made.id, 'sent', { taskId: 'task1' });
    chat.settleOrder(made.id, 'begun');
    chat.settleOrder(made.id, 'refused');
    expect(open().read().orders[0]).toMatchObject({ state: 'sent', taskId: 'task1', hidden: true });
  });

  it('one that is lost is said in the same write, once', () => {
    const { order: made } = chat.beginOrder(order());
    chat.loseOrder(made.id, { text: 'It did not arrive.' });
    chat.loseOrder(made.id, { text: 'It did not arrive.' });
    chat = open();
    expect(chat.unsettledOrders()).toEqual([]);
    expect(chat.read().posts).toMatchObject([{ by: 'project', text: 'It did not arrive.', userId: OWNER }]);
  });

  it('a second run of a turn sees what the first gave, and not its own', () => {
    chat.beginOrder(order());
    expect(chat.ordersFor('t1', 't1#2', ['u1'])).toHaveLength(1);
    expect(chat.ordersFor('t1', 't1#1', ['u1'])).toEqual([]);
    // The same post sent again is another turn; a report that goes on from it is not a second try of it.
    expect(chat.ordersFor('t2', 't2#1', ['u1'])).toHaveLength(1);
    expect(chat.ordersFor('t3', 't3#1', [])).toEqual([]);
  });

  it('an order that carried several messages is found by each of them', () => {
    chat.beginOrder(order({ posts: ['u1', 'u2'] }));
    expect(chat.ordersFor('t2', 't2#1', ['u2'])).toHaveLength(1);
    expect(chat.ordersFor('t2', 't2#1', ['u3'])).toEqual([]);
  });

  it('counts what the project gave by itself since a person last wrote, also after a restart', () => {
    say('go');
    clock = 2_000;
    for (const key of ['a', 'b']) chat.beginOrder(order({ key, own: true }));
    chat.beginOrder(order({ key: 'c' }));
    chat = open();
    expect(chat.ownOrders()).toBe(2);
    clock = 3_000;
    say('go on');
    expect(chat.ownOrders()).toBe(0);
  });
});

describe('suggestions', () => {
  it('one press starts it', () => {
    const turn = chat.startTurn({ kind: 'person', postIds: [], eventIds: [], userId: OWNER });
    const suggestions = [
      { id: 's1', title: 'Fix B', context: 'Fix it', rootPostId: 'u1', words: 'B is broken', state: 'open' as const },
    ];
    chat.endTurn(turn.id, { post: { id: 'a1', text: 'Shall I?', suggestions }, posts: 'answered' });
    expect(chat.moveSuggestion('s1', 'open', 'starting', { startedBy: OWNER })?.startedBy).toBe(OWNER);
    expect(open().moveSuggestion('s1', 'open', 'starting')).toBeUndefined();
  });
});
