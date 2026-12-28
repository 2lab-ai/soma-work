/**
 * .prd/49 §4 (D10–D12) — the answer of a running turn grows in its conversation as things are said, settles once when
 * the turn ends, and keeps what was said when the turn is stopped, interrupted by a person, or its process dies.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dirs = vi.hoisted(() => ({ data: '' }));
vi.mock('../../env-paths', async () => {
  const nodeFs = await import('node:fs');
  const nodeOs = await import('node:os');
  dirs.data = nodeFs.mkdtempSync(`${nodeOs.tmpdir()}/recorder-live-`);
  return { IS_DEV: true, DATA_DIR: dirs.data };
});
const summarizeResponse = vi.hoisted(() => vi.fn(async () => ({ title: 't', body: 'b' })));
vi.mock('../summarizer', () => ({ summarizeResponse, generateSessionSummaryTitle: vi.fn(async () => null) }));

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AssistantSpeech } from '@soma/slack/pipeline/stream-executor';
import {
  assistantThreadVoice,
  beginAssistantSpeech,
  createConversation,
  getConversation,
  recordUserTurn,
  setOnTurnRecordedCallback,
  recordAssistantTurn as settleAssistantTurn,
} from '../recorder';
import type { ConversationTurn } from '../types';

let told: ConversationTurn[] = [];
let n = 0;
const file = (cid: string) => join(dirs.data, 'conversations', `${cid}.json`);
const settle = () => new Promise((r) => setTimeout(r, 20));
const turnsOf = async (cid: string) =>
  ((await getConversation(cid))?.turns ?? []).map((t) => [t.role, t.rawContent, ...(t.live ? ['live'] : [])]);
const lastOf = async (cid: string) => (await turnsOf(cid)).slice(-1)[0];
const ask = (cid: string, text: string, steered = false) =>
  recordUserTurn(cid, text, 'Zhuge', 'U1', undefined, {
    origin: { by: 'user', ...(steered ? { steered: true } : {}) },
  });

beforeEach(() => {
  told = [];
  summarizeResponse.mockClear();
  setOnTurnRecordedCallback((_id, turn) => told.push({ ...turn }));
});
afterEach(settle);
afterAll(() => setOnTurnRecordedCallback(() => {}));

/** Each conversation's running turn, as the executor holds it. */
const turns = new Map<string, AssistantSpeech>();
const say = (cid: string, text: string, shown = text) => turns.get(cid)?.say({ text, shown });
const send = (cid: string, text: string) => assistantThreadVoice(cid)(text);
const answer = (cid: string, text: string) => settleAssistantTurn(cid, text, turns.get(cid));
const end = (cid: string) => turns.get(cid)?.end();

/** A conversation in which a turn runs. */
function conversation(): string {
  const cid = createConversation('C1', `1.${++n}`, 'U1', 'Zhuge');
  turns.set(cid, beginAssistantSpeech(cid));
  ask(cid, 'do it');
  return cid;
}

