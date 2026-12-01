/**
 * #1534 review round 1 of #1564 (fable P1, reproduced) — a node card's call that names many paths is judged with the
 * node's facts asked **together**: one round of `path-facts` for every path the judgment needs (within the round's
 * bound), not one round per path the facts did not have yet. Before, each unknown path cost a round and the rounds ran
 * out at six: five files of one folder in one `cat`, `ls` of a few folders, an HTML heredoc (`</div>` read as `/div`),
 * a `gh pr create` body with links — all refused as `node path facts unavailable`. A URL is not a path. A call that
 * names more paths than one round carries is refused with words that say so.
 */
import { describe, expect, it } from 'vitest';
import { checkDevopsSecretPath } from '../../agent-runtime/policy/devops-secret-guard';
import { createNativeWriteCheck } from '../../agent-runtime/policy/native-write-boundary';
import {
  evaluateToolPolicy,
  NODE_PATH_FACTS_LIMIT_DENY_MESSAGE,
  type ToolPolicyContext,
} from '../../agent-runtime/policy/tool-policy';
import { memoryNode } from '../__fixtures__/memory-node';
import { createNodeWorkspace, MAX_PATH_FACTS_PER_ROUND } from '../workspace-host';

const HOME = '/node/home';
const CARD = `${HOME}/soma-work/card`;

const entries = () => ({
  '/node': { kind: 'directory' as const },
  [HOME]: { kind: 'directory' as const },
  [`${HOME}/soma-work`]: { kind: 'directory' as const },
  [CARD]: { kind: 'directory' as const },
  ...Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`${CARD}/a${i}.txt`, { kind: 'file' as const }])),
});

function judge(command: string, over: Partial<ToolPolicyContext> = {}) {
  const node = memoryNode(entries());
  const verdict = createNodeWorkspace(node.answer).judge((facts) =>
    evaluateToolPolicy(
      'Bash',
      { command },
      {
        user: 'U0NODEOWNER',
        isAdmin: false,
        mode: 'bypass',
        aborted: false,
        isDangerousRuleDisabled: () => false,
        checkMcpToolPermission: () => null,
        checkEnvSkillPermission: () => null,
        checkEnvPluginMcpPermission: () => null,
        pathFacts: facts,
        pathCwd: CARD,
        checkNativeWrite: createNativeWriteCheck([CARD], CARD, facts),
        nodeTurn: { nodeId: 'node_a', stage: { at: 'hook', ownerTurn: true } },
        ...over,
      },
    ),
  );
  return { verdict, node };
}

describe('a call that names many paths asks the node once (fable P1)', () => {
  it.each([
    ['five files of one folder', `cat ${[1, 2, 3, 4, 5].map((i) => `${CARD}/a${i}.txt`).join(' ')}`, false],
    ['ls of a few folders', 'ls /usr/bin /etc/hosts /var/log /opt/homebrew/bin', true],
    [
      'an HTML heredoc',
      `cat > ${CARD}/page.html <<'EOF'\n<div class="a"><span>x</span></div>\n<ul><li>1</li><li>2</li></ul>\n<p>y</p><a href="/docs/x">d</a>\nEOF`,
      false,
    ],
    [
      'a gh pr create body with links and paths',
      "gh pr create --title 'fix: one round' --body 'See https://github.com/2lab-ai/soma-work/pull/1564 and https://example.com/a/b/c?x=1 — changed src/remote-node/workspace-host.ts and packages/remote-node/src/path-facts.ts'",
      false,
    ],
    [
      'a commit and a push',
      'git add -A && git commit -m "fix(remote-node): one round of path facts per call (#1534)" && git push origin HEAD',
      false,
    ],
  ])('%s — allowed, in one round', async (_label, command, isAdmin) => {
    const { verdict, node } = judge(command, { isAdmin });
    const r = await verdict;
    expect(r.decision, r.reason).toBe('allow');
    expect(node.rounds()).toBe(1);
  });

  it('the home is the turn’s setting: a `~` path asks for it once a turn — later calls take one round', async () => {
    const node = memoryNode(entries());
    const workspace = createNodeWorkspace(node.answer);
    const read = () => workspace.judge((facts) => checkDevopsSecretPath('~/soma-work/card/a1.txt', facts));
    expect(await read()).toBeNull();
    // The home first (with everything else the call names), then the paths under it.
    expect(node.rounds()).toBe(2);
    expect(await read()).toBeNull();
    expect(node.rounds()).toBe(3);
  });

  it('a URL is not an absolute path: nothing at `/github.com/…` is asked — only what the shell would open, from the card', async () => {
    const { verdict, node } = judge(
      "gh pr comment 1 --body 'https://github.com/2lab-ai/soma-work/pull/1564/files https://x.example/very/deep/path/a/b'",
    );
    expect((await verdict).decision).toBe('allow');
    expect(node.rounds()).toBe(1);
    for (const asked of node.asked()) {
      expect(asked).not.toMatch(/^\/(github\.com|x\.example|2lab-ai)/);
      if (/very\/deep|github\.com/.test(asked)) expect(asked.startsWith(`${CARD}/`), asked).toBe(true);
    }
  });

  it('a call that names more paths than one round carries is refused, saying so (nothing asked)', async () => {
    const many = Array.from({ length: 64 }, (_, i) => `/d${i}/a/b/c/d/x${i}`).join(' ');
    const { verdict, node } = judge(`cat ${many}`);
    const r = await verdict;
    expect(r.decision).toBe('deny');
    expect(r.reason).toBe('devops-secret: node path facts over the limit');
    expect(r.denyMessage).toBe(NODE_PATH_FACTS_LIMIT_DENY_MESSAGE);
    expect(r.denyMessage).toContain(String(MAX_PATH_FACTS_PER_ROUND));
    expect(node.calls).toHaveLength(0);
  });
});
