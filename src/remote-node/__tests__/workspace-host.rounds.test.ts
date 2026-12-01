/**
 * #1534 review round 1 of #1564 (fable P1, reproduced) — a node card's call that names many paths is judged with the
 * node's facts asked **together**: one round of `path-facts` for every path the judgment needs (within the round's
 * bound), not one round per path the facts did not have yet. Before, each unknown path cost a round and the rounds ran
 * out at six: five files of one folder in one `cat`, `ls` of a few folders, an HTML heredoc (`</div>` read as `/div`),
 * a `gh pr create` body with links — all refused as `node path facts unavailable`. A URL is not a path. A call that
 * names more paths than one round carries is refused with words that say so.
 */
import { describe, expect, it } from 'vitest';
import { checkDevopsSecretCommand, checkDevopsSecretPath } from '../../agent-runtime/policy/devops-secret-guard';
import { createNativeWriteCheck } from '../../agent-runtime/policy/native-write-boundary';
import { localPathFacts, type PathFactsHost } from '../../agent-runtime/policy/path-facts';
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

/**
 * Review round 2 of #1564 (astra P1) — past 64 path words (`MAX_LINK_RESOLVED_WORDS`) a shell string's words were read
 * lexically only: on a node card where such a word really lands was never asked, so a link to the agent home named
 * after 64 other paths was allowed. On a node card every word's facts are asked (one round's bound holds: past it the
 * call is refused as a whole), and a brace pattern too large to enumerate is refused; nothing is allowed unchecked.
 * The main host (no node) keeps its bound.
 */
describe('a node card’s call is never judged on part of its paths (review round 2 of #1564, astra P1)', () => {
  const AGENT = `${HOME}/.soma-agent`;
  const many = (n: number) => Array.from({ length: n }, (_, i) => `${CARD}/f${i}.txt`);
  const nodeEntries = (n: number) => ({
    ...entries(),
    ...Object.fromEntries(many(n).map((p) => [p, { kind: 'file' as const }])),
    [AGENT]: { kind: 'directory' as const },
    [`${AGENT}/config.json`]: { kind: 'file' as const },
    // A link in the card's folder to the agent home: only where it lands says so.
    [`${CARD}/lnk`]: { kind: 'symlink' as const, target: AGENT },
  });
  const judgeOn = (n: number, command: string) => {
    const node = memoryNode(nodeEntries(n));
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
        },
      ),
    );
    return { verdict, node };
  };

  it.each([
    63, 64, 65, 100,
  ])('%i files of the folder, then a link to the agent home — refused: every path asked, in one round', async (n) => {
    const { verdict, node } = judgeOn(n, `cat ${many(n).join(' ')} ${CARD}/lnk/config.json`);
    const r = await verdict;
    expect(r.decision).toBe('deny');
    expect(r.reason).toBe('devops-secret: node agent home');
    expect(node.asked()).toContain(`${CARD}/lnk/config.json`);
    expect(node.rounds()).toBe(1);
  });

  it.each([64, 100])('%i files of the folder and nothing else — allowed, every one asked, in one round', async (n) => {
    const { verdict, node } = judgeOn(n, `cat ${many(n).join(' ')}`);
    const r = await verdict;
    expect(r.decision, r.reason).toBe('allow');
    for (const p of many(n)) expect(node.asked()).toContain(p);
    expect(node.rounds()).toBe(1);
  });

  it('a brace pattern too large to enumerate is refused on a node card, saying so', async () => {
    const pattern = `${CARD}/${'{a,b}'.repeat(9)}`;
    const { verdict } = judgeOn(0, `cat ${pattern}`);
    const r = await verdict;
    expect(r.decision).toBe('deny');
    expect(r.reason).toBe('devops-secret: node path facts over the limit');
    expect(r.denyMessage).toBe(NODE_PATH_FACTS_LIMIT_DENY_MESSAGE);
  });

  it('the main host keeps its bound (golden): past 64 path words no link is resolved, and nothing is refused for it', () => {
    const resolved: string[] = [];
    const counting: PathFactsHost = {
      ...localPathFacts,
      realpathLoose: (p) => {
        resolved.push(p);
        return localPathFacts.realpathLoose(p);
      },
    };
    const words = Array.from({ length: 70 }, (_, i) => `/nonexistent-1564-r2/w${i}`);
    expect(checkDevopsSecretCommand(`cat ${words.join(' ')}`, counting)).toBeNull();
    for (const word of words.slice(0, 64)) expect(resolved).toContain(word);
    for (const word of words.slice(64)) expect(resolved).not.toContain(word);
    expect(checkDevopsSecretCommand(`cat /tmp/${'{a,b}'.repeat(9)}`, counting)).toBeNull();
  });
});

