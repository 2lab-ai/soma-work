/** What the node tells the main host about the machine it runs on (registration and `hello`). */
import * as os from 'node:os';

export interface MachineInfo {
  readonly os: string;
  readonly arch: string;
  readonly cores: number;
  readonly memBytes: number;
  readonly hostname: string;
}

export function machineInfo(): MachineInfo {
  return {
    os: process.platform,
    arch: process.arch,
    cores: typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length,
    memBytes: os.totalmem(),
    hostname: os.hostname(),
  };
}
