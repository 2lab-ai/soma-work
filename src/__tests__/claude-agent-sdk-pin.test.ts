/**
 * SDK 0.3.354 bundles the CLI 2.1.354. claude-opus-5-6 and claude-sonnet-5-6
 * (released 2026-12-21) need it: Anthropic's model pages say "Use Claude Code
 * v2.1.354 or later with Opus 5.6 and Sonnet 5.6", 2.1.354 is the first CLI
 * whose known-model list holds both ids and resolves `opus` / `sonnet` to them,
 * and before 2.1.323 the CLI sized an unknown id at 200K. 0.3.354 is the lowest
 * SDK that meets the floor (npm `latest`, 2026-12-21).
 * Earlier floors: claude-fable-5-2 needs CLI >= 2.1.290 (the subscription
 * endpoint answered 2.1.284 with `400 ... version 2.1.290 or newer is required`,
 * error_code `claude_code_version_too_old`, live probe through llmux
 * 2026-11-10; Anthropic's Fable 5.2 page asks for 2.1.321); claude-opus-5-5
 * needs >= 2.1.280 (2.1.251 rejected it with `unrecognized_model`); Fable 5.1
 * needs >= 2.1.251.
 * 0.3.321 -> 0.3.354 changes soma-work must keep answering (research audit
 * 2026-12-22): 0.3.333 moved `mcpServersDelivery` to `'initialize'` and 0.3.345
 * deprecated an unset `settingsDelivery` — every query pins both
 * (`agent-runtime/claude-code/cli-delivery.ts`), a node turn to `'argv'` so the
 * remote-node wire guard still reads its `--mcp-config` and `--settings`. Probes re-run on
 * 2.1.354 (2026-12-22, from a sandboxed session): MCP launch dir and deny-before-
 * hooks hold; the project-config root holds, but what the CLI leaves in it was
 * not re-measured (its sandbox could not start there) — see the probes' headers.
 * Behavioural validation for 0.3.284 -> 0.3.321 (2026-11-10, through llmux):
 * a two-turn Bash tool round trip succeeded on claude-fable-5-2[1m],
 * claude-opus-5-5[1m], gpt-6.1-terra[1m] and grok-4.6. The 0.3.354 bump has no
 * model round trip through llmux yet — run one before deploying.
 * Use an exact version: a previous 0.2.140 upgrade was rolled back after
 * mid-turn halts. Further upgrades require behavioral validation, not just tsc.
 * build-stream-options preserves TodoWrite, and the first turn's wait for the bot's own MCP servers.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.join(__dirname, '..', '..');
const SDK = '@anthropic-ai/claude-agent-sdk';
const EXPECTED = '0.3.354';
const EXPECTED_CLI = '2.1.354';

describe('@anthropic-ai/claude-agent-sdk version pin', () => {
  it('pins the Opus 5.6 / Sonnet 5.6 compatible SDK exactly', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(pkg.dependencies[SDK]).toBe(EXPECTED);
  });

  it('locks and installs the same reviewed SDK', () => {
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
    const installed = JSON.parse(fs.readFileSync(path.join(root, 'node_modules', SDK, 'package.json'), 'utf8'));
    expect(lock.packages[`node_modules/${SDK}`].version).toBe(EXPECTED);
    expect(installed.version).toBe(EXPECTED);
    expect(installed.optionalDependencies[`${SDK}-darwin-arm64`]).toBe(EXPECTED);
    expect(installed.claudeCodeVersion).toBe(EXPECTED_CLI);
  });
});
