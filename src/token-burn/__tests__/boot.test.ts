import { describe, expect, it } from 'vitest';
import { resolveAlertChannel, shareableTitle } from '../boot';

/** A conversations.list double: pages of channels; `privateDenied` answers missing_scope when private is asked. */
function lister(pages: Array<Array<{ id: string; name: string }>>, privateDenied = false) {
  const calls: Array<{ types: string; cursor?: string }> = [];
  return {
    calls,
    conversations: {
      list: async (args: { types: string; cursor?: string }) => {
        calls.push({ types: args.types, cursor: args.cursor });
        if (privateDenied && args.types.includes('private_channel')) {
          throw Object.assign(new Error('missing_scope'), { data: { error: 'missing_scope' } });
        }
        const at = args.cursor ? Number(args.cursor) : 0;
        return { channels: pages[at], response_metadata: { next_cursor: at + 1 < pages.length ? String(at + 1) : '' } };
      },
    },
  };
}

describe('resolveAlertChannel (review #4)', () => {
  it('takes a channel id as it is — C… and G… alike', async () => {
    const c = lister([[]]);
    expect(await resolveAlertChannel(c as any, 'C0CHAN0001')).toBe('C0CHAN0001');
    expect(await resolveAlertChannel(c as any, 'G0PRIV0001')).toBe('G0PRIV0001');
    expect(c.calls).toEqual([]);
  });

  it('finds a name on any page, private channels included', async () => {
    const c = lister([[{ id: 'C1', name: 'general' }], [{ id: 'G2', name: 'ai' }]]);
    expect(await resolveAlertChannel(c as any, '#ai')).toBe('G2');
    expect(c.calls.map((x) => x.types)).toEqual(['public_channel,private_channel', 'public_channel,private_channel']);
  });

  it('falls back to public channels without the private scope, and is null when nothing matches', async () => {
    const c = lister([[{ id: 'C3', name: 'ai' }]], true);
    expect(await resolveAlertChannel(c as any, '#ai')).toBe('C3');
    expect(await resolveAlertChannel(lister([[{ id: 'C1', name: 'general' }]]) as any, '#ai')).toBeNull();
  });
});

describe('shareableTitle (review: private titles never reach the channel)', () => {
  const registry = (ch: string) =>
    ch === 'C0PUBLIC01' ? { isPrivate: false } : ch === 'C0PRIVAT01' ? { isPrivate: true } : undefined;
  it("shows a public task's title and hides a private, DM or unknown one", () => {
    expect(shareableTitle({ title: 'Refactor', channelId: 'C0PUBLIC01' }, registry)).toBe('Refactor');
    expect(shareableTitle({ title: 'Salary review', channelId: 'C0PRIVAT01' }, registry)).toBeUndefined();
    expect(shareableTitle({ title: 'Mine', channelId: 'D0DIRECT01' }, registry)).toBeUndefined();
    expect(shareableTitle({ title: 'Unknown', channelId: 'C0UNKNOWN1' }, registry)).toBeUndefined();
    expect(shareableTitle(undefined, registry)).toBeUndefined();
  });
});
