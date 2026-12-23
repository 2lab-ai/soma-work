#!/usr/bin/env node
/**
 * Local static web server for the zworkflow:html skill.
 *
 * Publishes a rendered single-file HTML artifact on a long-lived local web
 * server so the user gets a clickable link (LAN + localhost) in addition to
 * the Slack file upload. Lottie/JS-animated pages need a live browser tab —
 * a PNG preview can't show motion. This server is how the motion actually
 * reaches the user.
 *
 * Contract (CLI, publish mode — the one agents call):
 *   node serve.mjs --file <abs-path-to-html> [--port 8763]
 *
 *   1. Copies <file> into the serve root — a DURABLE per-user data dir that
 *      doubles as the permanent artifact archive (see resolution order at
 *      defaultServeRoot below). Never a system temp dir by default: OS temp
 *      cleanup used to wipe every published artifact.
 *   2. Ensures a daemon is listening whose link for this artifact actually
 *      answers 200 — the final URL is VERIFIED over loopback before it is
 *      printed, never assumed.
 *   3. Prints JSON: { "url", "localUrl", "port", "file", "version" } on stdout
 *      (+ "archived" when the name's previous bytes were kept as a version,
 *      + "unchanged" when the same bytes were already published,
 *      + "note" when a pre-durable-root daemon needed a compat copy,
 *      + "migrated"/"migrationErrors" when a legacy sweep did work).
 *
 * Daemon mode (internal): node serve.mjs --daemon --port <port>
 *   Plain node:http static server, serving the serve root.
 *   GET /__soma-serve-health → "soma-html-serve" (+ "\nroot=<serve-root>"
 *     for loopback callers only — the absolute path is not broadcast to the
 *     LAN). The root line lets a same-host publisher detect a daemon that is
 *     serving a different — e.g. legacy /tmp — root.
 *   GET /                    → directory index of the archive, newest first.
 *
 * Mixed-version behavior (deliberate, fail-safe):
 *   - NEW publisher + OLD daemon: the publisher tries a compat copy into the
 *     daemon's root and only trusts it after a verified 200; otherwise it
 *     starts its own daemon on the next free port.
 *   - OLD publisher + NEW daemon: old publishers compare the WHOLE health
 *     body, so the two-line reply reads as foreign and they self-heal onto
 *     the next free port with their own daemon. That port drift is accepted
 *     on purpose: the alternative (keeping the body byte-identical) would
 *     make old publishers treat a new daemon as their own, copy into a root
 *     the daemon does not serve, and hand the user a silent 404 link.
 *
 * Archive semantics: artifacts are timestamped by the skill, never
 * auto-pruned here, and migrate forward automatically from the legacy
 * /tmp root when one is found (regular files only — symlinks are never
 * followed into the archive). Re-publishing the same filename refreshes that
 * artifact in place and keeps the bytes it replaces in that name's own
 * namespace, `.versions/<name>/v<N><ext>` (#1074: `report.html` → served at
 * `/.versions/report.html/v1.html`; the same bytes again keep nothing). The
 * read, archive, replace, prune and link verification of one name run under
 * its lock file (`.lock-<name>`, holding the publisher's pid), so two
 * publishers of one name lose no revision and each verifies its own bytes. A
 * previous version that cannot be kept refuses the publish (exit 2). A name
 * keeps its newest MAX_ARCHIVED_VERSIONS earlier versions — the only files
 * this server ever removes, and only inside that namespace. Reclaiming disk
 * otherwise is a human decision.
 *
 * Exposure policy: binds 0.0.0.0 by default — LAN reachability is the whole
 * point (the user opens the link from another machine). Everything ever
 * published to the serve root is therefore listable and readable by anyone
 * on the LAN, indefinitely; do not publish artifacts containing secrets. Set
 * SOMA_HTML_SERVE_BIND=127.0.0.1 to restrict to the host. Symlinks inside
 * the serve root are refused (realpath containment check).
 *
 * Exit codes: 0 published+verified, 1 CLI/input error, 2 could not start,
 * find, or verify a server.
 */

