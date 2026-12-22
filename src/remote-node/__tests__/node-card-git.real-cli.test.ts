/**
 * #1647 (epic #1524, M1 A42, real CLI): a node card clones, commits and pushes in its own folder with the default
 * sandbox. The pinned Claude Code CLI runs one sandboxed Bash in a card folder with the node turn's sandbox profile
 * (production {@link nodeSandboxProfile}) and what a node turn's env gives git (`packages/soma-agent/src/turn-proxy.ts`:
 * its `git` wrapper first on the PATH, `init.templateDir` empty — the credential helper needs the node's proxy and is
 * left out): a bare remote, a clone of it, a commit and a push, and a clone into `.`, all inside the card's folder.
 *
 * Why it failed (2026-12-08, the owner's Mac): the CLI's sandbox adds write denials anchored at its working folder —
 * every `.git/hooks/**` and every `.git/config` below it (the sandbox runtime's `allowGitConfig` is not a setting the
 * pinned CLI takes: it builds the runtime's filesystem config without it) — and a node card's working folder is its
 * only write root. A clone there failed at git's first template hook, then (with an empty template) at `.git/config`.
 * On macOS the rule is a path pattern (a fresh clone is covered); on Linux it covers only what exists when the sandbox
 * starts, so this test is RED on macOS only (CI runs on macOS).
 *
 * This test needs no node agent, so it also runs from a checkout under `/tmp` (the node chain's real-CLI tests refuse a
 * program folder there); `node-user-placement.real-cli.test.ts` runs the same commands through the whole chain.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { GIT_WRAPPER } from '@soma/soma-agent/turn-proxy';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nodeSandboxProfile } from '../../agent-runtime/claude-code/build-stream-options';
import { CLI_ARGV_DELIVERY } from '../../agent-runtime/claude-code/cli-delivery';
import {
  lastToolResults,
  type MockMessagesApi,
  startMockMessagesApi,
} from '../../agent-runtime/remote/__fixtures__/mock-messages-api';
import { CARD_GIT_SCRIPT, withoutXcrunCacheNoise } from '../__fixtures__/card-git-script';

const MODEL = 'claude-sonnet-4-5';

let root: string;
let mock: MockMessagesApi;

beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn1647-real-cli-')));
  fs.mkdirSync(path.join(root, 'home'), { recursive: true });
  fs.mkdirSync(path.join(root, 'claude-config'), { recursive: true });
  // The node's proxy-bin, as the turn proxy writes it: its `git` wrapper.
  fs.mkdirSync(path.join(root, 'proxy-bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'proxy-bin', 'git'), GIT_WRAPPER, { mode: 0o755 });
  mock = await startMockMessagesApi();
}, 60_000);

afterAll(async () => {
  await mock?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('#1647 — a node card’s git in its own folder, default sandbox (real CLI)', () => {
  it('clones (also into `.`), commits and pushes inside the card’s folder; the git folder is inside the clone, with no hooks', async () => {
    const card = path.join(root, 'work', 'C1647_10.0');
    fs.mkdirSync(card, { recursive: true });
    let output: string | undefined;
    mock.setScript(({ body }) => {
      const last = lastToolResults(body)[0];
      if (body.messages.length === 1) {
        return {
          blocks: [{ type: 'tool_use', id: 'toolu_git', name: 'Bash', input: { command: CARD_GIT_SCRIPT } }],
          stopReason: 'tool_use',
        };
      }
      if (last?.toolUseId === 'toolu_git') {
        output = last.text;
        return { blocks: [{ type: 'text', text: 'done' }], stopReason: 'end_turn' };
      }
      return undefined;
    });
    const stderr: string[] = [];
    const messages: SDKMessage[] = [];
    for await (const message of query({
      prompt: 'clone, commit and push',
      options: {
        // As a node turn sends them (SDK 0.3.354): the settings — this sandbox profile — on argv.
        ...CLI_ARGV_DELIVERY,
        cwd: card,
        model: MODEL,
        settingSources: [],
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        sandbox: nodeSandboxProfile({ ownerSwitchOff: false, networkOff: false }),
        env: {
          PATH: `${path.join(root, 'proxy-bin')}:/usr/bin:/bin:/usr/sbin:/sbin`,
          HOME: path.join(root, 'home'),
          CLAUDE_CONFIG_DIR: path.join(root, 'claude-config'),
          ANTHROPIC_BASE_URL: mock.url,
          ANTHROPIC_API_KEY: 'node-card-git-test-key',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_AUTOUPDATER: '1',
          DISABLE_AUTO_COMPACT: '1',
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_NOSYSTEM: '1',
          // The node turn's git config (turn-proxy.ts): no template — git copies no sample hooks.
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'init.templateDir',
          GIT_CONFIG_VALUE_0: '',
        },
        stderr: (line) => stderr.push(line),
      },
    })) {
      messages.push(message);
    }
    expect(messages.find((m) => m.type === 'result')?.subtype, stderr.join('')).toBe('success');
    expect(output, 'the Bash tool ran').toBeDefined();
    // The denial reproduced on the owner's Mac: "could not lock config file …/.git/config: Operation not permitted".
    // Read without the xcrun cache lines macOS's /usr/bin/git shim prints under CLI 2.1.354's sandbox (it may not write
    // its cache in the per-user temp folder; git still runs) — only those lines; any other denial still fails here.
    expect(withoutXcrunCacheNoise(output)).not.toMatch(/Operation not permitted|could not lock config|cannot copy/);
    expect(output).toMatch(/pushed=[0-9a-f]{40}/);
    // The clone's git folder is inside the clone (`.git-dir-<random>`), the clone's `.git` a file naming it; no hooks;
    // the clone's own status does not show it.
    const gitdir = /gitdir=(\S+)/.exec(output ?? '')?.[1] ?? '';
    expect(path.dirname(gitdir)).toBe(path.join(card, 'm1'));
    expect(path.basename(gitdir)).toMatch(/^\.git-dir-[0-9a-f]+$/);
    // Review round 3 of #1648 (Y5) — named relative to the clone: a renamed or copied clone keeps its own.
    expect(fs.readFileSync(path.join(card, 'm1', '.git'), 'utf8')).toBe(`gitdir: ${path.basename(gitdir)}\n`);
    expect(fs.existsSync(path.join(gitdir, 'config'))).toBe(true);
    expect(fs.existsSync(path.join(gitdir, 'hooks'))).toBe(false);
    expect(output).toContain('status=[]');
    // Review round 1 of #1648 (M1) — `git clone <url> .` into an empty folder.
    const pushed = /pushed=([0-9a-f]{40})/.exec(output ?? '')?.[1];
    expect(output).toContain(`dot=${pushed} dotgitdir=${path.join(card, 'dot')}/.git-dir-`);
    // Review round 2 of #1648 (X1) — `clean -fdx`, `clean -fdX` and `stash --all` left the git folder (the clone still
    // has its history), `add -f .` staged none of its files; a clone whose checkout failed is excluded and kept too.
    expect(output).toContain('kept=m1 staged=[');
    const staged =
      /staged=\[(.*)\]/
        .exec(output ?? '')?.[1]
        ?.trim()
        .split(' ') ?? [];
    expect(staged).toContain('untracked');
    expect(staged.filter((name) => /^\.git-dir-[0-9a-f]+\//.test(name))).toEqual([]);
    expect(output).toContain('fc=failed');
    expect(output).toContain('fclog=boom fcuntracked=[]');
    const fcGitdir = path.resolve(
      card,
      'fc',
      fs
        .readFileSync(path.join(card, 'fc', '.git'), 'utf8')
        .replace(/^gitdir: /, '')
        .trim(),
    );
    expect(fs.readFileSync(path.join(fcGitdir, '.git'), 'utf8')).toBe('gitdir: .\n');
    console.log(`[rn1647-receipt] card-folder git under the node sandbox: ${output?.trim().replace(/\n/g, ' | ')}`);
  }, 180_000);
});
