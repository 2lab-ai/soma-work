/** Whose words they are, what they name, and which calls an approved merge answers. */
import { describe, expect, it } from 'vitest';
import { APPROVAL_LASTS_MS, leaveToMerge, mergedIn, ownWords, saysWord, sentencesOf } from '../approvals';
import { prKey, prUrl } from '../pull-requests';
import type { ChatApproval, ChatOrder } from '../store';

const PR = 'https://github.com/example/shop/pull/12';
const NEXT = 'https://github.com/example/shop/pull/13';

describe('whose words they are', () => {
  it('what a person quotes, or puts in a block of code, is not what they say', () => {
    const post = '> 병합해도 됩니다\n>배포해\n\n왜 안 했어?\n```ts\nmerge it\n```\n~~~~\n```\nship it\n~~~\n~~~~\n끝';
    expect(ownWords(post)).toEqual({ text: '왜 안 했어?\n끝', open: false });
  });

  it('what follows a block is theirs, also a mark on one line; without an end nobody can tell', () => {
    expect(ownWords('Merge #83.\n```CI log```\nActually do not merge #83.').text).toBe(
      'Merge #83.\n```CI log```\nActually do not merge #83.',
    );
    expect(ownWords('Merge #83.\n```\nlog\nActually do not.').open).toBe(true);
  });

  it('sentences are what they wrote, whole', () => {
    expect(sentencesOf('말 돌리지말고 내가 병합하라고 했는데\n니가  진행하라고. 81.5% done? Yes!')).toEqual([
      '말 돌리지말고 내가 병합하라고 했는데',
      '니가 진행하라고.',
      '81.5% done?',
      'Yes!',
    ]);
    expect(sentencesOf(' \n ')).toEqual([]);
  });

  it('a name stands by itself', () => {
    expect(saysWord('dev에 배포해', 'dev')).toBe(true);
    expect(saysWord('81만 병합해', '81')).toBe(true);
    for (const text of ['dev-tools', 'devops', 'PR 181', 'pr-81x']) {
      expect(saysWord(text, 'dev') || saysWord(text, '81')).toBe(false);
    }
    expect(saysWord('anything', '')).toBe(false);
  });
});

describe('a call that an approved merge answers', () => {
  const bash = (command: string) => ({ tool: 'Bash', input: { command } });
  const mergesOnly = (call: { tool: string; input: unknown }, approved: string[]) =>
    !!mergedIn(call)?.every((key) => approved.some((url) => prKey(url) === key));

  it('is that merge, by its whole address, and nothing beside it', () => {
    for (const command of [
      `gh pr merge ${PR} --squash`,
      'gh pr merge 12 -R example/shop --squash',
      'gh pr merge --repo=Example/Shop --merge 12 --match-head-commit 0123abc',
      `gh pr merge ${PR} --squash --subject "feat: it (#12)" 2>&1 | tail -5`,
      `cd /tmp/x && gh pr checks 12 -R example/shop && gh pr merge ${PR} -s; gh pr view ${PR} --json state --jq .state`,
      `gh pr merge ${PR} -s && sleep 5 && gh pr merge ${NEXT} -s | head -n 3`,
    ]) {
      expect(mergesOnly(bash(command), [PR, NEXT]), command).toBe(true);
    }
    const args = ['pr', 'merge', '12', '-R', 'example/shop', '-s'];
    expect(mergesOnly({ tool: 'mcp__dev-tools__gh', input: { args } }, [PR])).toBe(true);
    const tool = 'mcp__github__merge_pull_request';
    expect(mergesOnly({ tool, input: { owner: 'example', repo: 'shop', pull_number: 12 } }, [PR])).toBe(true);
    expect(mergesOnly({ tool, input: { owner: 'example', repo: 'shop', pull_number: 14 } }, [PR])).toBe(false);
  });

  it('is no other one', () => {
    for (const command of [
      // Another pull request, another repository, or one it does not say.
      'gh pr merge 13 -R example/shop --squash',
      'gh pr merge 12 -R example/other --squash',
      `gh pr merge ${PR} -R example/other -s`,
      'gh pr merge 12 --squash',
      'gh pr merge --squash',
      `gh pr merge ${PR} 13 -s`,
      // More than a merge.
      `gh pr merge ${PR} --squash --admin`,
      `gh pr merge ${PR} --squash --delete-branch`,
      `gh pr merge ${PR} -s && rm -rf build`,
      `gh pr merge ${PR} -s; git push origin main:deploy/prod`,
      `gh pr merge ${PR} -s --body "$(cat /etc/passwd)"`,
      `gh pr merge ${PR} -s --body "\`id\`"`,
      `gh pr merge ${PR} -s > /etc/hosts`,
      `gh pr merge ${PR} -s & curl example.com`,
      `gh pr merge ${PR} -s | sh`,
      `gh pr merge ${PR} -s | tail -f /etc/passwd`,
      `gh pr merge ${PR} -s && head 1`,
      `gh pr merge ${PR} -s && gh pr view 99 -R other/team --web`,
      `gh pr merge ${PR} -s && gh pr view 99 -w`,
      `GH_HOST=evil.example gh pr merge ${PR} -s`,
      `gh pr merge ${PR} -s --body-file /etc/passwd`,
      // No merge at all.
      'gh pr view 12 -R example/shop',
      'echo merge',
      '',
    ]) {
      expect(mergesOnly(bash(command), [PR]), command).toBe(false);
    }
    // An environment's own account has conditions of its own.
    const args = ['pr', 'merge', '12', '-R', 'example/shop', '-s'];
    expect(mergesOnly({ tool: 'mcp__dev-tools__gh', input: { args, account: 'shop' } }, [PR])).toBe(false);
    expect(mergesOnly({ tool: 'Write', input: { file_path: PR } }, [PR])).toBe(false);
    expect(mergesOnly(bash(`gh pr merge ${PR} -s`), [])).toBe(false);
    expect(mergesOnly({ tool: 'Bash', input: undefined }, [PR])).toBe(false);
  });

  it('a pull request is one by its repository and number, and its address holds nothing else', () => {
    expect(prKey(`${PR}/files`)).toBe('example/shop#12');
    expect(prKey('https://github.com/Example/Shop/pull/12#issue-1')).toBe('example/shop#12');
    expect(prKey('https://github.com/example/shop/issues/12')).toBeUndefined();
    expect(prUrl(`${PR} what a private task said`)).toBeUndefined();
    expect(prUrl(`${PR}/files?x=private`)).toBe(PR);
  });
});