import {
  closeSync,
  constants as FS,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { homedir, networkInterfaces } from 'node:os';
import { basename, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Pre-durable-root versions served from here; kept only as a migration
// source and as the first root guess for daemons started by those versions.
// Overridable so tests (and unusual setups) never touch the real /tmp dir.
const LEGACY_SERVE_ROOT = process.env.SOMA_HTML_LEGACY_ROOT || '/tmp/soma-html-serve';

function defaultServeRoot() {
  // Resolution order (first hit wins):
  //   1. SOMA_HTML_SERVE_ROOT       — explicit override, any path the user wants.
  //   2. $XDG_DATA_HOME/soma-html-serve
  //   3. ~/.local/share/soma-html-serve  (works on macOS and Linux alike)
  //   4. LEGACY_SERVE_ROOT          — only when no home dir is resolvable.
  if (process.env.SOMA_HTML_SERVE_ROOT) return process.env.SOMA_HTML_SERVE_ROOT;
  if (process.env.XDG_DATA_HOME) return join(process.env.XDG_DATA_HOME, 'soma-html-serve');
  const home = homedir();
  if (home) return join(home, '.local', 'share', 'soma-html-serve');
  return LEGACY_SERVE_ROOT;
}

const SERVE_ROOT = defaultServeRoot();
const BIND_ADDR = process.env.SOMA_HTML_SERVE_BIND || '0.0.0.0';
const BASE_PORT = Number(process.env.SOMA_HTML_SERVE_PORT || 8763);
const PORT_SCAN_RANGE = 20;
const HEALTH_PATH = '/__soma-serve-health';
/** Earlier versions of one name kept in its namespace (#1074). */
const MAX_ARCHIVED_VERSIONS = 10;
const VERSIONS_DIR = '.versions';
/** A publish lock whose holder's pid cannot be read and is older than this is abandoned. */
const LOCK_STALE_MS = 10 * 60_000;
/** How long a publisher waits for another publisher of the same name (it holds the lock through verification). */
const LOCK_WAIT_MS = 60_000;
const HEALTH_BODY = 'soma-html-serve';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
  '.lottie': 'application/zip',
};

function parseArgs(argv) {
  const out = { port: undefined, daemon: false };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--file') out.file = argv[++i];
    else if (arg === '--port') out.port = Number(argv[++i]);
    else if (arg === '--daemon') out.daemon = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node serve.mjs --file <html> [--port N] | --daemon --port N');
      process.exit(0);
    } else {
      console.error(`unknown arg: ${arg}`);
      process.exit(1);
    }
  }
  return out;
}

function lanIp() {
  const nets = networkInterfaces();
  // Prefer common primary interfaces, then fall back to any external IPv4.
  const preferred = ['en0', 'eth0', 'en1', 'wlan0'];
  const candidates = [];
  for (const [name, addrs] of Object.entries(nets)) {
    for (const addr of addrs ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        candidates.push({ name, address: addr.address });
      }
    }
  }
  for (const p of preferred) {
    const hit = candidates.find((c) => c.name === p);
    if (hit) return hit.address;
  }
  return candidates[0]?.address ?? '127.0.0.1';
}

