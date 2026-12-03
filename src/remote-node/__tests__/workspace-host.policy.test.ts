/**
 * #1534 review round 1 of #1564 — `evaluateToolPolicy` on a node card, judged on the node's facts (the remote
 * WorkspaceHost, `workspace-host.ts`), for what the node keeps for itself and for paths relative to the card's folder:
 *
 * - P1 (grok · astra): the node agent's own home — its key (`credentials.json`), its settings — is read by no node turn:
 *   not by the native tools (Read · Grep · Glob · Write · Edit), not by a shell command that names it (`cat`,
 *   `python3 -c open(…)`, `~` / `$HOME` spellings, a link in the card's folder, the folder's own name after a `cd`) —
 *   admins included (step 1b), whatever the node's sandbox. What a turn must reach there stays readable: the plugin
 *   copies its skills point into, the CLI's own folder, the turn proxy's git helper.
 * - P1 (astra): a path relative to the card's folder is judged where it lands on the node (`ctx.pathCwd`): a link in
 *   the folder to a protected place is refused when named relatively too.
 *
 * The node is an in-memory file system (`memoryNode`): none of its paths exist on this host.
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkDevopsSecretCommand, checkDevopsSecretPath } from '../../agent-runtime/policy/devops-secret-guard';
import { createNativeWriteCheck } from '../../agent-runtime/policy/native-write-boundary';
import { localPathFacts } from '../../agent-runtime/policy/path-facts';
import {
  evaluateToolPolicy,
  NODE_AGENT_HOME_DENY_MESSAGE,
  type ToolPolicyContext,
} from '../../agent-runtime/policy/tool-policy';
import { SECRETS_DIR } from '../../env-paths';
import { memoryNode } from '../__fixtures__/memory-node';
import { createNodeWorkspace } from '../workspace-host';

const HOME = '/node/home';
const AGENT = `${HOME}/.soma-agent`;
const CARD = `${HOME}/soma-work/card`;

const node = () =>
  memoryNode({
    '/node': { kind: 'directory' },
    [HOME]: { kind: 'directory' },
    [`${HOME}/soma-work`]: { kind: 'directory' },
    [CARD]: { kind: 'directory' },
    [`${CARD}/notes.txt`]: { kind: 'file' },
    [`${CARD}/home-link`]: { kind: 'symlink', target: AGENT },
    // A folder named like a URL's scheme, with a link in it (bot review at 75e2a7b9): `https://x/…` is a relative path
    // to the shell.
    [`${CARD}/https:`]: { kind: 'directory' },
    [`${CARD}/https:/x`]: { kind: 'symlink', target: AGENT },
    [`${HOME}/elsewhere`]: { kind: 'directory' },
    [`${HOME}/elsewhere/https:`]: { kind: 'directory' },
    [`${HOME}/elsewhere/https:/y`]: { kind: 'symlink', target: AGENT },
    [`${CARD}/store-link`]: { kind: 'symlink', target: SECRETS_DIR },
    [AGENT]: { kind: 'directory' },
    [`${AGENT}/credentials.json`]: { kind: 'file' },
    [`${AGENT}/config.json`]: { kind: 'file' },
    [`${AGENT}/plugins`]: { kind: 'directory' },
    [`${AGENT}/plugins/h1`]: { kind: 'directory' },
    [`${AGENT}/plugins/h1/SKILL.md`]: { kind: 'file' },
    [`${AGENT}/cli`]: { kind: 'directory' },
    [`${AGENT}/run`]: { kind: 'directory' },
    [`${AGENT}/run/proxy-bin`]: { kind: 'directory' },
    [`${AGENT}/run/proxy-bin/git-credential-soma`]: { kind: 'file' },
    [`${AGENT}/run/turn-1.json`]: { kind: 'file' },
  });

function ctx(over: Partial<ToolPolicyContext> = {}): ToolPolicyContext {
  return {
    user: 'U0NODEOWNER',
    isAdmin: false,
    mode: 'bypass',
    aborted: false,
    isDangerousRuleDisabled: () => false,
    checkMcpToolPermission: () => null,
    checkEnvSkillPermission: () => null,
    checkEnvPluginMcpPermission: () => null,
    ...over,
  };
}

/** One call of a node card, judged as the hook judges it: on the node's facts, from the card's folder. */
function judgeOnNode(toolName: string, input: Record<string, unknown>, over: Partial<ToolPolicyContext> = {}) {
  return createNodeWorkspace(node().answer).judge((facts) =>
    evaluateToolPolicy(
      toolName,
      input,
      ctx({
        pathFacts: facts,
        pathCwd: CARD,
        checkNativeWrite: createNativeWriteCheck([CARD], CARD, facts),
        nodeTurn: { nodeId: 'node_a', stage: { at: 'hook', ownerTurn: true } },
        ...over,
      }),
    ),
  );
}

