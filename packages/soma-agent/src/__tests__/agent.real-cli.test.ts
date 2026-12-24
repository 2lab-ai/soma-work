/**
 * One turn of the real, pinned Claude Code CLI through the node agent (#1528): the agent dials the stand-in main,
 * authenticates, gets `open-channel` for the SDK version this repository pins, adopts the CLI only after its
 * `--version` is the pinned CLI version, opens the data channel and runs the RN-1 executor — and the CLI answers from a
 * local mock Messages API its env names (a real turn's env names the agent's turn proxy instead). The CLI binary is the
 * platform package from node_modules, linked into the cache in place of a download. Missing = failure, never a skip.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Frame } from '@soma/remote-node/frames';
import { fromWireData } from '@soma/remote-node/frames';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type MockMessagesApi,
  startMockMessagesApi,
} from '../../../../src/agent-runtime/remote/__fixtures__/mock-messages-api';
import { type FakeMain, startFakeMain } from '../__fixtures__/fake-main';
import { type RunningAgent, startAgent } from '../agent';
import { createCliCache, installLocalCli } from '../cli-cache';
import { nodeCliEnv } from '../node-env';
import { agentPaths } from '../paths';
import { registerNode } from '../register';

const nodeRequire = createRequire(__filename);
const SDK_DIR = path.dirname(nodeRequire.resolve('@anthropic-ai/claude-agent-sdk'));
const SDK_VERSION: string = JSON.parse(fs.readFileSync(path.join(SDK_DIR, 'package.json'), 'utf8')).version;
const PINNED_CLI_VERSION: string = JSON.parse(fs.readFileSync(path.join(SDK_DIR, 'manifest.json'), 'utf8')).version;
const PLATFORM_BINARIES: Record<string, () => string> = {
  'darwin-arm64': () => nodeRequire.resolve('@anthropic-ai/claude-agent-sdk-darwin-arm64/claude'),
  'darwin-x64': () => nodeRequire.resolve('@anthropic-ai/claude-agent-sdk-darwin-x64/claude'),
  'linux-x64': () => nodeRequire.resolve('@anthropic-ai/claude-agent-sdk-linux-x64/claude'),
  'linux-arm64': () => nodeRequire.resolve('@anthropic-ai/claude-agent-sdk-linux-arm64/claude'),
};
const MODEL = 'claude-sonnet-4-5';
const MOCK_KEY = 'sk-mock-key-1528';
const ANSWER = 'node-agent-turn-1528-ok';

let root: string;
let mock: MockMessagesApi;
let main: FakeMain;
let agent: RunningAgent;

beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-real-cli-')));
  mock = await startMockMessagesApi();
  mock.setScript(() => ({ blocks: [{ type: 'text', text: ANSWER }], stopReason: 'end_turn' }));
  main = await startFakeMain({ tokens: ['swreg_real'] });
});

afterAll(async () => {
  await agent?.stop();
  await main.close();
  await mock.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('node agent with the real Claude Code CLI', () => {
  it('runs one print-mode turn of the pinned CLI on a channel the main side opened', async () => {
    const resolveBinary = PLATFORM_BINARIES[`${process.platform}-${process.arch}`];
    expect(resolveBinary, `no pinned Claude Code binary for ${process.platform}-${process.arch}`).toBeDefined();
    const binary = resolveBinary();

    const userHome = path.join(root, 'home');
    fs.mkdirSync(userHome);
    const paths = agentPaths(path.join(userHome, '.soma-agent'));
    const credentials = await registerNode({ url: main.url, token: 'swreg_real', paths, userHome });
    // The cache entry for the pinned SDK version is the binary from node_modules (no download in this test), adopted
    // through the same manifest as a download: its digest is checked before every run, `--version` included.
    await installLocalCli({
      dir: paths.cliCache,
      sdkVersion: SDK_VERSION,
      cliVersion: PINNED_CLI_VERSION,
      source: binary,
    });
    const configDir = path.join(root, 'claude-config');
    fs.mkdirSync(configDir);

    agent = startAgent({
      paths,
      credentials,
      cliCache: createCliCache({ dir: paths.cliCache }),
      cliEnv: nodeCliEnv(
        { PATH: process.env.PATH, HOME: userHome },
        {
          cliEnv: {
            CLAUDE_CONFIG_DIR: configDir,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            DISABLE_TELEMETRY: '1',
            DISABLE_AUTOUPDATER: '1',
            DISABLE_ERROR_REPORTING: '1',
            ANTHROPIC_BASE_URL: mock.url,
            ANTHROPIC_API_KEY: MOCK_KEY,
          },
        },
      ),
      log: () => undefined,
    });
    const hello = await main.waitFor('hello', undefined, 20_000);
    expect(hello.frame.cliVersions).toEqual([PINNED_CLI_VERSION]);

    const channel = await main.openChannel(credentials.nodeId, {
      sdkVersion: SDK_VERSION,
      cliVersion: PINNED_CLI_VERSION,
      sessionKey: 'sess-real',
      turnId: 'real-1',
    });
    const frames: Frame[] = [];
    channel.onFrame((frame) => frames.push(frame));
    const cwd = path.join(credentials.workRoot, 'session-real');
    fs.mkdirSync(cwd, { recursive: true });
    channel.send({
      type: 'spawn',
      cwd,
      args: ['-p', 'Answer with the agreed word.', '--output-format', 'json', '--model', MODEL],
      env: { DISABLE_AUTO_COMPACT: '1' },
      cliVersion: PINNED_CLI_VERSION,
      turnId: 'real-1',
    });
    channel.send({ type: 'stdin-end' });

    const deadline = Date.now() + 60_000;
    while (!frames.some((f) => f.type === 'exit')) {
      if (Date.now() > deadline)
        throw new Error(`the CLI did not exit; frames ${JSON.stringify(frames).slice(0, 2000)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    const stdout = Buffer.concat(frames.flatMap((f) => (f.type === 'stdout' ? [fromWireData(f.data)] : []))).toString();
    const stderr = Buffer.concat(frames.flatMap((f) => (f.type === 'stderr' ? [fromWireData(f.data)] : []))).toString();
    expect(
      frames.filter((f) => f.type === 'error'),
      stderr,
    ).toEqual([]);
    expect(frames.find((f) => f.type === 'exit')).toEqual({ type: 'exit', code: 0, signal: null, cleared: true });
    const result = JSON.parse(stdout.trim().split('\n').pop() as string);
    expect(result).toMatchObject({ type: 'result', is_error: false, result: ANSWER });
    // The model was reached with the key the CLI was given.
    expect(mock.requests.length).toBeGreaterThan(0);
    for (const request of mock.requests) expect(request.headers['x-api-key']).toBe(MOCK_KEY);
    expect(mock.unexpected).toEqual([]);
    // The adopted CLI is now listed for the next hello.
    expect(createCliCache({ dir: paths.cliCache }).cached()).toEqual([
      { sdkVersion: SDK_VERSION, cliVersion: PINNED_CLI_VERSION },
    ]);
    console.log(
      `[rn2a-receipt] real CLI ${PINNED_CLI_VERSION} (SDK ${SDK_VERSION}) through the node agent: ${result.result}`,
    );
  }, 90_000);
});