function probeHealth(port, timeoutMs = 700) {
  // Resolves { state: 'ours'|'foreign'|'free', root?: string }.
  // Ownership is decided by the FIRST line. Daemons from older versions
  // answer a bare body (no root line) — their root is unknown, not assumed:
  // publish() treats an undefined root as "guess, then verify".
  return new Promise((resolveProbe) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      resolveProbe(v);
    };
    const req = http.get(
      { host: '127.0.0.1', port, path: HEALTH_PATH, timeout: timeoutMs },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length > 4096) {
            // A real health reply is two short lines; anything bigger is not
            // our daemon — stop reading instead of buffering it.
            req.destroy();
            finish({ state: 'foreign' });
          }
        });
        res.on('end', () => {
          const lines = body.trim().split('\n');
          if (lines[0].trim() !== HEALTH_BODY) return finish({ state: 'foreign' });
          const rootLine = lines.find((l) => l.startsWith('root='));
          finish({ state: 'ours', root: rootLine ? rootLine.slice(5).trim() : undefined });
        });
      },
    );
    // Overall deadline, matching verifyServed: the socket-inactivity timeout
    // alone lets a slowly dripping endpoint stall the publisher.
    const deadline = setTimeout(() => {
      req.destroy();
      finish({ state: 'foreign' });
    }, timeoutMs * 2);
    req.on('timeout', () => {
      req.destroy();
      finish({ state: 'foreign' });
    });
    req.on('error', (err) => {
      finish({ state: err.code === 'ECONNREFUSED' ? 'free' : 'foreign' });
    });
  });
}

function verifyServed(port, name, expectedBytes, timeoutMs = 2000) {
  // The printed link is a deliverable — prove the daemon returns THIS
  // artifact's bytes over loopback before handing it out. A bare 200 is not
  // enough: an old daemon on an unknown root can happily serve a stale file
  // with the same name.
  return new Promise((resolveVerify) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      resolveVerify(ok);
    };
    const req = http.get(
      { host: '127.0.0.1', port, path: `/${encodeURIComponent(name)}`, timeout: timeoutMs },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return finish(false);
        }
        const chunks = [];
        let received = 0;
        res.on('data', (c) => {
          received += c.length;
          if (received > expectedBytes.length) {
            // Longer than the artifact can never match — stop reading so a
            // misbehaving endpoint can't grow our memory or stall us.
            req.destroy();
            return finish(false);
          }
          chunks.push(c);
        });
        res.on('end', () => finish(Buffer.concat(chunks).equals(expectedBytes)));
      },
    );
    // Overall deadline: Node's request timeout is socket-inactivity based; a
    // slowly dripping endpoint would otherwise hold the publisher forever.
    const deadline = setTimeout(() => {
      req.destroy();
      finish(false);
    }, timeoutMs * 2);
    req.on('timeout', () => {
      req.destroy();
      finish(false);
    });
    req.on('error', () => finish(false));
  });
}

function readFileNoFollow(path) {
  // O_NOFOLLOW closes the lstat→read race: if the path is (or becomes) a
  // symlink, the open fails instead of following it.
  const fd = openSync(path, FS.O_RDONLY | FS.O_NOFOLLOW);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function ownedRealDir(dir) {
  // Trust gate for directories in world-writable namespaces (/tmp): the
  // path must be a REAL directory (a symlinked root would make readdir and
  // every write traverse an attacker-chosen parent — O_NOFOLLOW only guards
  // the final path component) and, where the platform exposes UIDs, owned
  // by the current user.
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory()) return false;
    return typeof process.getuid !== 'function' || st.uid === process.getuid();
  } catch {
    return false;
  }
}

