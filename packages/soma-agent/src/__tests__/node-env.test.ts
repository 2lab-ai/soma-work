/**
 * The base env of every CLI a node runs (#1528, .prd/42 §5): the agent's own minimal env (an allowlist — what a
 * process needs to find tools, a home and a locale), then the node's settings, then the LLM slot RN-4a fills. Nothing
 * else of the agent's env reaches the CLI. The session keys the main side sends are merged on top by the executor of
 * `@soma/remote-node`, which drops the forbidden ones again.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_ENV_ALLOWLIST, nodeCliEnv, readNodeConfig } from '../node-env';
import { agentPaths } from '../paths';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-env-'));
  dirs.push(dir);
  return dir;
}

describe('node CLI env', () => {
  const agentEnv = {
    PATH: '/opt/homebrew/bin:/usr/bin:/bin',
    HOME: '/Users/someone',
    USER: 'someone',
    LOGNAME: 'someone',
    SHELL: '/bin/zsh',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    TMPDIR: '/var/folders/x/T/',
    AWS_SECRET_ACCESS_KEY: 'agent-aws-secret',
    GITHUB_TOKEN: 'agent-github-token',
    ANTHROPIC_API_KEY: 'agent-own-anthropic-key',
    CLAUDE_CODE_OAUTH_TOKEN: 'agent-oauth',
    SOMA_AGENT_HOME: '/Users/someone/.soma-agent',
    NODE_OPTIONS: '--require /tmp/evil.js',
    RANDOM_SETTING: 'x',
  };

  it('keeps only the allowlisted keys of the agent env', () => {
    const env = nodeCliEnv(agentEnv, {});
    expect(env).toEqual({
      PATH: agentEnv.PATH,
      HOME: agentEnv.HOME,
      USER: agentEnv.USER,
      LOGNAME: agentEnv.LOGNAME,
      SHELL: agentEnv.SHELL,
      LANG: agentEnv.LANG,
      LC_ALL: agentEnv.LC_ALL,
      TMPDIR: agentEnv.TMPDIR,
    });
    for (const key of Object.keys(env)) expect(AGENT_ENV_ALLOWLIST).toContain(key);
  });

  it('adds the node settings, then the LLM slot (endpoint and key) over them', () => {
    const env = nodeCliEnv(agentEnv, {
      cliEnv: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ANTHROPIC_BASE_URL: 'http://overridden' },
      llm: { baseUrl: 'http://127.0.0.1:9999', apiKey: 'sk-node-mock' },
    });
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:9999');
    expect(env.ANTHROPIC_API_KEY).toBe('sk-node-mock');
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it('reads the node settings from config.json, and an absent file as none', () => {
    const paths = agentPaths(tmp());
    expect(readNodeConfig(paths)).toEqual({});
    fs.mkdirSync(paths.home, { recursive: true });
    fs.writeFileSync(
      paths.config,
      JSON.stringify({ cliEnv: { A: '1' }, llm: { baseUrl: 'http://127.0.0.1:1', apiKey: 'k' }, registry: 'http://r' }),
    );
    expect(readNodeConfig(paths)).toEqual({
      cliEnv: { A: '1' },
      llm: { baseUrl: 'http://127.0.0.1:1', apiKey: 'k' },
      registry: 'http://r',
    });
  });

  it('refuses a config.json it cannot read rather than running with none', () => {
    const paths = agentPaths(tmp());
    fs.mkdirSync(paths.home, { recursive: true });
    fs.writeFileSync(paths.config, '{ not json');
    expect(() => readNodeConfig(paths)).toThrow(/config/);
    fs.writeFileSync(paths.config, JSON.stringify({ cliEnv: { A: 1 } }));
    expect(() => readNodeConfig(paths)).toThrow(/cliEnv/);
  });
});
