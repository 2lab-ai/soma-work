/** .prd/49 §5 (#1721) — a message of our own, looked for in a thread by what it carries. */
import { describe, expect, it, vi } from 'vitest';
import { SlackApiHelper } from '../slack-api-helper';

const mine = [{ type: 'context' }];
const helper = (replies: ReturnType<typeof vi.fn>) =>
  new SlackApiHelper({
    client: { conversations: { replies }, auth: { test: async () => ({ user_id: 'UBOT' }) } },
  } as never);

describe('SlackApiHelper.findOwnReplies', () => {
  it('every page since `oldest`, this bot’s alone; the root is not a reply, whatever it carries', async () => {
    const replies = vi
      .fn()
      .mockResolvedValueOnce({
        messages: [
          { ts: '1.1', user: 'UBOT', blocks: mine },
          { ts: '2.1', user: 'UBOT' },
          { ts: '2.2', user: 'UOTHER', blocks: mine },
          { ts: '3.1', user: 'UBOT', blocks: mine },
        ],
        response_metadata: { next_cursor: 'p2' },
      })
      .mockResolvedValueOnce({
        messages: [
          { ts: '1.1', user: 'UBOT', blocks: mine },
          { ts: '4.1', user: 'UBOT', blocks: mine },
        ],
        response_metadata: { next_cursor: '' },
      });
    const found = await helper(replies).findOwnReplies('C1', '1.1', 100, (m) => m.blocks?.length === 1);
    expect(found).toEqual(['3.1', '4.1']);
    expect(replies.mock.calls.map(([args]) => args)).toEqual([
      { channel: 'C1', ts: '1.1', oldest: '100', limit: 200, cursor: undefined },
      { channel: 'C1', ts: '1.1', oldest: '100', limit: 200, cursor: 'p2' },
    ]);
  });

  it('Slack does not say: not an empty answer', async () => {
    const replies = vi.fn().mockRejectedValue(new Error('timeout'));
    await expect(helper(replies).findOwnReplies('C1', '1.1', 100, () => true)).rejects.toThrow('timeout');
  });
});