function installFileIfAbsent(dstDir, name, bytes) {
  // Atomic create-if-absent: link() fails with EEXIST when the destination
  // exists (and does not follow a symlink sitting there), so a concurrent
  // publisher's fresh artifact can never be replaced by stale legacy bytes —
  // unlike an existsSync check followed by a separate rename.
  const tmp = join(dstDir, `.tmp-migrate-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  writeFileSync(tmp, bytes, { flag: 'wx' });
  try {
    linkSync(tmp, join(dstDir, name));
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false; // keep the existing (newer) file
    throw err;
  } finally {
    rmSync(tmp, { force: true });
  }
}

function writeFileReplacing(dstDir, name, bytes) {
  // Write-to-temp + atomic rename. rename REPLACES a symlink sitting at the
  // destination instead of following it, so a link planted inside a serve
  // root can never redirect this write to a file outside it.
  const tmp = join(dstDir, `.tmp-publish-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  writeFileSync(tmp, bytes, { flag: 'wx' });
  try {
    renameSync(tmp, join(dstDir, name));
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* temp cleanup is best-effort */
    }
    throw err;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lockHolderGone(lock) {
  // The lock holds its publisher's pid: abandoned when that process no longer
  // exists, or when the lock is older than LOCK_STALE_MS whatever it holds (a
  // publish never holds it that long; a recycled pid must not keep it forever).
  try {
    if (Date.now() - lstatSync(lock).mtimeMs > LOCK_STALE_MS) return true;
    const pid = Number(readFileSync(lock, 'utf8').trim());
    if (!Number.isSafeInteger(pid) || pid <= 0) return false; // being written — the age check covers a dead writer
    try {
      process.kill(pid, 0);
      return false;
    } catch (err) {
      return err.code === 'ESRCH';
    }
  } catch {
    return false; // released meanwhile — the next create decides
  }
}

/** How long reclaiming an abandoned lock may take before its own reap lock counts as abandoned. */
const REAP_STALE_MS = 5_000;

function reclaimAbandonedLock(lock) {
  // Removing an abandoned lock is check-then-unlink, so it runs under a second
  // lock (#1074 review r3): two waiters that both judged the lock abandoned
  // must not both remove it — the second would delete the first one's fresh
  // lock. Under the reap lock the main lock can only change by a reaper (a
  // creator needs it absent, a holder removes only its own), so the re-check
  // here is final. The reap section is a few syscalls; a reap lock older than
  // REAP_STALE_MS belongs to a reaper that died inside it.
  const reap = `${lock}.reap`;
  try {
    writeFileSync(reap, String(process.pid), { flag: 'wx' });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    try {
      if (Date.now() - lstatSync(reap).mtimeMs > REAP_STALE_MS) rmSync(reap, { force: true });
    } catch {
      /* released meanwhile */
    }
    return;
  }
  try {
    if (lockHolderGone(lock)) rmSync(lock, { force: true });
  } finally {
    rmSync(reap, { force: true });
  }
}

function acquirePublishLock(dir, name) {
  // One publisher of a name at a time, from reading the current file until its
  // link is verified (#1074 review r1/r2): `wx` creates the lock or fails if
  // another publisher holds it. A lock whose publisher died is removed and the
  // create retried (only one waiter wins it). Lock files are dotfiles — never
  // listed or served as artifacts. Returns release(); exit releases it too.
  const lock = join(dir, `.lock-${name}`);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx' });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (lockHolderGone(lock)) reclaimAbandonedLock(lock);
      if (Date.now() > deadline) throw new Error(`timed out waiting for the publish lock of ${name}`);
      sleepSync(20);
    }
  }
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    try {
      if (readFileSync(lock, 'utf8').trim() === String(process.pid)) rmSync(lock, { force: true });
    } catch {
      /* already gone */
    }
  };
  process.once('exit', release);
  return release;
}

/** `.versions/<name>` as a real directory of this user — created when missing; null when it cannot be trusted. */
function versionsDirOf(dir, name) {
  const base = join(dir, VERSIONS_DIR);
  const mine = join(base, name);
  for (const d of [base, mine]) {
    try {
      mkdirSync(d);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err; // made meanwhile, or something sits there: the trust gate decides
    }
    // Same trust gate as the legacy sweep: never write through a symlink.
    if (!ownedRealDir(d)) return null;
  }
  return mine;
}

