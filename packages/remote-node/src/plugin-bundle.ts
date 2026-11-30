/**
 * A plugin bundle (#1533, RN-4c, .prd/42 §2 "plugins = 노드 번들 캐시 경로, 내용 해시로 동기화"): a plugin folder in one
 * canonical form, named by the SHA-256 of those bytes. The main side offers a node turn its plugins by name; the node
 * keeps a copy per name (`~/.soma-agent/plugins/<hash>/`) and uses one only while it still packs to that name — so the
 * same content is fetched once, and a copy that changed (or bytes that do not match) is never run as the plugin asked
 * for. Both sides load this one module (rules/packaging.md).
 *
 * The form: a header line, then for each entry in byte order of its relative path a JSON line
 * `{"p": path, "t": "d" | "f", "x": executable, "n": size}` and, for a file, its bytes. Folders and regular files only —
 * a link could lead anywhere on the node, and `.git` is not part of a plugin.
 */
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** The largest bundle (its canonical bytes) either side handles. */
export const MAX_PLUGIN_BUNDLE_BYTES = 64 * 1024 * 1024;
const HEADER = 'soma-plugin-bundle/1\n';
/** The most entries one bundle holds. */
const MAX_ENTRIES = 20_000;

export class PluginBundleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PluginBundleError';
  }
}

export interface PluginBundle {
  /** SHA-256 of {@link bytes}, hex. */
  readonly hash: string;
  readonly bytes: Buffer;
}

interface Entry {
  readonly p: string;
  readonly t: 'd' | 'f';
  readonly x: boolean;
  readonly n: number;
}

/** A path inside a bundle: relative, POSIX, no empty, `.` or `..` step, no control character or backslash. */
function safeEntryPath(p: unknown): p is string {
  if (typeof p !== 'string' || p.length === 0 || p.length > 4096 || p.startsWith('/')) return false;
  if (/[\\\x00-\x1f\x7f]/.test(p)) return false;
  return p.split('/').every((step) => step !== '' && step !== '.' && step !== '..');
}

function collect(root: string, rel: string, out: Array<{ entry: Entry; full: string }>): void {
  const dir = rel ? path.join(root, rel) : root;
  const names = fs.readdirSync(dir).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  for (const name of names) {
    if (!rel && name === '.git') continue;
    const childRel = rel ? `${rel}/${name}` : name;
    if (!safeEntryPath(childRel)) throw new PluginBundleError(`a plugin file name cannot be bundled: ${childRel}`);
    const full = path.join(root, childRel);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory()) {
      out.push({ entry: { p: childRel, t: 'd', x: false, n: 0 }, full });
      collect(root, childRel, out);
    } else if (stat.isFile()) {
      out.push({ entry: { p: childRel, t: 'f', x: (stat.mode & 0o111) !== 0, n: stat.size }, full });
    }
    // Links, sockets, devices: not part of a bundle.
    if (out.length > MAX_ENTRIES) throw new PluginBundleError(`a plugin holds more than ${MAX_ENTRIES} entries`);
  }
}

/** The canonical bytes of the plugin at `dir`, and their name. Throws {@link PluginBundleError}. */
export function packPluginBundle(dir: string, maxBytes: number = MAX_PLUGIN_BUNDLE_BYTES): PluginBundle {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dir);
  } catch {
    throw new PluginBundleError(`the plugin folder is missing: ${dir}`);
  }
  if (!stat.isDirectory()) throw new PluginBundleError(`the plugin is not a folder: ${dir}`);
  const entries: Array<{ entry: Entry; full: string }> = [];
  collect(dir, '', entries);
  const parts: Buffer[] = [Buffer.from(HEADER)];
  let total = parts[0].length;
  const add = (part: Buffer) => {
    total += part.length;
    if (total > maxBytes) throw new PluginBundleError(`the plugin is larger than the ${maxBytes}-byte bundle cap`);
    parts.push(part);
  };
  for (const { entry, full } of entries) {
    // A file is read first: its line gives the size of the bytes that follow, as they are now.
    const data = entry.t === 'f' ? fs.readFileSync(full) : undefined;
    add(Buffer.from(`${JSON.stringify(data ? { ...entry, n: data.length } : entry)}\n`));
    if (data) add(data);
  }
  const bytes = Buffer.concat(parts);
  return { hash: createHash('sha256').update(bytes).digest('hex'), bytes };
}

/**
 * Make the folder `target` (it must not exist) from a bundle's bytes. Checks every entry before anything is written;
 * throws {@link PluginBundleError} (and leaves nothing at `target`) on bytes that are not a bundle.
 */
export function unpackPluginBundle(bytes: Buffer, target: string): void {
  if (bytes.length > MAX_PLUGIN_BUNDLE_BYTES) throw new PluginBundleError('the bundle is over the cap');
  if (!bytes.subarray(0, HEADER.length).equals(Buffer.from(HEADER))) throw new PluginBundleError('not a plugin bundle');
  const entries: Array<{ entry: Entry; data: Buffer }> = [];
  let at = HEADER.length;
  const seen = new Set<string>();
  while (at < bytes.length) {
    const end = bytes.indexOf(0x0a, at);
    if (end === -1) throw new PluginBundleError('a bundle entry has no end');
    let entry: Entry;
    try {
      entry = JSON.parse(bytes.subarray(at, end).toString('utf8')) as Entry;
    } catch {
      throw new PluginBundleError('a bundle entry is not readable');
    }
    const keys = Object.keys(entry ?? {}).sort();
    if (keys.join(',') !== 'n,p,t,x' || !safeEntryPath(entry.p) || seen.has(entry.p))
      throw new PluginBundleError(`a bundle entry names a path it may not: ${String(entry?.p)}`);
    if ((entry.t !== 'd' && entry.t !== 'f') || typeof entry.x !== 'boolean')
      throw new PluginBundleError('a bundle entry has an unknown kind');
    if (!Number.isSafeInteger(entry.n) || entry.n < 0 || (entry.t === 'd' && entry.n !== 0))
      throw new PluginBundleError('a bundle entry has a bad size');
    // Every parent comes first, as a folder.
    const parent = entry.p.includes('/') ? entry.p.slice(0, entry.p.lastIndexOf('/')) : '';
    if (parent && !entries.some((e) => e.entry.p === parent && e.entry.t === 'd'))
      throw new PluginBundleError(`a bundle entry comes before its folder: ${entry.p}`);
    at = end + 1;
    const data = bytes.subarray(at, at + entry.n);
    if (data.length !== entry.n) throw new PluginBundleError('a bundle entry is cut short');
    at += entry.n;
    seen.add(entry.p);
    entries.push({ entry, data });
  }
  if (fs.existsSync(target)) throw new PluginBundleError(`the target already exists: ${target}`);
  const staging = `${target}.unpack-${randomBytes(4).toString('hex')}`;
  try {
    fs.mkdirSync(staging, { mode: 0o700 });
    for (const { entry, data } of entries) {
      const full = path.join(staging, ...entry.p.split('/'));
      if (entry.t === 'd') fs.mkdirSync(full, { mode: 0o755 });
      else fs.writeFileSync(full, data, { mode: entry.x ? 0o755 : 0o644, flag: 'wx' });
    }
    fs.chmodSync(staging, 0o755);
    fs.renameSync(staging, target);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    if (error instanceof PluginBundleError) throw error;
    throw new PluginBundleError(`the bundle could not be unpacked: ${(error as Error).message}`);
  }
}
