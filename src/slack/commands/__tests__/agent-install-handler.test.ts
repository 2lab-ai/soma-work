/**
 * `agent install` (#1529): in a DM or a thread, the asking Slack user gets one line to paste on their Mac —
 *
 *   curl -fsSL <publicUrl>/agent/install.sh | SOMA_AGENT_TOKEN='<one-time token bound to them>' bash
 *
 * — the token in bash's environment, not its arguments (review R1 of #1616): another user of the machine reads every
 * process's arguments in ps.
 *
 * Only while `remoteNodes.registration` is on; off, the words are not a command at all.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REGISTRATION_TOKENS_PER_HOUR } from '../../../remote-node/registration-tokens';
import { createRemoteNodeServices, type RemoteNodeServices } from '../../../remote-node/services';
import { setRemoteNodesConfig } from '../../../remote-nodes-config';
import { AgentInstallHandler, isAgentInstallCommand } from '../agent-install-handler';
import type { CommandContext } from '../types';

let dataDir: string;
let services: RemoteNodeServices;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-install-'));
  services = createRemoteNodeServices({ dataDir });
  setRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example.com' });
});
afterEach(() => {
  services.hub.close();
  setRemoteNodesConfig({ registration: false });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function ctx(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    user: 'U_ALICE',
    channel: 'D1',
    threadTs: '1.1',
    text: 'agent install',
    say: vi.fn().mockResolvedValue({ ts: '2.2' }),
    ...overrides,
  };
}

const LINE =
  /^`curl -fsSL https:\/\/soma\.example\.com\/agent\/install\.sh \| SOMA_AGENT_TOKEN='(swreg_[A-Za-z0-9_-]+)' bash`$/;

describe('agent install', () => {
  it('is a command only while registration is on, in exactly its own words', () => {
    const handler = new AgentInstallHandler({ services: async () => services });
    for (const text of ['agent install', '/agent install', 'Agent  Install', '  agent install  ']) {
      expect(handler.canHandle(text), text).toBe(true);
      expect(isAgentInstallCommand(text), text).toBe(true);
    }
    for (const text of ['agent', 'agent install now', 'install agent', 'agent installs', 'please agent install']) {
      expect(handler.canHandle(text), text).toBe(false);
    }
    setRemoteNodesConfig({ registration: false });
    expect(handler.canHandle('agent install')).toBe(false);
    expect(isAgentInstallCommand('agent install')).toBe(false);
  });

  it('answers one line (only to the asker when it can) with a token bound to the asker', async () => {
    const handler = new AgentInstallHandler({ services: async () => services });
    const postEphemeral = vi.fn().mockResolvedValue(undefined);
    const c = ctx({ channel: 'C1', postEphemeral });
    expect(await handler.execute(c)).toEqual({ handled: true });
    expect(c.say).not.toHaveBeenCalled();
    const text: string = postEphemeral.mock.calls[0][0].text;
    expect(text.split('\n')).toHaveLength(1);
    const token = text.match(LINE)?.[1];
    expect(token).toBeDefined();
    expect(services.tokens.consume(token as string)).toEqual({ ok: true, owner: 'U_ALICE' });
    const audit = fs.readFileSync(path.join(dataDir, 'remote-node-audit.jsonl'), 'utf8');
    expect(audit).toContain('"action":"token.issue"');
    expect(audit).toContain('"actor":"U_ALICE"');
    expect(audit).not.toContain(token as string);
  });

  it('in a DM (no ephemeral) it answers in the thread', async () => {
    const handler = new AgentInstallHandler({ services: async () => services });
    const c = ctx();
    await handler.execute(c);
    expect(c.say).toHaveBeenCalledWith({ text: expect.stringMatching(LINE), thread_ts: '1.1' });
  });

  it(`after ${REGISTRATION_TOKENS_PER_HOUR} in an hour it says so and gives no token`, async () => {
    const handler = new AgentInstallHandler({ services: async () => services });
    for (let i = 0; i < REGISTRATION_TOKENS_PER_HOUR; i += 1) await handler.execute(ctx());
    const c = ctx();
    await handler.execute(c);
    const text: string = (c.say as ReturnType<typeof vi.fn>).mock.calls[0][0].text;
    expect(text).not.toMatch(/swreg_/);
    expect(text).toMatch(/한 시간|분 뒤/);
  });
});
