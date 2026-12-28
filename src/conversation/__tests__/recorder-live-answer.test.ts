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
import {
  beginAssistantSpeech,
  createConversation,
  getConversation,
  recordAssistantSpeech,
  recordAssistantTurn,
  recordUserTurn,
  setOnTurnRecordedCallback,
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

/** The end of each conversation's running turn, as the executor holds it. */
const ends = new Map<string, () => void>();
const end = (cid: string) => ends.get(cid)?.();

/** A conversation in which a turn runs. */
function conversation(): string {
  const cid = createConversation('C1', `1.${++n}`, 'U1', 'Zhuge');
  ends.set(cid, beginAssistantSpeech(cid));
  ask(cid, 'do it');
  return cid;
}

describe('the answer of a running turn', () => {
  it('A7: grows with each thing said, and settles once', async () => {
    const cid = conversation();
    recordAssistantSpeech(cid, { text: 'Reading the code.' });
    recordAssistantSpeech(cid, { text: 'Found it.' });
    await settle();
    expect(await turnsOf(cid)).toEqual([
      ['user', 'do it'],
      ['assistant', 'Reading the code.\n\nFound it.', 'live'],
    ]);
    expect(summarizeResponse).not.toHaveBeenCalled();
    recordAssistantSpeech(cid, { text: 'Fixed.' });
    recordAssistantTurn(cid, 'Reading the code.\nFound it.\nFixed.');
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
    recordAssistantSpeech(cid, { text: 'Starting.' });
    recordAssistantSpeech(cid, { text: '**Half way**', via: 'thread' });
    recordAssistantSpeech(cid, { text: 'Done.' });
    recordAssistantTurn(cid, 'Starting.\nDone.');
    await settle();
    expect(await lastOf(cid)).toEqual(['assistant', 'Starting.\n\n**Half way**\n\nDone.']);
  });

  it('a final text the stream never carried is added; one that does not match what was said stands whole', async () => {
    const added = conversation();
    recordAssistantSpeech(added, { text: 'Looking.' });
    recordAssistantTurn(added, 'Looking.\nThe result.');
    const other = conversation();
    recordAssistantSpeech(other, { text: 'Looking.' });
    recordAssistantSpeech(other, { text: 'ping', via: 'thread' });
    recordAssistantTurn(other, 'Something else.');
    await settle();
    expect(await lastOf(added)).toEqual(['assistant', 'Looking.\n\nThe result.']);
    expect(await lastOf(other)).toEqual(['assistant', 'ping\n\nSomething else.']);
  });

  it('A8: a stopped turn keeps what it said', async () => {
    const cid = conversation();
    recordAssistantSpeech(cid, { text: 'Half of it.' });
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
    recordAssistantSpeech(cid, { text: 'One.' });
    ask(cid, 'and this too', true);
    recordAssistantSpeech(cid, { text: 'Two.' });
    recordAssistantTurn(cid, 'One.\nTwo.');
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
    recordAssistantSpeech(cid, { text: 'One.' });
    ask(cid, 'thanks', true);
    recordAssistantTurn(cid, 'One.');
    await settle();
    expect((await turnsOf(cid)).map((t) => t[1])).toEqual(['do it', 'One.', 'thanks']);
  });

  it('what a reader is not shown is not shown here either, and does not break the settling', async () => {
    const cid = conversation();
    recordAssistantSpeech(cid, { text: 'Prompt is too long', shown: '' });
    await settle();
    expect(await turnsOf(cid)).toEqual([['user', 'do it']]);
    recordAssistantSpeech(cid, { text: '{"type":"user_choice"} Pick one.', shown: 'Pick one.' });
    recordAssistantTurn(cid, 'Prompt is too long\n{"type":"user_choice"} Pick one.');
    await settle();
    expect(await lastOf(cid)).toEqual(['assistant', 'Pick one.']);
  });

  it('a turn that showed nothing on the way is recorded as before', async () => {
    const cid = conversation();
    recordAssistantTurn(cid, 'a\nb');
    const silent = conversation();
    recordAssistantSpeech(silent, { text: '(no message)', shown: '' });
    recordAssistantTurn(silent, '(no message)');
    await settle();
    expect(await lastOf(cid)).toEqual(['assistant', 'a\nb']);
    expect(await lastOf(silent)).toEqual(['assistant', '(no message)']);
  });

  it('the next turn starts clean, whatever the last one left', async () => {
    const cid = conversation();
    recordAssistantSpeech(cid, { text: 'Old.' });
    ask(cid, 'new request');
    recordAssistantTurn(cid, 'New.');
    await settle();
    expect((await turnsOf(cid)).map((t) => t[1])).toEqual(['do it', 'Old.', 'new request', 'New.']);
  });

  it('is written on the way, and a file a dead process left live reads as said, not as still going', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cid = conversation();
    recordAssistantSpeech(cid, { text: 'So far.' });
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
    recordAssistantSpeech(cid, { text: 'Half.' });
    end(cid);
    recordAssistantSpeech(cid, { text: 'late', via: 'thread' });
    await settle();
    expect(await turnsOf(cid)).toEqual([
      ['user', 'do it'],
      ['assistant', 'Half.'],
      ['assistant', 'late'],
    ]);
    // The same with nothing said on the way, and after a turn recorded whole.
    const other = conversation();
    recordAssistantTurn(other, 'Done.');
    end(other);
    recordAssistantSpeech(other, { text: 'late', via: 'thread' });
    recordAssistantSpeech(other, { text: '(no message)', shown: '' });
    await settle();
    expect((await turnsOf(other)).slice(1)).toEqual([
      ['assistant', 'Done.'],
      ['assistant', 'late'],
    ]);
    expect(told.filter((t) => t.live && t.rawContent === 'late')).toEqual([]);
  });

  it('a turn that took the place of one still ending: the old end does not close the new answer', async () => {
    const cid = conversation();
    recordAssistantSpeech(cid, { text: 'Old.' });
    const endNew = beginAssistantSpeech(cid);
    ask(cid, 'instead');
    recordAssistantSpeech(cid, { text: 'New.' });
    end(cid); // the superseded turn’s `finally`, late
    recordAssistantSpeech(cid, { text: 'More.' });
    await settle();
    expect(await turnsOf(cid)).toEqual([
      ['user', 'do it'],
      ['assistant', 'Old.'],
      ['user', 'instead'],
      ['assistant', 'New.\n\nMore.', 'live'],
    ]);
    endNew();
    await settle();
    expect(await lastOf(cid)).toEqual(['assistant', 'New.\n\nMore.']);
  });
});
