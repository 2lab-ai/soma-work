/**
 * `TurnInputChannel` contract (user-steering WU1).
 *
 * The channel is the `prompt` argument of a streaming-input `query()` call: it
 * yields the turn's initial user message first, then whatever the host pushes
 * mid-turn, and terminates only on `close()`. Everything the SDK needs is here
 * — the tests pin the ordering and the closed-channel semantics because the
 * CLI child process lives exactly as long as this iterator does.
 */

import { describe, expect, it } from 'vitest';
import type { SteerUserMessage } from '../turn-input-channel';
import { buildInitialUserMessage, TurnInputChannel } from '../turn-input-channel';

function userMessage(text: string): SteerUserMessage {
  return {
    type: 'user',
    message: { role: 'user', content: text },
    parent_tool_use_id: null,
  };
}

function steerMessage(text: string, uuid: string): SteerUserMessage {
  return { ...userMessage(text), uuid: uuid as SteerUserMessage['uuid'] };
}

async function drain(channel: TurnInputChannel): Promise<SteerUserMessage[]> {
  const out: SteerUserMessage[] = [];
  for await (const m of channel) out.push(m);
  return out;
}

describe('TurnInputChannel (user-steering WU1)', () => {
  it('yields the initial message first', async () => {
    const channel = new TurnInputChannel(userMessage('first'));
    const iterator = channel[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    expect(first.value?.message.content).toBe('first');
  });

  it('yields pushed messages in order after the initial one, then ends on close()', async () => {
    const channel = new TurnInputChannel(userMessage('first'));
    channel.push(userMessage('second'));
    channel.push(userMessage('third'));
    channel.close();

    const messages = await drain(channel);
    expect(messages.map((m) => m.message.content)).toEqual(['first', 'second', 'third']);
  });

  it('parks the consumer until a push arrives (mid-turn injection)', async () => {
    const channel = new TurnInputChannel(userMessage('first'));
    const iterator = channel[Symbol.asyncIterator]();
    await iterator.next();

    let settled = false;
    const pending = iterator.next().then((r) => {
      settled = true;
      return r;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    channel.push(userMessage('steered'));
    const next = await pending;
    expect(next.done).toBe(false);
    expect(next.value?.message.content).toBe('steered');
  });

  it('close() releases a parked consumer', async () => {
    const channel = new TurnInputChannel(userMessage('first'));
    const iterator = channel[Symbol.asyncIterator]();
    await iterator.next();
    const pending = iterator.next();
    channel.close();
    expect((await pending).done).toBe(true);
  });

  it('push() returns true while open and false after close()', async () => {
    const channel = new TurnInputChannel(userMessage('first'));
    expect(channel.push(userMessage('second'))).toBe(true);
    channel.close();
    expect(channel.isClosed).toBe(true);
    expect(channel.push(userMessage('too late'))).toBe(false);

    const messages = await drain(channel);
    expect(messages.map((m) => m.message.content)).toEqual(['first', 'second']);
  });

  it('close() is idempotent', async () => {
    const channel = new TurnInputChannel(userMessage('first'));
    channel.close();
    channel.close();
    expect(await drain(channel)).toHaveLength(1);
  });

  it('records pushed steer uuids in push order, excluding the initial message', () => {
    const channel = new TurnInputChannel(steerMessage('first', 'u-initial'));
    expect(channel.pushedUuids()).toEqual([]);

    channel.push(steerMessage('second', 'u-1'));
    channel.push(userMessage('uuid-less'));
    channel.push(steerMessage('third', 'u-2'));

    expect(channel.pushedUuids()).toEqual(['u-1', 'u-2']);
  });

  it('does not record a uuid for a push refused after close()', () => {
    const channel = new TurnInputChannel(userMessage('first'));
    channel.push(steerMessage('second', 'u-1'));
    channel.close();
    expect(channel.push(steerMessage('too late', 'u-2'))).toBe(false);
    expect(channel.pushedUuids()).toEqual(['u-1']);
  });

  it('seal() refuses further pushes without ending the iterator', async () => {
    // The settlement of a turn snapshots `pushedUuids()` and then awaits the
    // interrupt round-trip. A push accepted during that await would never be
    // settled, so the host seals the channel FIRST. Sealing must not end the
    // stream the way `close()` does: the CLI still has to drain what is queued
    // (and stays alive until the settlement closes it).
    const channel = new TurnInputChannel(userMessage('first'));
    channel.push(steerMessage('second', 'u-1'));
    channel.seal();

    expect(channel.push(steerMessage('too late', 'u-2'))).toBe(false);
    expect(channel.pushedUuids()).toEqual(['u-1']);
    expect(channel.isClosed).toBe(false);

    const iterator = channel[Symbol.asyncIterator]();
    expect((await iterator.next()).value?.message.content).toBe('first');
    expect((await iterator.next()).value?.message.content).toBe('second');
    const parked = iterator.next();
    channel.close();
    expect((await parked).done).toBe(true);
  });

  it('seal() is idempotent and close() after seal still ends the stream', async () => {
    const channel = new TurnInputChannel(userMessage('first'));
    channel.seal();
    channel.seal();
    channel.close();
    expect(channel.isClosed).toBe(true);
    expect(await drain(channel)).toHaveLength(1);
  });

  it('pushedUuids() hands back a copy (callers cannot mutate the record)', () => {
    const channel = new TurnInputChannel(userMessage('first'));
    channel.push(steerMessage('second', 'u-1'));
    channel.pushedUuids().push('forged');
    expect(channel.pushedUuids()).toEqual(['u-1']);
  });

  // A `result` the CLI sent that the host has not processed yet (2026-11-12):
  // the CLI ended a turn there, so a message pushed now would open a turn of
  // its own that the host then cuts when it gets to that result.
  it('refuses a steer while a result is in transit, and takes it again once the host has processed it', () => {
    const channel = new TurnInputChannel(userMessage('first'));
    expect(channel.acceptsPushes).toBe(true);

    channel.holdPushes();
    expect(channel.acceptsPushes).toBe(false);
    expect(channel.push(steerMessage('in the gap', 'u-1'))).toBe(false);
    expect(channel.pushedUuids()).toEqual([]);
    // Still held: nothing reopened yet.
    expect(channel.takeReopened()).toBe(false);

    channel.releasePushes();
    expect(channel.acceptsPushes).toBe(true);
    // A push was refused meanwhile: the caller is told the input is open again — once.
    expect(channel.takeReopened()).toBe(true);
    expect(channel.takeReopened()).toBe(false);
    expect(channel.push(steerMessage('again', 'u-1'))).toBe(true);
    expect(channel.pushedUuids()).toEqual(['u-1']);
  });

  it('takeReopened() says nothing when no push was refused', () => {
    const channel = new TurnInputChannel(userMessage('first'));
    channel.holdPushes();
    channel.releasePushes();
    expect(channel.takeReopened()).toBe(false);
    // More releases than holds change nothing.
    channel.releasePushes();
    expect(channel.acceptsPushes).toBe(true);
  });

  // PR #1227 review: the refusal must outlive a result that arrives before the host said "reopened" — or a
  // message refused in the first gap waits for the turn's end although the turn went on.
  it('a refusal is remembered across a second result in transit, until the input is really open', () => {
    const channel = new TurnInputChannel(userMessage('first'));
    channel.holdPushes(); // result A arrives
    expect(channel.push(steerMessage('in the gap', 'u-1'))).toBe(false);
    channel.releasePushes(); // the host processed A ...
    channel.holdPushes(); // ... and result B arrived before it could say so
    expect(channel.takeReopened()).toBe(false);
    channel.releasePushes(); // the host processed B
    expect(channel.takeReopened()).toBe(true);
  });

  it('two results in transit at once: the input stays shut until the host has processed both', () => {
    const channel = new TurnInputChannel(userMessage('first'));
    channel.holdPushes();
    channel.holdPushes();
    expect(channel.push(steerMessage('in the gap', 'u-1'))).toBe(false);

    channel.releasePushes(); // one of the two processed
    expect(channel.acceptsPushes).toBe(false);
    expect(channel.takeReopened()).toBe(false);
    expect(channel.push(steerMessage('still in the gap', 'u-1'))).toBe(false);

    channel.releasePushes();
    expect(channel.acceptsPushes).toBe(true);
    expect(channel.takeReopened()).toBe(true);
    expect(channel.push(steerMessage('now', 'u-1'))).toBe(true);
  });

  it('a result in transit does not hold a host-authored message', async () => {
    const channel = new TurnInputChannel(userMessage('first'));
    channel.holdPushes();
    expect(channel.pushUntracked(userMessage('host note'))).toBe(true);
    channel.close();
    expect((await drain(channel)).map((m) => m.message.content)).toEqual(['first', 'host note']);
  });

  it('a sealed or closed channel stays shut whatever is released', () => {
    const channel = new TurnInputChannel(userMessage('first'));
    channel.holdPushes();
    expect(channel.push(steerMessage('in the gap', 'u-0'))).toBe(false);
    channel.seal();
    channel.releasePushes();
    expect(channel.acceptsPushes).toBe(false);
    expect(channel.takeReopened()).toBe(false);
    expect(channel.push(steerMessage('too late', 'u-1'))).toBe(false);
  });
});

describe('buildInitialUserMessage — audio attachments (.prd/47)', () => {
  it('is the prompt text alone without attachments', () => {
    expect(buildInitialUserMessage('hi', 'u1').message).toEqual({ role: 'user', content: 'hi' });
    expect(buildInitialUserMessage('hi', 'u1', []).message).toEqual({ role: 'user', content: 'hi' });
  });

  it('puts the clips after the text when there are any', () => {
    const audio = { type: 'audio', source: { type: 'base64', media_type: 'audio/wav', data: 'UklGRg==' } };
    const message = buildInitialUserMessage('what does it say?', 'u1', [audio]);
    expect(message.uuid).toBe('u1');
    expect(message.message).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'what does it say?' }, audio],
    });
  });
});