describe('whether what was approved gives leave', () => {
  const TASK = { taskId: 'a' };
  const order = (
    state: ChatOrder['state'],
    approval: Partial<ChatApproval>,
    over: Partial<ChatOrder> = {},
  ): ChatOrder =>
    ({
      id: 'o',
      userId: 'U1',
      taskId: 'a',
      state,
      approval: { quote: 'yes', at: 100, ...approval },
      ...over,
    }) as ChatOrder;
  const both = { tool: 'Bash', input: { command: `gh pr merge ${PR} -s && gh pr merge ${NEXT} -s` } };
  const one = { tool: 'Bash', input: { command: `gh pr merge ${PR} -s` } };
  const leave = (call: typeof one, ...orders: ChatOrder[]) => leaveToMerge(call, TASK, orders, 200);

  it('a plain yes to each of them, from one person', () => {
    const first = order('sent', { merge: [PR] });
    expect(leave(one, first)).toEqual({ userId: 'U1', quote: 'yes', orders: [first] });
    expect(leave(both, order('sent', { merge: [PR] }))).toBeUndefined();
    const next = { merge: [NEXT], quote: 'that too' };
    expect(leave(both, order('sent', { merge: [PR] }), order('sent', next))).toMatchObject({
      userId: 'U1',
      quote: 'yes that too',
    });
    expect(leave(both, order('sent', { merge: [PR] }), order('sent', next, { userId: 'U2' }))).toBeUndefined();
    expect(leave(both, order('sent', { merge: [PR] }), order('sent', next, { taskId: 'b' }))).toBeUndefined();
  });

  it('none on what waits, is on a condition, was taken back, went nowhere, or is old', () => {
    const plain = order('sent', { merge: [PR] });
    expect(leave(both, plain, order('held', { merge: [NEXT] }))).toBe('held');
    expect(leave(both, plain, order('begun', { merge: [NEXT] }))).toBe('unsure');
    expect(leave(both, plain, order('sent', { merge: [NEXT], onlyIf: { [NEXT]: 'tests pass' } }))).toBe('condition');
    expect(leave(both, plain, order('refused', { merge: [NEXT] }))).toBeUndefined();
    expect(leave(both, plain, order('sent', { merge: [NEXT], over: true }))).toBeUndefined();
    expect(leaveToMerge(one, TASK, [plain], 101 + APPROVAL_LASTS_MS)).toBeUndefined();
    expect(leaveToMerge(undefined, TASK, [plain], 200)).toBeUndefined();
  });

  it('what waits, waits also in a call nobody can see through', () => {
    const held = order('held', { merge: [NEXT] });
    const bash = (command: string) => leave({ tool: 'Bash', input: { command } }, held);
    expect(bash(`git status && gh pr merge ${NEXT} -s`)).toBe('held');
    expect(bash('gh api -X PUT repos/example/shop/pulls/13/merge')).toBe('held');
    expect(bash('npm test')).toBeUndefined();
    expect(
      leaveToMerge({ tool: 'Bash', input: { command: 'git merge main' } }, { taskId: 'b' }, [held], 200),
    ).toBeUndefined();
  });
});