describe('the answer of a running turn', () => {
  it('A7: grows with each thing said, and settles once', async () => {
    const cid = conversation();
    say(cid, 'Reading the code.');
    say(cid, 'Found it.');
    await settle();
    expect(await turnsOf(cid)).toEqual([
      ['user', 'do it'],
      ['assistant', 'Reading the code.\n\nFound it.', 'live'],
    ]);
    expect(summarizeResponse).not.toHaveBeenCalled();
    say(cid, 'Fixed.');
    answer(cid, 'Reading the code.\nFound it.\nFixed.');
    end(cid);
    await settle();
    expect(await turnsOf(cid)).toEqual([
      ['user', 'do it'],
      ['assistant', 'Reading the code.\n\nFound it.\n\nFixed.'],
    ]);
    const answers = told.filter((t) => t.role === 'assistant');
    expect(new Set(answers.map((t) => t.id)).size).toBe(1);
    expect(answers.filter((t) => t.live).map((t) => t.rawContent)).toEqual([
      'Reading the code.',
      'Reading the code.\n\nFound it.',
      'Reading the code.\n\nFound it.\n\nFixed.',
    ]);
    // Once the answer is on disk.
    await vi.waitFor(() => expect(summarizeResponse).toHaveBeenCalledTimes(1));
  });

  it('A6: a message sent to the thread stands where it was said, and stays when the answer settles', async () => {
    const cid = conversation();
    say(cid, 'Starting.');
    send(cid, '**Half way**');
    say(cid, 'Done.');
    answer(cid, 'Starting.\nDone.');
    await settle();
    expect(await lastOf(cid)).toEqual(['assistant', 'Starting.\n\n**Half way**\n\nDone.']);
  });

  it('a final text the stream never carried is added; one that does not match what was said stands whole', async () => {
    const added = conversation();
    say(added, 'Looking.');
    answer(added, 'Looking.\nThe result.');
    const other = conversation();
    say(other, 'Looking.');
    send(other, 'ping');
    answer(other, 'Something else.');
    await settle();
    expect(await lastOf(added)).toEqual(['assistant', 'Looking.\n\nThe result.']);
    expect(await lastOf(other)).toEqual(['assistant', 'ping\n\nSomething else.']);
  });

  it('A8: a stopped turn keeps what it said', async () => {
    const cid = conversation();
    say(cid, 'Half of it.');
    end(cid);
    await settle();
    expect(await lastOf(cid)).toEqual(['assistant', 'Half of it.']);
    // On disk too, once the write is through.
    await vi.waitFor(() => {
      const last = JSON.parse(readFileSync(file(cid), 'utf8')).turns.slice(-1)[0];
      expect(last).toMatchObject({ rawContent: 'Half of it.' });
      expect(last).not.toHaveProperty('live');
    });
  });

  it('A9: a person’s message closes the answer; what is said after it is another one', async () => {
    const cid = conversation();
    say(cid, 'One.');
    ask(cid, 'and this too', true);
    say(cid, 'Two.');
    answer(cid, 'One.\nTwo.');
    await settle();
    expect(await turnsOf(cid)).toEqual([
      ['user', 'do it'],
      ['assistant', 'One.'],
      ['user', 'and this too'],
      ['assistant', 'Two.'],
    ]);
  });

  it('a person’s message after the last words: no empty or repeated answer follows', async () => {
    const cid = conversation();
    say(cid, 'One.');
    ask(cid, 'thanks', true);
    answer(cid, 'One.');
    await settle();
    expect((await turnsOf(cid)).map((t) => t[1])).toEqual(['do it', 'One.', 'thanks']);
  });

  it('what a reader is not shown is not shown here either, and does not break the settling', async () => {
    const cid = conversation();
    say(cid, 'Prompt is too long', '');
    await settle();
    expect(await turnsOf(cid)).toEqual([['user', 'do it']]);
    say(cid, '{"type":"user_choice"} Pick one.', 'Pick one.');
    answer(cid, 'Prompt is too long\n{"type":"user_choice"} Pick one.');
    await settle();
    expect(await lastOf(cid)).toEqual(['assistant', 'Pick one.']);
  });

  it('a turn that showed nothing on the way is recorded as before', async () => {
    const cid = conversation();
    answer(cid, 'a\nb');
    const silent = conversation();
    say(silent, '(no message)', '');
    answer(silent, '(no message)');
    await settle();
    expect(await lastOf(cid)).toEqual(['assistant', 'a\nb']);
    expect(await lastOf(silent)).toEqual(['assistant', '(no message)']);
  });

  it('the next turn starts clean, whatever the last one left', async () => {
    const cid = conversation();
    say(cid, 'Old.');
    turns.set(cid, beginAssistantSpeech(cid));
    ask(cid, 'new request');
    answer(cid, 'New.');
    await settle();
    expect((await turnsOf(cid)).map((t) => t[1])).toEqual(['do it', 'Old.', 'new request', 'New.']);
  });

  it('is written on the way, and a file a dead process left live reads as said, not as still going', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cid = conversation();
    say(cid, 'So far.');
    for (let i = 0; i < 20; i++) await Promise.resolve();
    vi.advanceTimersByTime(2_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(readFileSync(file(cid), 'utf8')).toContain('So far.'));
    const left = JSON.parse(readFileSync(file(cid), 'utf8'));
    expect(left.turns.at(-1)).toMatchObject({ live: true });
    const copy = `${cid.slice(0, -4)}dead`;
    writeFileSync(file(copy), JSON.stringify({ ...left, id: copy }));
    expect(existsSync(file(copy))).toBe(true);
    expect((await getConversation(copy))?.turns.slice(-1)[0]).toMatchObject({
      rawContent: 'So far.',
      summarized: true,
    });
    expect((await getConversation(copy))?.turns.slice(-1)[0]).not.toHaveProperty('live');
    end(cid);
  });

  it('a message Slack took only after the turn had ended is an answer of its own: nothing is left going', async () => {
    const cid = conversation();
    say(cid, 'Half.');
    // Sent while the turn ran, and one sent by what it left running.
    const sent = assistantThreadVoice(cid);
    end(cid);
    sent('late');
    send(cid, 'later');
    await settle();
    expect(await turnsOf(cid)).toEqual([
      ['user', 'do it'],
      ['assistant', 'Half.'],
      ['assistant', 'late'],
      ['assistant', 'later'],
    ]);
    // The same with nothing said on the way, and after a turn recorded whole.
    const other = conversation();
    const sentToo = assistantThreadVoice(other);
    answer(other, 'Done.');
    sentToo('late');
    end(other);
    await settle();
    expect((await turnsOf(other)).slice(1)).toEqual([
      ['assistant', 'Done.'],
      ['assistant', 'late'],
    ]);
    expect(told.filter((t) => t.live && t.rawContent === 'late')).toEqual([]);
  });

  it('a turn that took the place of one still ending: neither says a word in the other’s answer', async () => {
    const cid = conversation();
    say(cid, 'Old.');
    // A message the old turn sent, still on its way to Slack when the new one begins.
    const sent = assistantThreadVoice(cid);
    const old = turns.get(cid)!;
    turns.set(cid, beginAssistantSpeech(cid));
    ask(cid, 'instead');
    say(cid, 'New.');
    old.say({ text: 'Old, late.', shown: 'Old, late.' });
    sent('Old, sent.');
    say(cid, 'More.');
    await settle();
    const rest = [
      ['user', 'do it'],
      ['assistant', 'Old.'],
      ['user', 'instead'],
    ];
    expect(await turnsOf(cid)).toEqual([
      ...rest,
      ['assistant', 'New.\n\nMore.', 'live'],
      ['assistant', 'Old, late.\n\nOld, sent.', 'live'],
    ]);
    // The old turn’s end, late: its own answer is over, with nothing said twice; the new one goes on.
    settleAssistantTurn(cid, 'Old.\nOld, late.', old);
    old.end();
    send(cid, 'And more.');
    await settle();
    expect(await turnsOf(cid)).toEqual([
      ...rest,
      ['assistant', 'New.\n\nMore.\n\nAnd more.', 'live'],
      ['assistant', 'Old, late.\n\nOld, sent.'],
    ]);
    answer(cid, 'New.\nMore.');
    await settle();
    expect(await turnsOf(cid)).toEqual([
      ...rest,
      ['assistant', 'New.\n\nMore.\n\nAnd more.'],
      ['assistant', 'Old, late.\n\nOld, sent.'],
    ]);
  });

  it('an answer whose turn never spoke here is recorded whole', async () => {
    const cid = createConversation('C1', `1.${++n}`, 'U1', 'Zhuge');
    settleAssistantTurn(cid, 'Whole.');
    await settle();
    expect(await turnsOf(cid)).toEqual([['assistant', 'Whole.']]);
  });
});
