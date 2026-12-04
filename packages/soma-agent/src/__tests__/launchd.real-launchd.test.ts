/**
 * The rendered plist against the real launchd (macOS only, opt-in: `SOMA_AGENT_REAL_LAUNCHD=1`). A remote login has no
 * `gui/<uid>`, so the agent goes into `user/<uid>` (#1610) — and launchd takes a job there only when the plist allows
 * the Background session type: without `LimitLoadToSessionType` it answers 5 (Input/output error). A probe job with its
 * own label stands in for the agent (a short `sleep`, booted out right after), so the agent of this machine, if any,
 * is never touched.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { launchAgentSpec, renderLaunchAgentPlist } from '../launchd';
import { agentPaths } from '../paths';

const enabled = process.platform === 'darwin' && process.env.SOMA_AGENT_REAL_LAUNCHD === '1';

function launchctl(...args: string[]): { status: number; output: string } {
  const result = spawnSync('launchctl', args, { encoding: 'utf8', timeout: 10_000 });
  return { status: result.status ?? -1, output: `${result.stdout}${result.stderr}` };
}

describe.runIf(enabled)(
  'the plist in the real launchd: user/<uid>, as over a remote login',
  { timeout: 30_000 },
  () => {
    const uid = os.userInfo().uid;
    // One label per case (review of #1629): a bootout still settling for one case cannot answer the next.
    const labels: string[] = [];
    let root = '';

    beforeAll(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-launchd-'));
    });

    afterAll(() => {
      if (root) fs.rmSync(root, { recursive: true, force: true });
    });

    function probePlist(label: string): string {
      labels.push(label);
      const paths = agentPaths(path.join(root, '.soma-agent'));
      fs.mkdirSync(paths.home, { recursive: true });
      const spec = launchAgentSpec({ paths, programArguments: ['/bin/sleep', '30'], environment: {} });
      return renderLaunchAgentPlist({ ...spec, label });
    }

    afterEach(() => {
      for (const label of labels.splice(0)) {
        launchctl('bootout', `user/${uid}/${label}`);
        expect(launchctl('print', `user/${uid}/${label}`).status).not.toBe(0);
      }
    });

    it('the agent’s plist goes into user/<uid>', () => {
      const label = `ai.2lab.soma-agent-probe-${process.pid}-key`;
      const file = path.join(root, `${label}.plist`);
      fs.writeFileSync(file, probePlist(label));
      const result = launchctl('bootstrap', `user/${uid}`, file);
      expect(result).toMatchObject({ status: 0 });
      expect(launchctl('print', `user/${uid}/${label}`).status).toBe(0);
    });

    it('the same plist without LimitLoadToSessionType is refused there with 5 — the reason the key is in it', () => {
      const label = `ai.2lab.soma-agent-probe-${process.pid}-nokey`;
      const file = path.join(root, `${label}.plist`);
      const plist = probePlist(label).replace(
        / {2}<key>LimitLoadToSessionType<\/key>\n {2}<array>\n[\s\S]*? {2}<\/array>\n/,
        '',
      );
      expect(plist).not.toContain('LimitLoadToSessionType');
      fs.writeFileSync(file, plist);
      expect(launchctl('bootstrap', `user/${uid}`, file).status).toBe(5);
    });
  },
);
