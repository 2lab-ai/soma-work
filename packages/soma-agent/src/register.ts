/**
 * `soma-agent register --url <main origin> --token <registration token> [--name] [--work-root]` (#1528, .prd/42 §6):
 *
 *   1. make an Ed25519 key pair here;
 *   2. make the agent home (0700) and the work root (0700) when they are missing — the home must be one the agent may
 *      claim: missing, empty, or the default `~/.soma-agent` (`ownership.ts`); a folder of someone else's, or one a
 *      marker already claims, is refused before anything is made or written — and claim it: its marker created
 *      exclusively, with a fresh nonce;
 *   3. `POST <url>/api/agent/register {token, publicKey, name, os, arch, cores, memBytes, workRoot}` → `{nodeId}`;
 *   4. check the home is still as claimed (the marker exactly its own, nothing else appeared), then keep the node id,
 *      the origin and the key pair in `credentials.json` (0600), created exclusively too.
 *
 * Only the public key leaves the machine. A registration that fails at any step removes its own marker (only while it
 * is still its own) and the folders it made that are still empty (a file someone put there meanwhile keeps its folder),
 * and writes no credentials — it never overwrites or deletes a file it did not make. The token is never
 * written to disk or into an error.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { generateNodeKeyPair } from '@soma/remote-node/node-auth';
import { createCredentials, type NodeCredentials, readCredentials } from './credentials';
import { makeDir } from './fs-util';
import { type MachineInfo, machineInfo } from './machine';
import {
  AgentHomeError,
  canClaimAgentHome,
  claimAgentHome,
  type HomeClaim,
  homeProblem,
  inspectAgentHome,
  isDedicatedHome,
} from './ownership';
import { type AgentPaths, DEFAULT_WORK_ROOT, expandHome } from './paths';

export class RegistrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistrationError';
  }
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const NODE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const REGISTER_TIMEOUT_MS = 30_000;

/** Whether `url` is plain http to this machine (allowed for a main host on the same machine, and for tests). */
export function isLoopbackHttp(url: URL): boolean {
  return url.protocol === 'http:' && LOOPBACK.has(url.hostname);
}

/** The main host's origin: https, or plain http on this machine only; no path, query or credentials. */
export function mainOrigin(text: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new RegistrationError(`--url ${JSON.stringify(text)} is not a URL`);
  }
  if (url.protocol !== 'https:' && !isLoopbackHttp(url)) {
    throw new RegistrationError('--url must be https:// (plain http only for this machine)');
  }
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash || url.username || url.password) {
    throw new RegistrationError('--url must be the main host origin only (no path, query or user)');
  }
  return url.origin;
}

export interface RegisterOptions {
  readonly url: string;
  readonly token: string;
  readonly name?: string;
  readonly workRoot?: string;
  readonly paths: AgentPaths;
  readonly userHome: string;
  readonly machine?: MachineInfo;
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
}

export async function registerNode(options: RegisterOptions): Promise<NodeCredentials> {
  const origin = mainOrigin(options.url);
  if (!options.token) throw new RegistrationError('--token is empty');
  // Before anything is read or made there: the home must be one the agent may claim.
  const home = inspectAgentHome(options.paths);
  const existing = home.kind === 'agent' ? readCredentials(options.paths) : undefined;
  if (existing) {
    throw new RegistrationError(
      `this machine is already registered as ${existing.nodeId} with ${existing.url}; run \`soma-agent uninstall\` first`,
    );
  }
  if (!canClaimAgentHome(home, isDedicatedHome(options.paths, options.userHome))) {
    throw new RegistrationError(homeProblem(options.paths, home));
  }
  const machine = options.machine ?? machineInfo();
  const workRoot = expandHome(options.workRoot ?? DEFAULT_WORK_ROOT, options.userHome);
  const name = options.name ?? machine.hostname;
  const keys = generateNodeKeyPair();

  // The folders this registration made, deepest first. If it fails, each is removed only while it is still empty: a
  // file something else put there meanwhile keeps its folder (and the folders above it). The credentials file is
  // written last and atomically: it exists only if the registration succeeded.
  const made: string[] = [];
  const makeTracked = (dir: string) => {
    const first = makeDir(dir, 0o700);
    if (!first) return false;
    for (let at = path.resolve(dir); ; at = path.dirname(at)) {
      made.push(at);
      if (at === path.resolve(first) || at === path.dirname(at)) break;
    }
    return true;
  };
  let claim: HomeClaim | undefined;
  try {
    const madeHome = makeTracked(options.paths.home);
    makeTracked(workRoot);
    // The home is claimed before the main host is asked: exclusively, so a second registration (or someone else's
    // file of that name) stops here; and what the home holds now is what it may hold when the answer comes.
    try {
      claim = claimAgentHome(options.paths, madeHome);
    } catch (error) {
      if (error instanceof AgentHomeError) throw new RegistrationError(error.message);
      throw error;
    }
    const claimed = new Set(fs.readdirSync(options.paths.home));

    const doFetch = options.fetch ?? fetch;
    let response: Response;
    try {
      response = await doFetch(`${origin}/api/agent/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: options.token,
          publicKey: keys.publicKey,
          name,
          os: machine.os,
          arch: machine.arch,
          cores: machine.cores,
          memBytes: machine.memBytes,
          workRoot,
        }),
        signal: AbortSignal.timeout(REGISTER_TIMEOUT_MS),
      });
    } catch (error) {
      throw new RegistrationError(`cannot reach ${origin}: ${(error as Error).message}`);
    }
    if (!response.ok) {
      const detail = await response
        .json()
        .then((body: unknown) => (body as { error?: unknown })?.error)
        .catch(() => undefined);
      throw new RegistrationError(
        `${origin} refused the registration (HTTP ${response.status}${typeof detail === 'string' ? `: ${detail.slice(0, 200)}` : ''})`,
      );
    }
    const body = (await response.json().catch(() => undefined)) as { nodeId?: unknown } | undefined;
    const nodeId = body?.nodeId;
    if (typeof nodeId !== 'string' || !NODE_ID.test(nodeId)) {
      throw new RegistrationError(`${origin} answered without a usable node id`);
    }
    const credentials: NodeCredentials = {
      version: 1,
      nodeId,
      url: origin,
      name,
      workRoot,
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      registeredAt: (options.now ?? (() => new Date()))().toISOString(),
    };
    // Still as claimed? The marker exactly this registration's, and nothing else put into the home meanwhile.
    if (!claim.isOurs()) {
      throw new RegistrationError(
        `${options.paths.home}/owned.json changed while registering — it is not the agent's any more; nothing was written`,
      );
    }
    const appeared = fs.readdirSync(options.paths.home).filter((entry) => !claimed.has(entry));
    if (appeared.length > 0) {
      throw new RegistrationError(
        `${options.paths.home} changed while registering (${appeared.join(', ')} appeared) — it is not the agent's alone; nothing was written`,
      );
    }
    if (!createCredentials(options.paths, credentials)) {
      throw new RegistrationError(`${options.paths.credentials} appeared while registering; nothing was written`);
    }
    return credentials;
  } catch (error) {
    claim?.release();
    for (const dir of [...made].sort((a, b) => b.length - a.length)) {
      try {
        fs.rmdirSync(dir);
      } catch {
        // Not empty (something was put there) or already gone: left as it is.
      }
    }
    throw error instanceof RegistrationError ? error : new RegistrationError((error as Error).message);
  }
}