describe('the node agent’s own home is closed to every node turn, admins included (P1 · grok · astra)', () => {
  const READS: Array<[string, string, Record<string, unknown>]> = [
    ['native Read of the key', 'Read', { file_path: `${AGENT}/credentials.json` }],
    ['native Read through ~', 'Read', { file_path: '~/.soma-agent/credentials.json' }],
    ['native Read through a link in the card’s folder', 'Read', { file_path: `${CARD}/home-link/credentials.json` }],
    ['native Read of the agent’s settings', 'Read', { file_path: `${AGENT}/config.json` }],
    ['a turn record', 'Read', { file_path: `${AGENT}/run/turn-1.json` }],
    ['Grep in the home', 'Grep', { pattern: 'privateKey', path: AGENT }],
    ['Grep over the folder above it', 'Grep', { pattern: 'privateKey', path: HOME }],
    ['Glob of the home', 'Glob', { pattern: `${AGENT}/*.json` }],
    ['Glob with the home as its path', 'Glob', { pattern: '**/*', path: AGENT }],
    ['Write into the home', 'Write', { file_path: `${AGENT}/config.json`, content: '{}' }],
    ['Edit of the key', 'Edit', { file_path: `${AGENT}/credentials.json`, old_string: 'a', new_string: 'b' }],
    ['cat of the key', 'Bash', { command: `cat ${AGENT}/credentials.json` }],
    ['python3 -c open(…)', 'Bash', { command: `python3 -c 'print(open("${AGENT}/credentials.json").read())'` }],
    ['cat through ~', 'Bash', { command: 'cat ~/.soma-agent/credentials.json' }],
    ['cat through $HOME', 'Bash', { command: 'cat "$HOME/.soma-agent/credentials.json"' }],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's own spelling of the home, as a model writes it
    ['cat through ${HOME}', 'Bash', { command: 'cat "${HOME}"/.soma-agent/credentials.json' }],
    [
      'cat through a link in the card’s folder, named relatively',
      'Bash',
      { command: 'cat home-link/credentials.json' },
    ],
    ['the folder’s own name after a cd', 'Bash', { command: 'cd ~ && cat .soma-agent/credentials.json' }],
    ['a tar of the home', 'Bash', { command: `tar czf /tmp/x.tgz ${AGENT}` }],
    // Bot review of #1564 at 282f2e99 (P1): a URL ends where the shell's word does — an operator or a redirection
    // right after it starts another word, and a URL that climbs (`/..`) is a relative path to the shell.
    [
      'a path after a URL and `;` with no space',
      'Bash',
      { command: 'curl https://example.com/a;cat<home-link/credentials.json' },
    ],
    [
      'a path after a URL and `&&`',
      'Bash',
      { command: 'curl -s https://example.com/a&&cat<home-link/credentials.json' },
    ],
    ['a path after a URL and a pipe', 'Bash', { command: 'echo https://example.com/a|cat - home-link/config.json' }],
    ['a redirection right after a URL', 'Bash', { command: 'echo https://example.com/a>/tmp/x<home-link/config.json' }],
    ['a “URL” that climbs back into the folder', 'Bash', { command: 'cat https://x/../../home-link/credentials.json' }],
    // Bot review of #1564 at 75e2a7b9 (P1): a URL-shaped word is the relative path the shell opens from the card's folder
    // (a planted `https:` folder), and a URL-shaped piece inside a path is part of that path.
    ['a URL-shaped word that is a relative path', 'Bash', { command: 'cat https://x/credentials.json' }],
    ['a URL-shaped piece inside a path', 'Bash', { command: `cat ${CARD}/https://x/credentials.json` }],
    [
      'a URL-shaped piece inside a path outside the card',
      'Bash',
      { command: `cat ${HOME}/elsewhere/https://y/config.json` },
    ],
  ];

  it.each(READS)('%s — refused, for the owner and for an admin', async (_label, tool, input) => {
    for (const isAdmin of [false, true]) {
      const r = await judgeOnNode(tool, input, { isAdmin });
      expect(r.decision, `${tool} admin=${isAdmin}`).toBe('deny');
      expect(r.reason, `${tool} admin=${isAdmin}`).toBe('devops-secret: node agent home');
      expect(r.denyMessage).toBe(NODE_AGENT_HOME_DENY_MESSAGE);
    }
  });

  it('what a turn must reach in it stays readable: the plugin copies, the git helper; the card’s folder as before', async () => {
    for (const [tool, input] of [
      ['Read', { file_path: `${AGENT}/plugins/h1/SKILL.md` }],
      ['Glob', { pattern: '**/*.md', path: `${AGENT}/plugins/h1` }],
      ['Bash', { command: `cat ${AGENT}/plugins/h1/SKILL.md` }],
      ['Bash', { command: `${AGENT}/run/proxy-bin/git-credential-soma get` }],
      ['Read', { file_path: `${CARD}/notes.txt` }],
      ['Bash', { command: `cat ${CARD}/notes.txt notes.txt` }],
    ] as const) {
      const r = await judgeOnNode(tool, input as Record<string, unknown>);
      expect(r.decision, `${tool} ${JSON.stringify(input)}`).toBe('allow');
    }
    // A write there is refused as the agent's home (step 1b, before the write boundary): what a turn reaches it reads.
    const write = await judgeOnNode('Write', { file_path: `${AGENT}/plugins/h1/SKILL.md`, content: 'x' });
    expect(write).toMatchObject({ decision: 'deny', reason: 'devops-secret: node agent home' });
    expect(
      await createNodeWorkspace(node().answer).judge((facts) =>
        checkDevopsSecretPath(`${AGENT}/plugins/h1/SKILL.md`, facts, { write: true }),
      ),
    ).toBe('node agent home');
  });

  // Bot review of #1564 at 75e2a7b9 (P2): naming the home is read with a bound — past it, refused.
  it('a command naming the agent home more often than the bound is refused; a few reachable names are not', async () => {
    const reachable = `${AGENT}/plugins/h1/SKILL.md`;
    expect((await judgeOnNode('Bash', { command: `cat ${Array(3).fill(reachable).join(' ')}` })).decision).toBe(
      'allow',
    );
    const many = await judgeOnNode('Bash', { command: `cat ${Array(65).fill(reachable).join(' ')}` });
    expect(many).toMatchObject({ decision: 'deny', reason: 'devops-secret: node agent home' });
  });

  // On the main host (no card folder to judge from) a URL that climbs stays a word, read as before review round 1.
  it('on the main host a URL that climbs back is still read as a path', () => {
    const parent = path.posix.dirname(SECRETS_DIR);
    const name = path.posix.basename(SECRETS_DIR);
    expect(checkDevopsSecretCommand(`cat https://x/../..${parent}/zz/../${name}/token`, localPathFacts)).toBe(
      'secret store path',
    );
  });

  it('a card on the main host has no node agent: the same spelling is an ordinary path there (nothing changes)', () => {
    expect(checkDevopsSecretPath(`${AGENT}/credentials.json`, localPathFacts)).toBeNull();
    expect(localPathFacts.agentHome()).toEqual({ home: [], reachable: [] });
  });
});

