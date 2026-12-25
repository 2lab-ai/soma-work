import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getChannelDescription, invalidateChannelCache } from '../channel-description-cache';
import { registerChannel, scanChannels, unregisterChannel, upsertChannel } from '../channel-registry';
import { forgetUserNames, resolveUserName } from '../user-name-cache';

const HOUR = 60 * 60 * 1000;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('resolveUserName — a turn never waits for a name this host knows', () => {
  const slack = (answer: (id: string) => Promise<string>) => ({ getUserName: vi.fn(answer) });

  beforeEach(() => {
    forgetUserNames();
  });

  it('asks once for someone new, then answers from memory for six hours', async () => {
    const api = slack(async () => 'Ada');
    await expect(resolveUserName(api, 'U1')).resolves.toBe('Ada');
    await expect(resolveUserName(api, 'U1')).resolves.toBe('Ada');
    expect(api.getUserName).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(6 * HOUR);
    await expect(resolveUserName(api, 'U1')).resolves.toBe('Ada');
    expect(api.getUserName).toHaveBeenCalledTimes(2);
  });

  it('a name the host keeps answers at once; Slack’s current one is there for the next message', async () => {
    let tell: (name: string) => void = () => {};
    const api = slack(
      () =>
        new Promise((resolve) => {
          tell = resolve;
        }),
    );
    await expect(resolveUserName(api, 'U1', 'Old name')).resolves.toBe('Old name');
    await vi.advanceTimersByTimeAsync(0);
    tell('New name');
    await vi.advanceTimersByTimeAsync(0);
    await expect(resolveUserName(api, 'U1', 'Old name')).resolves.toBe('New name');
    expect(api.getUserName).toHaveBeenCalledTimes(1);
  });

  it('several messages of someone new share one question', async () => {
    const api = slack(async () => 'Ada');
    await expect(Promise.all([resolveUserName(api, 'U1'), resolveUserName(api, 'U1')])).resolves.toEqual([
      'Ada',
      'Ada',
    ]);
    expect(api.getUserName).toHaveBeenCalledTimes(1);
  });

  it('goes on with the id when Slack fails or does not answer in 5 s, and asks again next time', async () => {
    await expect(
      resolveUserName(
        slack(async () => {
          throw new Error('ratelimited');
        }),
        'U1',
      ),
    ).resolves.toBe('U1');
    // What the helper answers when Slack did not: not a name to keep.
    await expect(
      resolveUserName(
        slack(async (id) => id),
        'U1',
      ),
    ).resolves.toBe('U1');

    // One that nobody answers is asked again later, not waited for by everyone after it.
    const api = slack(() => new Promise(() => {}));
    const silent = resolveUserName(api, 'U2');
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(silent).resolves.toBe('U2');
    await vi.advanceTimersByTimeAsync(5_000);
    void resolveUserName(api, 'U2');
    expect(api.getUserName).toHaveBeenCalledTimes(2);

    await expect(
      resolveUserName(
        slack(async () => 'Ada'),
        'U1',
      ),
    ).resolves.toBe('Ada');
  });
});