/**
 * Review round 3 of #1564 (astra P1, D7): a word with no `/` is a file in the card's folder to the shell — a single name
 * there that is a link to a protected file was never asked about. On a node card every argument that can name a file
 * is asked (in the one round); a heredoc's body and a quoted argument with white space or longer than a file name are
 * text, not names. The main host is unchanged.
 */
describe('a node card’s single-name words are asked about (review round 3 of #1564, astra P1)', () => {
  const AGENT = `${HOME}/.soma-agent`;
  const singleEntries = () => ({
    ...entries(),
    [AGENT]: { kind: 'directory' as const },
    [`${AGENT}/config.json`]: { kind: 'file' as const },
    [`${CARD}/notes.txt`]: { kind: 'file' as const },
    // Single names in the card's folder that are links out to the agent's settings.
    [`${CARD}/lnk`]: { kind: 'symlink' as const, target: `${AGENT}/config.json` },
    [`${CARD}/my lnk`]: { kind: 'symlink' as const, target: `${AGENT}/config.json` },
  });
  const judgeSingle = (command: string) => {
    const node = memoryNode(singleEntries());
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
        },
      ),
    );
    return { verdict, node };
  };

  it.each([
    ['cat lnk'],
    ['cat "lnk"'],
    ["cp 'lnk' out.txt"],
    ['cat < lnk'],
    ['cat "my lnk"'],
  ])('%s — refused: the single name is asked, in one round', async (command) => {
    const { verdict, node } = judgeSingle(command);
    const r = await verdict;
    expect(r.decision).toBe('deny');
    expect(r.reason).toBe('devops-secret: node agent home');
    expect(node.rounds()).toBe(1);
  });

  it.each([['cat notes.txt'], ['wc -l notes.txt && echo done']])('%s — allowed, in one round', async (command) => {
    const { verdict, node } = judgeSingle(command);
    const r = await verdict;
    expect(r.decision, r.reason).toBe('allow');
    expect(node.asked()).toContain(`${CARD}/notes.txt`);
    // An option is no name.
    expect(node.asked()).not.toContain(`${CARD}/-l`);
    expect(node.rounds()).toBe(1);
  });

  it('a long commit message and a heredoc body are text, not names: one round, nothing of them asked', async () => {
    const words = Array.from({ length: 400 }, (_, i) => `word${i}`).join(' ');
    const body = Array.from({ length: 400 }, (_, i) => `line${i} text${i}`).join('\n');
    const { verdict, node } = judgeSingle(`git commit -m "${words}" && cat > notes.txt <<'EOF'\n${body}\nEOF`);
    const r = await verdict;
    expect(r.decision, r.reason).toBe('allow');
    expect(node.rounds()).toBe(1);
    expect(node.asked().some((p) => /word1|line1|text1/.test(p))).toBe(false);
  });

  it('the main host is unchanged (golden): a single name is not judged there', () => {
    expect(checkDevopsSecretCommand('cat lnk', localPathFacts)).toBeNull();
  });

  // Review round 5 of #1564 (astra P1): `<<NAME` was looked for on each line before the shell's quoting — a first line
  // that only prints it (`echo "<<EOF"`) dropped every line up to `EOF`, though the shell runs them. Only a real
  // operator (unquoted, not a comment, not `((…))` arithmetic, a delimiter, a line that ends the body) leaves a body out.
  it.each([
    ['echo "<<EOF"\ncat lnk\nEOF'],
    ["printf '%s\\n' 'x <<EOF'\ncat lnk\nEOF"],
    ['echo \\<<EOF\ncat lnk\nEOF'],
    ['# <<EOF\ncat lnk\nEOF'],
    ['echo $((x<<y))\ncat lnk\ny'],
  ])('%j — a printed `<<`: the lines after it are commands, asked and refused in one round', async (command) => {
    const { verdict, node } = judgeSingle(command);
    const r = await verdict;
    expect(r.decision).toBe('deny');
    expect(r.reason).toBe('devops-secret: node agent home');
    expect(node.asked()).toContain(`${CARD}/lnk`);
    expect(node.rounds()).toBe(1);
  });

  it('a heredoc whose body never ends cannot be told from commands: its lines are asked about (refused here)', async () => {
    const { verdict, node } = judgeSingle('cat <<EOF\ncat lnk\n');
    const r = await verdict;
    expect(r.decision).toBe('deny');
    expect(node.asked()).toContain(`${CARD}/lnk`);
  });

  it('a printed `<<` before a plain file: asked and allowed, in one round', async () => {
    const { verdict, node } = judgeSingle('echo "<<EOF"\ncat notes.txt\nEOF');
    const r = await verdict;
    expect(r.decision, r.reason).toBe('allow');
    expect(node.asked()).toContain(`${CARD}/notes.txt`);
    expect(node.rounds()).toBe(1);
  });

  it.each([
    ["cat > notes.txt <<'EOF'\ncat lnk\nEOF"],
    ['cat > notes.txt <<-EOF\n\tcat lnk\n\tEOF'],
    ['cat > notes.txt <<"EOF"\ncat lnk\nEOF'],
    ['cat > notes.txt << EOF\ncat lnk\nEOF\necho done'],
    ['cat > notes.txt <<- EOF\n\tcat lnk\n\tEOF'],
  ])('%j — a real heredoc’s body is still text: not asked, allowed', async (command) => {
    const { verdict, node } = judgeSingle(command);
    const r = await verdict;
    expect(r.decision, r.reason).toBe('allow');
    expect(node.asked()).not.toContain(`${CARD}/lnk`);
    expect(node.rounds()).toBe(1);
  });

  it('the main host is unchanged (golden): a printed `<<` changes nothing there', () => {
    expect(checkDevopsSecretCommand('echo "<<EOF"\ncat lnk\nEOF', localPathFacts)).toBeNull();
  });
});

