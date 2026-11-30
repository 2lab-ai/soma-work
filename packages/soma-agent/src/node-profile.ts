/**
 * The node profile (#1533, RN-4c, .prd/42 §1 "노드 프로필 구체화"): before a turn's CLI starts, the node makes the profile
 * its spawn frame asks for (`SpawnProfile`) out of its own paths — nothing of it is a path the main side sent:
 *
 * - each plugin bundle, by content hash: its copy in `plugins/<hash>/` when that still packs to the hash; otherwise the
 *   bytes are fetched from the main side (`profile-read`, the turn's token, on the turn's own connection), checked
 *   against the hash, unpacked and put in place. Bytes that do not match, or a fetch that fails, refuse the turn — a
 *   turn never runs without the plugins it was given;
 * - the project config root: `project-config/`, a folder of the agent's that the turn's folder cannot stand in for (the
 *   CLI would load `.claude/settings.json` hooks and `.mcp.json` servers from the folder the model writes, and run them
 *   outside the sandbox — #1242 on the main host);
 * - the uploads: each fetched into its place in the turn's folder — the place must stay in the folder (no step through a
 *   link, no link at the end), the bytes must be the size offered, and the file appears whole or not at all.
 *
 * The CLI gets `--plugin-dir <copy>` per bundle and `--project-config-root <root>` after the frame's own arguments.
 */
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { MAX_FRAME_DATA_BYTES, MAX_PROFILE_FILE_BYTES, type SpawnProfile } from '@soma/remote-node/frames';
import {
  MAX_PLUGIN_BUNDLE_BYTES,
  PluginBundleError,
  packPluginBundle,
  unpackPluginBundle,
} from '@soma/remote-node/plugin-bundle';

export class NodeProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NodeProfileError';
  }
}

/** One `profile-read` call: a piece of a bundle or an upload the turn was offered, and its whole size. */
export type ProfileRead = (
  kind: 'plugin' | 'upload',
  id: string,
  offset: number,
  length: number,
) => Promise<{ readonly size: number; readonly data: Buffer }>;

export interface MaterializeInput {
  readonly profile: SpawnProfile | undefined;
  /** The turn's folder (its real path, made by the executor). */
  readonly folder: string;
  readonly pluginsDir: string;
  readonly projectConfigDir: string;
  readonly read: ProfileRead;
  readonly log?: (line: string) => void;
}

/** Everything `kind`/`id` holds, piece by piece, held to `cap` and to the size it says. */
async function fetchAll(read: ProfileRead, kind: 'plugin' | 'upload', id: string, cap: number): Promise<Buffer> {
  const pieces: Buffer[] = [];
  let received = 0;
  for (;;) {
    const { size, data } = await read(kind, id, received, MAX_FRAME_DATA_BYTES);
    if (!Number.isSafeInteger(size) || size < 0 || size > cap)
      throw new NodeProfileError(`the main side offered ${kind} ${id.slice(0, 12)} at a size over the cap`);
    received += data.length;
    if (received > size)
      throw new NodeProfileError(`the main side sent more of ${kind} ${id.slice(0, 12)} than its size`);
    pieces.push(data);
    if (received === size) return Buffer.concat(pieces);
    if (data.length === 0) throw new NodeProfileError(`the main side sent ${kind} ${id.slice(0, 12)} short`);
  }
}

/** Whether `dir` is a copy of the bundle `hash` (it packs to it). */
function holdsBundle(dir: string, hash: string): boolean {
  try {
    return packPluginBundle(dir).hash === hash;
  } catch {
    return false;
  }
}

/** The node's copy of bundle `hash`: the cached one when it still matches, else fetched, checked and put in place. */
async function ensureBundle(input: MaterializeInput, hash: string): Promise<string> {
  const dir = path.join(input.pluginsDir, hash);
  const tag = hash.slice(0, 12);
  if (holdsBundle(dir, hash)) {
    input.log?.(`profile: plugin ${tag} reused`);
    return dir;
  }
  const bytes = await fetchAll(input.read, 'plugin', hash, MAX_PLUGIN_BUNDLE_BYTES);
  if (createHash('sha256').update(bytes).digest('hex') !== hash)
    throw new NodeProfileError(`plugin ${tag}: the bytes the main side sent do not match the bundle's hash`);
  fs.mkdirSync(input.pluginsDir, { recursive: true, mode: 0o700 });
  const incoming = path.join(input.pluginsDir, `.incoming-${randomBytes(6).toString('hex')}`);
  try {
    unpackPluginBundle(bytes, incoming);
    if (fs.existsSync(dir)) {
      // Another turn may have put the same bundle in place meanwhile; otherwise the old copy no longer matched.
      if (holdsBundle(dir, hash)) return dir;
      const stale = path.join(input.pluginsDir, `.stale-${randomBytes(6).toString('hex')}`);
      fs.renameSync(dir, stale);
      fs.rmSync(stale, { recursive: true, force: true });
    }
    fs.renameSync(incoming, dir);
  } catch (error) {
    if (error instanceof PluginBundleError) throw new NodeProfileError(`plugin ${tag}: ${error.message}`);
    // Lost a race to an identical copy: that one serves.
    if (!holdsBundle(dir, hash)) throw error;
  } finally {
    fs.rmSync(incoming, { recursive: true, force: true });
  }
  input.log?.(`profile: plugin ${tag} fetched`);
  return dir;
}

/**
 * Put one upload at its place in the folder: inside it (every step a real folder, looked at without following a link,
 * and nothing but a regular file at the end), whole, of its size. No CLI of the turn runs yet, so nothing of the turn
 * can change the steps in between.
 */
async function placeUpload(
  input: MaterializeInput,
  upload: { readonly id: string; readonly path: string; readonly size: number },
): Promise<void> {
  const folder = fs.realpathSync(input.folder);
  const steps = upload.path.split('/');
  let at = folder;
  for (const step of steps.slice(0, -1)) {
    at = path.join(at, step);
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(at);
    } catch {
      stat = undefined;
    }
    if (!stat) fs.mkdirSync(at, { mode: 0o700 });
    else if (!stat.isDirectory()) throw new NodeProfileError(`upload ${upload.path}: its place leaves the task folder`);
  }
  const target = path.join(at, steps[steps.length - 1]);
  try {
    if (!fs.lstatSync(target).isFile()) throw new NodeProfileError(`upload ${upload.path}: something else is there`);
  } catch (error) {
    if (error instanceof NodeProfileError) throw error;
    // Nothing there yet.
  }
  const bytes = await fetchAll(input.read, 'upload', upload.id, MAX_PROFILE_FILE_BYTES);
  if (bytes.length !== upload.size)
    throw new NodeProfileError(`upload ${upload.path}: ${bytes.length} bytes came, ${upload.size} were offered`);
  const staged = path.join(at, `.${steps[steps.length - 1]}.incoming-${randomBytes(4).toString('hex')}`);
  const fd = fs.openSync(
    staged,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    fs.writeSync(fd, bytes);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(staged, target);
}

/** Make the profile; the arguments the CLI gets for it. Throws (the spawn is then refused) when it cannot be made. */
export async function materializeProfile(input: MaterializeInput): Promise<string[]> {
  const { profile } = input;
  if (!profile) return [];
  const args: string[] = [];
  for (const hash of profile.plugins) args.push('--plugin-dir', await ensureBundle(input, hash));
  fs.mkdirSync(input.projectConfigDir, { recursive: true, mode: 0o700 });
  for (const upload of profile.uploads) await placeUpload(input, upload);
  args.push('--project-config-root', input.projectConfigDir);
  return args;
}