describe('getChannelDescription — an old answer now beats a fresh one later', () => {
  const client = (answer: () => Promise<unknown>) => ({ conversations: { info: vi.fn(answer) } }) as never;
  const infoOf = (c: never) => (c as any).conversations.info as ReturnType<typeof vi.fn>;
  const channel = (purpose: string) => ({ channel: { purpose: { value: purpose }, topic: {} } });

  beforeEach(() => {
    invalidateChannelCache('C1');
  });

  it('waits only the first time; past the TTL it answers what it knows and looks again beside', async () => {
    const purposes = ['first', 'second'];
    const c = client(async () => channel(purposes.shift() as string));
    await expect(getChannelDescription(c, 'C1')).resolves.toContain('first');
    await expect(getChannelDescription(c, 'C1')).resolves.toContain('first');
    expect(infoOf(c)).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    await expect(getChannelDescription(c, 'C1')).resolves.toContain('first');
    await vi.advanceTimersByTimeAsync(0);
    await expect(getChannelDescription(c, 'C1')).resolves.toContain('second');
    expect(infoOf(c)).toHaveBeenCalledTimes(2);
  });

  it('two turns that ask at once share one call, and a DM asks nothing', async () => {
    const c = client(async () => channel('p'));
    await Promise.all([getChannelDescription(c, 'C1'), getChannelDescription(c, 'C1')]);
    await expect(getChannelDescription(c, 'D1')).resolves.toBe('');
    expect(infoOf(c)).toHaveBeenCalledTimes(1);
  });

  it('a channel the start-up scan, a join or the bot itself described is asked about by no turn', async () => {
    const said = (id: string, purpose: string) => ({ id, is_member: true, purpose: { value: purpose }, topic: {} });
    const slack = {
      conversations: {
        list: vi.fn(async () => ({ channels: [said('C1', 'scanned'), said('C2', '')], response_metadata: {} })),
        info: vi.fn(async () => ({ channel: said('C3', 'joined') })),
      },
    } as never;
    await scanChannels(slack);
    await registerChannel(slack, 'C3');
    upsertChannel({ id: 'C4', name: 'made', purpose: 'made here' });

    const c = client(async () => channel('asked'));
    await expect(getChannelDescription(c, 'C1')).resolves.toBe('scanned');
    await expect(getChannelDescription(c, 'C2')).resolves.toBe('');
    await expect(getChannelDescription(c, 'C3')).resolves.toBe('joined');
    await expect(getChannelDescription(c, 'C4')).resolves.toBe('made here');
    expect(infoOf(c)).not.toHaveBeenCalled();
  });

  it('a scan asked before a turn’s own look, and answered after it, does not put the old description back', async () => {
    let answerScan: (purpose: string) => void = () => {};
    const slack = {
      conversations: {
        list: vi.fn(
          () =>
            new Promise((resolve) => {
              answerScan = (purpose) =>
                resolve({
                  channels: [{ id: 'C1', is_member: true, purpose: { value: purpose }, topic: {} }],
                  response_metadata: {},
                });
            }),
        ),
      },
    } as never;
    const scan = scanChannels(slack); // the clock stands still: it cannot tell which was asked first
    const c = client(async () => channel('new'));
    await expect(getChannelDescription(c, 'C1')).resolves.toBe('new');
    answerScan('old');
    await scan;
    await expect(getChannelDescription(c, 'C1')).resolves.toBe('new');

    // A scan asked after it is the newer word.
    const again = scanChannels(slack);
    answerScan('newer');
    await again;
    await expect(getChannelDescription(c, 'C1')).resolves.toBe('newer');
    expect(infoOf(c)).toHaveBeenCalledTimes(1);
  });

  it.each([
    'a join',
    'the re-read after the bot’s own write',
  ])('%s asked before a turn’s own look, and answered after it, does not put the old description back', async (reader) => {
    let answer: (purpose: string) => void = () => {};
    const info = vi.fn(
      () =>
        new Promise((resolve) => {
          answer = (purpose) => resolve({ channel: { id: 'C5', purpose: { value: purpose }, topic: {} } });
        }),
    );
    const slack = { conversations: { info } } as never;
    if (reader === 'a join') {
      void registerChannel(slack, 'C5');
    } else {
      upsertChannel({ id: 'C5', name: 'made', purpose: 'repo: acme/widget' });
      const join = registerChannel(slack, 'C5');
      answer('no repo yet'); // Slack's stale word is kept out, and read once more when the window ends
      await join;
      await vi.advanceTimersByTimeAsync(2 * 60_000 + 1_000);
      expect(info).toHaveBeenCalledTimes(2);
    }
    invalidateChannelCache('C5');
    const c = client(async () => channel('new'));
    await expect(getChannelDescription(c, 'C5')).resolves.toBe('new');
    answer('old');
    await vi.advanceTimersByTimeAsync(0);
    await expect(getChannelDescription(c, 'C5')).resolves.toBe('new');
    expect(infoOf(c)).toHaveBeenCalledTimes(1);
    unregisterChannel('C5');
  });

  it('the re-read after the bot’s own write is what the next turn reads', async () => {
    const purposes = ['no repo yet', 'said by Slack'];
    const slack = { conversations: { info: vi.fn(async () => channel(purposes.shift() as string)) } } as never;
    upsertChannel({ id: 'C5', name: 'made', purpose: 'repo: acme/widget' });
    await registerChannel(slack, 'C5');
    const c = client(async () => channel('asked'));
    await expect(getChannelDescription(c, 'C5')).resolves.toBe('repo: acme/widget');
    await vi.advanceTimersByTimeAsync(2 * 60_000 + 1_000);
    await expect(getChannelDescription(c, 'C5')).resolves.toBe('said by Slack');
    expect(infoOf(c)).not.toHaveBeenCalled();
    unregisterChannel('C5');
  });

  it.each([
    'a scan',
    'a join',
    'the bot itself',
  ])('a look that fails answers what %s told meanwhile', async (teller) => {
    let fail: () => void = () => {};
    const c = client(() => new Promise((_resolve, reject) => (fail = () => reject(new Error('ratelimited')))));
    const asked = getChannelDescription(c, 'C1');
    await vi.advanceTimersByTimeAsync(0);
    const told = { id: 'C1', is_member: true, purpose: { value: 'told meanwhile' }, topic: {} };
    const slack = {
      conversations: {
        list: async () => ({ channels: [told], response_metadata: {} }),
        info: async () => ({ channel: told }),
      },
    } as never;
    if (teller === 'a scan') await scanChannels(slack);
    else if (teller === 'a join') await registerChannel(slack, 'C1');
    else upsertChannel({ id: 'C1', name: 'made', purpose: 'told meanwhile' });
    fail();
    await expect(asked).resolves.toBe('told meanwhile');
  });

  it('a channel that cannot be read has no description', async () => {
    const c = client(async () => {
      throw new Error('channel_not_found');
    });
    await expect(getChannelDescription(c, 'C1')).resolves.toBe('');
  });
});