/** The kept versions of `name`: [[n, file]] ascending by n. */
function archivedVersions(vdir, name) {
  const ext = extname(name);
  const out = [];
  for (const f of readdirSync(vdir)) {
    if (!f.startsWith('v') || !f.endsWith(ext)) continue;
    const n = f.slice(1, f.length - ext.length);
    if (/^[1-9]\d{0,8}$/.test(n)) out.push([Number(n), f]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

function archivePrevious(dir, name, bytes) {
  // #1074 — publishing over a name keeps what it replaces as the next
  // `.versions/<name>/v<N><ext>`, so the earlier version still opens. Only a
  // regular file is kept (read with O_NOFOLLOW; a symlink sitting there is
  // replaced by the publish, never followed), the same bytes keep nothing.
  // Runs under the name's publish lock (see acquirePublishLock).
  let st;
  try {
    st = lstatSync(join(dir, name));
  } catch {
    return { version: 1 };
  }
  if (!st.isFile()) return { version: 1 };
  const current = readFileNoFollow(join(dir, name));
  const vdir = versionsDirOf(dir, name);
  if (!vdir) return { version: 1, archiveError: `${VERSIONS_DIR}/${name} is not a real directory of this user` };
  const kept = archivedVersions(vdir, name);
  const top = kept.length ? kept[kept.length - 1][0] : 0;
  if (current.equals(bytes)) return { version: top + 1, unchanged: true };
  let n = top + 1;
  while (!installFileIfAbsent(vdir, `v${n}${extname(name)}`, current)) n++;
  for (const [, f] of archivedVersions(vdir, name).slice(0, -MAX_ARCHIVED_VERSIONS)) {
    rmSync(join(vdir, f), { force: true });
  }
  return { version: n + 1, archived: `${VERSIONS_DIR}/${name}/v${n}${extname(name)}` };
}

function startDaemon(port) {
  const self = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [self, '--daemon', '--port', String(port)], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
}

async function waitForOurs(port, attempts = 30, delayMs = 200) {
  for (let i = 0; i < attempts; i++) {
    const probe = await probeHealth(port);
    if (probe.state === 'ours') return probe;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return null;
}

function migrateLegacyArtifacts() {
  // Forward migration: regular files still alive in the legacy root are
  // copied into the durable archive (existing names are never overwritten).
  // Symlinks are skipped — following one would copy arbitrary readable
  // local files into a LAN-served archive. Failures never block publishing,
  // but they are counted and surfaced, not swallowed silently.
  const result = { migrated: 0, errors: [] };
  if (SERVE_ROOT === LEGACY_SERVE_ROOT) return result;
  try {
    if (!existsSync(LEGACY_SERVE_ROOT)) return result;
    if (!ownedRealDir(LEGACY_SERVE_ROOT)) {
      // A symlinked or foreign-owned legacy root in world-writable /tmp is
      // an attack surface, not a migration source — refuse it, loudly.
      result.errors.push(`${LEGACY_SERVE_ROOT}: not a real directory owned by this user — sweep refused`);
      return result;
    }
    mkdirSync(SERVE_ROOT, { recursive: true });
    for (const name of readdirSync(LEGACY_SERVE_ROOT)) {
      if (name.startsWith('.')) continue;
      const src = join(LEGACY_SERVE_ROOT, name);
      try {
        if (!lstatSync(src).isFile()) continue; // lstat: symlinks excluded
        // O_NOFOLLOW read + atomic link-based create-if-absent write: the
        // read can't be redirected through a symlink, and an existing (or
        // concurrently published, fresher) destination is never replaced.
        if (installFileIfAbsent(SERVE_ROOT, name, readFileNoFollow(src))) result.migrated++;
      } catch (err) {
        result.errors.push(`${src}: ${err.message}`);
      }
    }
  } catch (err) {
    result.errors.push(`${LEGACY_SERVE_ROOT}: ${err.message}`);
  }
  return result;
}

function htmlEscape(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function directoryIndex() {
  let entries = [];
  try {
    entries = readdirSync(SERVE_ROOT)
      .filter((f) => !f.startsWith('.'))
      .map((f) => ({ name: f, mtime: statSync(join(SERVE_ROOT, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
  } catch {
    entries = [];
  }
  const rows = entries
    .map(
      (e) =>
        `<li><a href="/${encodeURIComponent(e.name)}">${htmlEscape(e.name)}</a>` +
        ` <small>${new Date(e.mtime).toISOString()}</small></li>`,
    )
    .join('\n');
  return [
    '<!doctype html><meta charset="utf-8"><title>soma html artifacts</title>',
    '<body style="font-family:system-ui;max-width:720px;margin:48px auto;color:#0f172a;background:#fafaf9">',
    '<h1 style="font-size:24px">Published HTML artifacts</h1>',
    `<ul style="line-height:2">${rows || '<li>(none yet)</li>'}</ul>`,
    '</body>',
  ].join('\n');
}

function isLoopback(req) {
  const addr = req.socket?.remoteAddress ?? '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function runDaemon(port) {
  mkdirSync(SERVE_ROOT, { recursive: true });
  const sweep = migrateLegacyArtifacts();
  // Daemons spawned by publish run with stdio ignored, but a directly-run
  // daemon still surfaces sweep failures instead of losing them.
  for (const e of sweep.errors) console.error(`legacy migration failed for ${e}`);
  const rootReal = realpathSync(SERVE_ROOT);
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      const pathname = decodeURIComponent(url.pathname);
      if (pathname === HEALTH_PATH) {
        res.writeHead(200, { 'content-type': 'text/plain' });
        // Line 1 = ownership token. Line 2 advertises the served root — to
        // loopback callers only, so the absolute path (which can embed a
        // username) is not broadcast to the LAN.
        res.end(isLoopback(req) ? `${HEALTH_BODY}\nroot=${SERVE_ROOT}` : HEALTH_BODY);
        return;
      }
      if (pathname === '/' || pathname === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(directoryIndex());
        return;
      }
      const target = resolve(rootReal, '.' + pathname);
      // Path-traversal guard, pass 1: the lexically resolved target must stay
      // inside the serve root (catches ../ tricks).
      if (target !== rootReal && !target.startsWith(rootReal + sep)) {
        res.writeHead(403).end('forbidden');
        return;
      }
      if (!existsSync(target)) {
        res.writeHead(404).end('not found');
        return;
      }
      // Pass 2: follow symlinks and re-check containment — a symlink inside
      // the root pointing at /Users/…/.ssh/id_rsa must not be served.
      const targetReal = realpathSync(target);
      if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) {
        res.writeHead(403).end('forbidden');
        return;
      }
      if (!statSync(targetReal).isFile()) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, {
        'content-type': MIME[extname(targetReal).toLowerCase()] ?? 'application/octet-stream',
        'cache-control': 'no-cache',
      });
      res.end(readFileSync(targetReal));
    } catch (err) {
      res.writeHead(500).end(`error: ${err.message}`);
    }
  });
  server.on('error', (err) => {
    // EADDRINUSE on a daemon means we lost a spawn race — exit quietly;
    // the winner serves the same root, so the client's health re-probe succeeds.
    process.exit(err.code === 'EADDRINUSE' ? 0 : 2);
  });
  server.listen(port, BIND_ADDR);
}

async function adoptDaemon(port, probe, artifactBytes, name) {
  // Try to make an existing 'ours' daemon serve this artifact, returning
  // { port, note? } only after the served bytes are VERIFIED — otherwise null.
  const daemonRoot = probe.root; // undefined = pre-root-advertising daemon
  if (daemonRoot === SERVE_ROOT) {
    return (await verifyServed(port, name, artifactBytes)) ? { port } : null;
  }
  // Different (or unknown) root: drop a compat copy where we believe the
  // daemon looks, then verify. The legacy default is only a guess — an old
  // daemon may have been started with a custom SOMA_HTML_SERVE_ROOT — which
  // is exactly why the verified byte-compare, not the copy, is the success
  // signal (a stale same-name file answering 200 must not pass).
  const guess = daemonRoot ?? LEGACY_SERVE_ROOT;
  try {
    if (!existsSync(guess)) mkdirSync(guess, { recursive: true });
    // Same trust gate as migration: never write through a symlinked or
    // foreign-owned directory in a world-writable namespace.
    if (ownedRealDir(guess)) writeFileReplacing(guess, name, artifactBytes);
  } catch {
    // fall through to verification, which will fail and reject this daemon
  }
  if (await verifyServed(port, name, artifactBytes)) {
    return {
      port,
      note: `daemon on port ${port} serves ${daemonRoot ?? `an older root (compat copy placed in ${guess})`}; artifact archived in ${SERVE_ROOT}, which takes over when that daemon restarts`,
    };
  }
  return null;
}

async function publish(file, explicitPort) {
  if (!file) {
    console.error('--file is required');
    process.exit(1);
  }
  const abs = isAbsolute(file) ? file : resolve(process.cwd(), file);
  if (!existsSync(abs)) {
    console.error(`file not found: ${abs}`);
    process.exit(1);
  }
  mkdirSync(SERVE_ROOT, { recursive: true });
  const migration = migrateLegacyArtifacts();
  for (const e of migration.errors) console.error(`legacy migration failed for ${e}`);
  const name = basename(abs);
  const artifactBytes = readFileSync(abs);
  // Read, archive, replace and verify as one step per name: two publishers of a name lose no revision, and
  // each verifies its own bytes (the lock is released after the link is checked, or on exit).
  const release = acquirePublishLock(SERVE_ROOT, name);
  const kept = archivePrevious(SERVE_ROOT, name, artifactBytes);
  if (kept.archiveError) {
    // Never replace what could not be kept (#1074 review r2): the published version stays as it is.
    console.error(`publish refused: the previous version of ${name} could not be kept (${kept.archiveError})`);
    process.exit(2);
  }
  writeFileReplacing(SERVE_ROOT, name, artifactBytes);

  let chosen = null;
  const ports = explicitPort ? [explicitPort] : [];
  if (!explicitPort) {
    for (let p = BASE_PORT; p < BASE_PORT + PORT_SCAN_RANGE; p++) ports.push(p);
  }
  for (const port of ports) {
    const probe = await probeHealth(port);
    if (probe.state === 'ours') {
      chosen = await adoptDaemon(port, probe, artifactBytes, name);
      if (chosen) break;
      // Unusable 'ours' daemon (e.g. old daemon on an unknown custom root):
      // with an explicit port we must fail loudly below; when scanning we
      // move on and start a fresh daemon on the next free port.
      continue;
    }
    if (probe.state === 'free') {
      startDaemon(port);
      const started = await waitForOurs(port);
      if (started && (await verifyServed(port, name, artifactBytes))) {
        chosen = { port };
        break;
      }
      // Lost the race or daemon died — try the next port instead of looping here.
    }
    // 'foreign': some other process owns this port; never serve through it.
  }

  if (!chosen) {
    console.error(
      explicitPort
        ? `no usable soma-html-serve daemon on port ${explicitPort} (occupied by a foreign process, or serving a root this artifact could not be verified on)`
        : `could not start or find a soma-html-serve daemon (ports ${BASE_PORT}-${BASE_PORT + PORT_SCAN_RANGE - 1})`,
    );
    process.exit(2);
  }
  release();

  const encoded = encodeURIComponent(name);
  console.log(
    JSON.stringify(
      {
        url: `http://${lanIp()}:${chosen.port}/${encoded}`,
        localUrl: `http://localhost:${chosen.port}/${encoded}`,
        port: chosen.port,
        file: join(SERVE_ROOT, name),
        version: kept.version,
        ...(kept.archived ? { archived: kept.archived } : {}),
        ...(kept.unchanged ? { unchanged: true } : {}),
        ...(chosen.note ? { note: chosen.note } : {}),
        ...(migration.migrated ? { migrated: migration.migrated } : {}),
        ...(migration.errors.length ? { migrationErrors: migration.errors.length } : {}),
      },
      null,
      2,
    ),
  );
}

const args = parseArgs(process.argv);
if (args.daemon) {
  if (!args.port) {
    console.error('--daemon requires --port');
    process.exit(1);
  }
  runDaemon(args.port);
} else {
  publish(args.file, args.port).catch((err) => {
    // Keep the documented 0/1/2 exit-code contract even for unexpected
    // throws (EACCES on copy, EROFS on mkdir, …) instead of an unhandled
    // rejection stack.
    console.error(`publish failed: ${err.message}`);
    process.exit(2);
  });
}
