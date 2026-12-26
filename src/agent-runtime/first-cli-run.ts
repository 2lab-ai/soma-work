/**
 * macOS checks a whole executable the first time it runs from a new file. The Claude Code CLI is about 340 MB and every
 * install writes a new one: measured on one Mac, the first run of a new file took 2.4–4.4 s and the next ones 0.02 s.
 * The bot takes that first run itself, at boot and in the background, so the first person to write after a deploy does
 * not wait for it. A remote node needs none of this: `soma-agent` runs `--version` when it installs its CLI.
 */
import { execFile } from 'node:child_process';
import { Logger } from '../logger';

const logger = new Logger('FirstCliRun');
const TIMEOUT_MS = 60_000;

/** The binary the Agent SDK starts on a Mac: the one in its platform package. */
export function macCliPath(): string {
  return require.resolve(`@anthropic-ai/claude-agent-sdk-darwin-${process.arch}/claude`);
}

/**
 * Runs the CLI once with `--version`, which reads no settings, no login and no network. Never rejects: a CLI that
 * cannot run fails the first turn with the SDK's own message. Resolves true when the run was made and went well.
 */
export async function takeFirstCliRun(
  options: { platform?: NodeJS.Platform; cliPath?: () => string } = {},
): Promise<boolean> {
  if ((options.platform ?? process.platform) !== 'darwin') return false;
  const startedAt = Date.now();
  try {
    const cli = (options.cliPath ?? macCliPath)();
    await new Promise<void>((resolve, reject) => {
      execFile(cli, ['--version'], { env: {}, timeout: TIMEOUT_MS }, (error) => (error ? reject(error) : resolve()));
    });
    logger.info('Claude Code CLI ran once', { ms: Date.now() - startedAt });
    return true;
  } catch (error) {
    logger.warn('Claude Code CLI did not run at boot (non-critical)', error);
    return false;
  }
}
