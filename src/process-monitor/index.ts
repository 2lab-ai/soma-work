import * as os from 'node:os';
import { createCwdReader } from '@soma/common/process-sampler/cwd-reader';
import { readLinuxCpuSeconds, runPs, runReadOnly } from '@soma/common/process-sampler/read-only';
import { getClaudeChildProcessRegistry } from '../agent-runtime/claude-child-process-registry';
import { getProcessMonitorNodeId } from '../config';
import { Logger } from '../logger';
import { createProcessInspector } from './process-inspector';
import { LocalProcessMonitor } from './process-monitor';

export type { ProcessInspection } from './process-inspector';
export type { ProcessControlInput, ProcessHost, ProcessInspectInput } from './process-monitor';
export { LocalProcessMonitor } from './process-monitor';
export type * from './types';

const logger = new Logger('ProcessMonitor');
let monitor: LocalProcessMonitor | null = null;

/** The daemon's monitor of its own node. Created on first use; `startProcessMonitor` starts the timer. */
export function getProcessMonitor(): LocalProcessMonitor {
  if (!monitor) {
    monitor = new LocalProcessMonitor({
      nodeId: getProcessMonitorNodeId() ?? os.hostname(),
      roots: getClaudeChildProcessRegistry(),
      runPs,
      runCommand: runReadOnly,
      readCpuSeconds: process.platform === 'linux' ? readLinuxCpuSeconds : undefined,
      readCwds: createCwdReader(process.platform, runReadOnly),
      inspectProcess: createProcessInspector({ platform: process.platform, run: runReadOnly }),
      logger,
    });
  }
  return monitor;
}

export function startProcessMonitor(): LocalProcessMonitor {
  const m = getProcessMonitor();
  m.start();
  return m;
}