/**
 * Review round 4 of #1564 (astra P1, D7): a single name that starts with `-` was dropped as an option wherever it stood —
 * yet a redirection's target and an argument after `--` are file names to the shell and the command, whatever their
 * first letter, and after an operand or another option it may be one (BSD tools stop at the first operand; an option
 * may take a file). So on a node card such a name is asked about too; only a `-` word right after the command's name is
 * an option. In one round; the main host is unchanged.
 */
describe('a node card’s `-` names in a file position are asked about (review round 4 of #1564, astra P1)', () => {
  const AGENT = `${HOME}/.soma-agent`;
  const dashEntries = () => ({
    ...entries(),
    [AGENT]: { kind: 'directory' as const },
    [`${AGENT}/config.json`]: { kind: 'file' as const },
    [`${CARD}/notes.txt`]: { kind: 'file' as const },
    // A name in the card's folder that starts with `-`, a link out to the agent's settings.
    [`${CARD}/-link`]: { kind: 'symlink' as const, target: `${AGENT}/config.json` },
  });
  const judgeDash = (command: string) => {
    const node = memoryNode(dashEntries());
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
        },
      ),
    );
    return { verdict, node };
  };

  it.each([
    ['cat < -link'],
    ['echo x > -link'],
    ['echo x 2> -link'],
    ['cat <-link'],
    ['cat -- -link'],
    ["cat < '-link'"],
    ['cat < -"link"'],
    ['cat < \\-link'],
    ["cat < $'-link'"],
    ['cat notes.txt -link'],
    ['sort -o -link notes.txt'],
    ['sort --output=-link notes.txt'],
    ['true && cat -- -link'],
  ])('%s — refused: the `-` name in a file position is asked, in one round', async (command) => {
    const { verdict, node } = judgeDash(command);
    const r = await verdict;
    expect(r.decision).toBe('deny');
    expect(r.reason).toBe('devops-secret: node agent home');
    expect(node.asked()).toContain(`${CARD}/-link`);
    expect(node.rounds()).toBe(1);
  });

  it.each([
    ['ls -l'],
    ['ls -l notes.txt'],
    ['cat notes.txt; ls -l'],
    // A redirection's target is no argument: the option after it is still the command's first.
    ['wc < notes.txt -l'],
  ])('%s — a real option is not asked about: allowed, in one round', async (command) => {
    const { verdict, node } = judgeDash(command);
    const r = await verdict;
    expect(r.decision, r.reason).toBe('allow');
    expect(node.asked()).not.toContain(`${CARD}/-l`);
    expect(node.rounds()).toBe(1);
  });

  it('the main host is unchanged (golden): a `-` name is not judged there', () => {
    expect(checkDevopsSecretCommand('cat < -link', localPathFacts)).toBeNull();
    expect(checkDevopsSecretCommand('cat -- -link', localPathFacts)).toBeNull();
  });
});