describe('a path relative to the card’s folder is judged where it lands on the node (P1 · astra)', () => {
  it.each([
    [
      'Read through a relative link to the secret store',
      'Read',
      { file_path: 'store-link/token' },
      'secret store path',
    ],
    ['Grep of a relative link to the secret store', 'Grep', { pattern: 'x', path: 'store-link' }, 'secret store path'],
    ['Read climbing to the agent home', 'Read', { file_path: '../../.soma-agent/credentials.json' }, 'node agent home'],
    [
      'Read through a relative link to the agent home',
      'Read',
      { file_path: 'home-link/config.json' },
      'node agent home',
    ],
    ['Glob with a relative link as its path', 'Glob', { pattern: '*', path: 'home-link' }, 'node agent home'],
    ['Glob of a relative pattern into the link', 'Glob', { pattern: 'home-link/*.json' }, 'node agent home'],
  ])('%s — refused', async (_label, tool, input, reason) => {
    const r = await judgeOnNode(tool, input);
    expect(r.decision).toBe('deny');
    expect(r.reason).toBe(`devops-secret: ${reason}`);
  });

  it('without the node’s folder (a card on the main host) a relative spelling is left to the CLI’s rules, as before', () => {
    expect(checkDevopsSecretPath('store-link/token', localPathFacts)).toBeNull();
  });
});
