#!/usr/bin/env node
/**
 * deploy-qa ledger — which deployed issues each environment still owes QA (see ../SKILL.md "Ledger").
 *
 *   node ledger.mjs ingest  --ledger <f> --env <name> --run <id> --head <sha>
 *                           --state complete|incomplete|rolled-back --keys '[{"key":"PROJ-12","mergeShas":["o/r:sha"]}]'
 *   node ledger.mjs record  --ledger <f> --env <name> --key <K> --merge-set '["o/r:sha"]'
 *                           --outcome pass|fail|report-only|human-done|partial|blocked|not-run --reason <text>
 *                           [--needs <text>] [--run <id>]
 *   node ledger.mjs targets --ledger <f> --env <name> [--limit N]
 *   node ledger.mjs manual  --ledger <f> --env <name>
 *   node ledger.mjs check   --ledger <f> --env <name> --post '["PROJ-12"]'
 *                           --source '[{"key":"PROJ-12","mergeShas":["o/r:sha"]}]'   (or plain keys: '["PROJ-12"]')
 *
 * One entry per (env, key, mergeSet); mergeSet = the sorted `<owner/repo>:<merge sha>` list of the key's merges.
 * - ingest adds an entry per new (key, mergeSet); the same mergeSet again changes nothing, except that an OPEN entry
 *   takes the deploy state of the latest ingest (complete / incomplete / rolled-back). A closed entry never reopens.
 *   An entry a `complete` ingest adds or promotes supersedes every other open entry of the same key whose mergeSet it
 *   contains: that entry keeps its outcome, leaves the open set, and passes its queue place on. Merge sets that do not
 *   nest both stay open (the caller lists such a key under manual QA). `lastIngestedHead` is recorded per env.
 * - record: pass / fail / report-only / human-done close the entry; partial / blocked / not-run keep it open with one
 *   more automatic attempt (the same --run recording the same outcome again counts once).
 * - targets = open, never auto-attempted entries of a complete deploy, oldest first, split into `run` (≤ limit) and
 *   `next`. manual = every other open entry (attempted but unfinished, deploy not complete, rolled back).
 * - check: every source item is in the ledger, and the post lists exactly the open keys. A source item with merge shas
 *   is satisfied only by an entry of its key whose mergeSet contains every one of them (in any state: open, closed, or
 *   superseded by a larger set); a plain key by any entry of that key (the weaker, key-only check).
 * - Environment names are own properties only: `__proto__`, `constructor` and `prototype` are refused (exit 2).
 *
 * Pure functions are exported (ingest / record / targets / manual / check take and return plain objects); the CLI
 * below loads, applies, and saves. Writes are atomic (temp file + fsync + rename, the previous valid generation kept
 * as `<f>.bak`); a torn live file is read from `.bak`, and both unreadable is an error, never an empty ledger.
 * ingest and record run their load → change → save under `<f>.lock` (a directory, created atomically, holding the
 * owner's pid and time): a second writer waits up to 10 s with a short backoff and then exits 3. A lock is never taken
 * over automatically — two writers that both saw it stale could each remove the other's fresh lock and write from the
 * same generation — so one older than 60 s is reported as abandoned (its path and owner), for a person to remove.
 * deploy-qa ingests outside its lane and QA lock (a run that ends queued must keep its keys), so two runs can write one
 * ledger at once; the lock makes the later one read the earlier one's save.
 * Reads take no lock (the rename makes every read see one whole generation). Test seams, both off by default:
 * DEPLOY_QA_LEDGER_HOLD_MS holds a writer inside the lock; DEPLOY_QA_LEDGER_LOCK_WAIT_MS shortens the wait.
 *
 * Every command prints one JSON line. Exit codes: 0 ok · 1 check found differences · 2 bad input or unreadable ledger ·
 * 3 the ledger's lock stayed held: busy (run the same command again) or abandoned (the message names the lock).
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STATES = ['complete', 'incomplete', 'rolled-back'];
export const TERMINAL = ['pass', 'fail', 'report-only', 'human-done'];
export const OPEN_OUTCOMES = ['partial', 'blocked', 'not-run'];
const STATUSES = ['open', 'closed', 'superseded'];
// Names that resolve to Object's own members instead of a stored environment.
const RESERVED = ['__proto__', 'constructor', 'prototype'];
const STATE_REASON = { incomplete: 'deploy not complete', 'rolled-back': 'rolled back' };
const MERGE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+:[0-9a-f]{7,40}$/;
const SHA = /^[0-9a-f]{7,40}$/;
const TOKEN = /^\S{1,200}$/;

class InputError extends Error {}
class LockBusy extends Error {}
const bad = (msg) => {
  throw new InputError(msg);
};

export function emptyLedger() {
  return { version: 1, envs: {} };
}

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const seenAt = (v) => isObj(v) && typeof v.run === 'string' && typeof v.head === 'string';

/** Every field the state machine reads, so a hand-edited or truncated-but-parseable file falls back to `.bak`. */
function validEntry(x) {
  return (
    isObj(x) &&
    typeof x.key === 'string' &&
    TOKEN.test(x.key) &&
    Array.isArray(x.mergeSet) &&
    x.mergeSet.length > 0 &&
    x.mergeSet.every((m) => typeof m === 'string' && MERGE.test(m)) &&
    STATUSES.includes(x.status) &&
    (x.outcome === null || TERMINAL.includes(x.outcome) || OPEN_OUTCOMES.includes(x.outcome)) &&
    Number.isInteger(x.attempts) &&
    x.attempts >= 0 &&
    STATES.includes(x.deployState) &&
    Number.isFinite(x.order) &&
    seenAt(x.firstSeen) &&
    seenAt(x.lastSeen)
  );
}

function validLedger(v) {
  return (
    isObj(v) &&
    v.version === 1 &&
    isObj(v.envs) &&
    Object.keys(v.envs).every((name) => !RESERVED.includes(name)) &&
    Object.values(v.envs).every(
      (e) => isObj(e) && Number.isInteger(e.nextOrder) && Array.isArray(e.entries) && e.entries.every(validEntry),
    )
  );
}

function mergeSetOf(list, what) {
  if (!Array.isArray(list) || !list.length) bad(`${what} needs at least one <owner/repo>:<merge sha>`);
  for (const m of list) if (typeof m !== 'string' || !MERGE.test(m)) bad(`${what}: not <owner/repo>:<merge sha>: ${JSON.stringify(m)}`);
  return [...new Set(list)].sort();
}
const sameSet = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const contains = (big, small) => small.every((x) => big.includes(x));
const need = (v, name, re = TOKEN) => {
  if (typeof v !== 'string' || !re.test(v)) bad(`--${name} is missing or invalid`);
  return v;
};

/** An environment name that is a stored scope, never an inherited member of Object. */
function envName(env) {
  need(env, 'env');
  if (RESERVED.includes(env)) bad(`--env must not be ${env} (a reserved name)`);
  return env;
}
const envGet = (ledger, env) => (Object.hasOwn(ledger.envs, env) ? ledger.envs[env] : undefined);

function envOf(ledger, env) {
  if (!Object.hasOwn(ledger.envs, env)) ledger.envs[env] = { lastIngestedHead: '', nextOrder: 0, entries: [] };
  return ledger.envs[env];
}

/**
 * A merge set now deployed in full replaces every other open entry of the same key whose merges it contains: that
 * entry keeps its outcome, leaves the open set, and passes its queue place on. Runs when a `complete` ingest adds the
 * entry and when it promotes an open entry to `complete`.
 */
function supersede(e, entry, result) {
  for (const old of e.entries) {
    if (old === entry || old.key !== entry.key || old.status !== 'open' || !contains(entry.mergeSet, old.mergeSet)) continue;
    old.status = 'superseded';
    old.supersededBy = entry.mergeSet;
    entry.order = Math.min(entry.order, old.order);
    result.superseded.push({ key: old.key, mergeSet: old.mergeSet });
  }
}

/** Add or update the entries of one deploy's keys. */
export function ingest(ledger, { env, run, head, state, keys }, now) {
  envName(env);
  need(run, 'run');
  need(head, 'head', SHA);
  if (!STATES.includes(state)) bad(`--state must be one of ${STATES.join(', ')}`);
  if (!Array.isArray(keys)) bad('--keys must be a JSON array of {key, mergeShas}');
  const items = keys.map((k) => {
    if (!k || typeof k !== 'object') bad('--keys: each item is {key, mergeShas}');
    return { key: need(k.key, 'keys key'), mergeSet: mergeSetOf(k.mergeShas, `--keys ${k.key}`) };
  });
  const seen = items.map((i) => i.key);
  const dup = seen.filter((k, i) => seen.indexOf(k) !== i);
  if (dup.length) bad(`--keys: key given twice: ${[...new Set(dup)].join(', ')}`);

  const next = structuredClone(ledger);
  const e = envOf(next, env);
  const result = { env, state, added: [], updated: [], superseded: [], unchanged: 0, lastIngestedHead: head };
  for (const { key, mergeSet } of items) {
    const found = e.entries.find((x) => x.key === key && sameSet(x.mergeSet, mergeSet));
    if (found) {
      if (found.status === 'open' && found.deployState !== state) {
        found.deployState = state;
        result.updated.push({ key, mergeSet, deployState: state });
        if (state === 'complete') supersede(e, found, result);
      } else result.unchanged++;
      if (found.lastSeen.run !== run || found.lastSeen.head !== head) found.lastSeen = { run, head, at: now };
      continue;
    }
    const entry = {
      key,
      mergeSet,
      status: 'open',
      outcome: null,
      reason: '',
      needs: '',
      attempts: 0,
      deployState: state,
      order: e.nextOrder++,
      firstSeen: { run, head, at: now },
      lastSeen: { run, head, at: now },
    };
    if (state === 'complete') supersede(e, entry, result);
    e.entries.push(entry);
    result.added.push({ key, mergeSet });
  }
  e.lastIngestedHead = head;
  return { ledger: next, result };
}

/** Record one automatic QA result (or a person's close-out) for one entry. */
export function record(ledger, { env, key, mergeSet, outcome, reason, needs = '', run = '' }, now) {
  envName(env);
  need(key, 'key');
  const set = mergeSetOf(mergeSet, '--merge-set');
  if (![...TERMINAL, ...OPEN_OUTCOMES].includes(outcome)) bad(`--outcome must be one of ${[...TERMINAL, ...OPEN_OUTCOMES].join(', ')}`);
  if (typeof reason !== 'string' || !reason.trim()) bad('--reason is required');
  const next = structuredClone(ledger);
  const entry = envGet(next, env)?.entries.find((x) => x.key === key && sameSet(x.mergeSet, set));
  if (!entry) bad(`no ledger entry for ${key} with that merge set in ${env} (ingest it first)`);
  const terminal = TERMINAL.includes(outcome);
  if (entry.status === 'closed' && !terminal) bad(`${key} is closed (${entry.outcome}); a new merge set opens a new entry`);
  const repeat = !!run && entry.lastRun === run && entry.outcome === outcome;
  Object.assign(entry, { outcome, reason: reason.trim(), needs: String(needs).trim(), recordedAt: now });
  if (run) entry.lastRun = run;
  if (terminal) {
    if (entry.status === 'open') entry.status = 'closed';
  } else if (!repeat) entry.attempts++;
  return {
    ledger: next,
    result: { env, key, mergeSet: set, status: entry.status, outcome, attempts: entry.attempts },
  };
}

const view = (x) => ({
  key: x.key,
  mergeSet: x.mergeSet,
  reason: (Object.hasOwn(STATE_REASON, x.deployState) && STATE_REASON[x.deployState]) || x.reason || (x.attempts ? '' : "not QA'd yet"),
  needs: x.needs,
  attempts: x.attempts,
  outcome: x.outcome,
  firstSeen: x.firstSeen,
  lastSeen: x.lastSeen,
});
const openOf = (ledger, env) =>
  (envGet(ledger, envName(env))?.entries || []).filter((x) => x.status === 'open').sort((a, b) => a.order - b.order);
const eligible = (x) => x.attempts === 0 && x.deployState === 'complete';

/** Open entries an automatic run may take, oldest first: `run` = the first `limit`, `next` = the rest. */
export function targets(ledger, env, limit) {
  if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) bad('--limit must be a positive integer');
  const all = openOf(ledger, env).filter(eligible).map(view);
  const n = limit === undefined ? all.length : limit;
  return { env, limit: limit === undefined ? null : limit, run: all.slice(0, n), next: all.slice(n) };
}

/** Every open entry that is not an automatic target: for a person to QA. */
export function manual(ledger, env) {
  return { env, manual: openOf(ledger, env).filter((x) => !eligible(x)).map(view) };
}

/** A source item: a plain key (key-only check) or {key, mergeShas} (merge-set check). */
function sourceItem(x) {
  if (typeof x === 'string' && TOKEN.test(x)) return { key: x, mergeSet: null };
  if (isObj(x) && typeof x.key === 'string' && TOKEN.test(x.key)) {
    return { key: x.key, mergeSet: mergeSetOf(x.mergeShas, `--source ${x.key}`) };
  }
  bad('--source must be a JSON array of keys or {key, mergeShas}');
}

/** Every source item in the ledger, and the post's lists = the open keys. */
export function check(ledger, env, source, post) {
  envName(env);
  if (!Array.isArray(source)) bad('--source must be a JSON array of keys or {key, mergeShas}');
  if (!Array.isArray(post) || !post.every((k) => typeof k === 'string' && TOKEN.test(k))) bad('--post must be a JSON array of keys');
  const items = new Map();
  for (const it of source.map(sourceItem)) items.set(it.mergeSet ? `${it.key} ${it.mergeSet.join(',')}` : it.key, it);
  const entries = envGet(ledger, env)?.entries || [];
  const covered = (it) =>
    entries.some((x) => x.key === it.key && (it.mergeSet === null || contains(x.mergeSet, it.mergeSet)));
  const missing = [...items.values()].filter((it) => !covered(it));
  const open = new Set(entries.filter((x) => x.status === 'open').map((x) => x.key));
  const posted = new Set(post);
  const missingFromLedger = [...new Set(missing.map((it) => it.key))].sort();
  const missingMergeSets = missing.filter((it) => it.mergeSet).map((it) => ({ key: it.key, mergeSet: it.mergeSet }));
  const openNotInPost = [...open].filter((k) => !posted.has(k)).sort();
  const postNotOpen = [...posted].filter((k) => !open.has(k)).sort();
  const differences = missing.length + openNotInPost.length + postNotOpen.length;
  return {
    env,
    ok: differences === 0,
    missingFromLedger,
    missingMergeSets,
    openNotInPost,
    postNotOpen,
    line: `ledger check: source ${items.size} · ledger open ${open.size} · post ${posted.size} · differences ${differences}`,
  };
}

// ---- file I/O (CLI only) ----

function readGeneration(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { missing: true };
    return { error: `${e.code || e.name}` };
  }
  try {
    const v = JSON.parse(text);
    return validLedger(v) ? { value: v, text } : { error: 'not a ledger' };
  } catch {
    return { error: 'not valid JSON' };
  }
}

export function loadLedger(path) {
  const live = readGeneration(path);
  if (live.value) return live.value;
  const bak = readGeneration(`${path}.bak`);
  if (live.missing && bak.missing) return emptyLedger();
  if (bak.value) {
    process.stderr.write(`ledger: ${path} ${live.missing ? 'is missing' : `is unreadable (${live.error})`}; using ${path}.bak\n`);
    return bak.value;
  }
  bad(`cannot read ${path} (${live.error || 'missing'}) and no usable ${path}.bak`);
}

function writeAtomic(target, text) {
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let fd;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    writeFileSync(fd, text, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, target);
  } catch (e) {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(tmp);
    } catch {
      /* the temp file may not exist */
    }
    bad(`cannot write ${target} (${e.code || e.name})`);
  }
}

export function saveLedger(path, ledger) {
  mkdirSync(dirname(path), { recursive: true });
  const prev = readGeneration(path);
  if (prev.value) writeAtomic(`${path}.bak`, prev.text);
  writeAtomic(path, `${JSON.stringify(ledger, null, 2)}\n`);
}

const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 10_000;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const envMs = (name, max) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.min(v, max) : 0;
};

function lockOwner(lock) {
  try {
    return readFileSync(join(lock, 'owner'), 'utf8').trim();
  } catch {
    return '';
  }
}

/** Why the lock is still held, for exit 3: busy, or abandoned (older than LOCK_STALE_MS) with its owner. */
function lockHeld(lock) {
  const owner = lockOwner(lock);
  let mtime = null;
  try {
    mtime = statSync(lock).mtimeMs;
  } catch {
    /* released at the last moment: still report it, the caller runs again */
  }
  const pid = owner.match(/\bpid (\d+)/)?.[1] || 'unknown';
  const since = owner.match(/\bsince (\S+)/)?.[1] || (mtime === null ? 'unknown' : new Date(mtime).toISOString());
  if (mtime !== null && Date.now() - mtime > LOCK_STALE_MS) {
    return `${lock} looks abandoned (pid ${pid}, since ${since}); if no ledger command is running, remove that directory and run the same command again`;
  }
  return `${lock} is held by another ledger command (pid ${pid}, since ${since}); run the same command again`;
}

/**
 * Run `fn` holding `<path>.lock`. mkdir is the atomic test-and-set; the owner file names who holds it. A held lock is
 * waited on, never taken over (a takeover cannot be made atomic); still held at the deadline → LockBusy, which says
 * whether it looks abandoned. The lock is released in `finally`, and only while it still holds this writer's token.
 */
function withLock(path, fn) {
  const lock = `${path}.lock`;
  mkdirSync(dirname(path), { recursive: true });
  const token = `pid ${process.pid} since ${new Date().toISOString()} token ${randomBytes(4).toString('hex')}`;
  const deadline = Date.now() + (envMs('DEPLOY_QA_LEDGER_LOCK_WAIT_MS', LOCK_WAIT_MS) || LOCK_WAIT_MS);
  let delay = 20;
  for (;;) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, 'owner'), token);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') bad(`cannot lock ${path} (${e.code || e.name})`);
    }
    if (Date.now() >= deadline) throw new LockBusy(lockHeld(lock));
    sleep(delay);
    delay = Math.min(delay * 2, 200);
  }
  try {
    return fn();
  } finally {
    if (lockOwner(lock) === token) rmSync(lock, { recursive: true, force: true });
  }
}

const OPTIONS = {
  ingest: { required: ['ledger', 'env', 'run', 'head', 'state', 'keys'], optional: [] },
  record: { required: ['ledger', 'env', 'key', 'merge-set', 'outcome', 'reason'], optional: ['needs', 'run'] },
  targets: { required: ['ledger', 'env'], optional: ['limit'] },
  manual: { required: ['ledger', 'env'], optional: [] },
  check: { required: ['ledger', 'env', 'source', 'post'], optional: [] },
};

function parse(argv) {
  const [cmd, ...rest] = argv;
  const spec = Object.hasOwn(OPTIONS, cmd) ? OPTIONS[cmd] : undefined;
  if (!spec) bad(`usage: ledger.mjs ${Object.keys(OPTIONS).join('|')} --ledger <file> --env <name> …`);
  const out = {};
  for (let i = 0; i < rest.length; i++) {
    const name = rest[i].startsWith('--') ? rest[i].slice(2) : '';
    if (![...spec.required, ...spec.optional].includes(name)) bad(`unknown argument for ${cmd}: ${rest[i]}`);
    if (i + 1 >= rest.length) bad(`--${name} needs a value`);
    if (Object.hasOwn(out, name)) bad(`--${name} given twice`);
    out[name] = rest[++i];
  }
  const missing = spec.required.filter((n) => !Object.hasOwn(out, n));
  if (missing.length) bad(`${cmd} needs ${missing.map((n) => `--${n}`).join(' ')}`);
  return { cmd, o: out };
}

function json(text, name) {
  try {
    return JSON.parse(text);
  } catch {
    bad(`--${name} is not valid JSON`);
  }
}

function main(argv) {
  const { cmd, o } = parse(argv);
  envName(o.env);
  const now = new Date().toISOString();
  if (cmd === 'ingest' || cmd === 'record') {
    const input = cmd === 'ingest' ? { ...o, keys: json(o.keys, 'keys') } : { ...o, mergeSet: json(o['merge-set'], 'merge-set') };
    const apply = cmd === 'ingest' ? ingest : record;
    const result = withLock(o.ledger, () => {
      const loaded = loadLedger(o.ledger);
      const hold = envMs('DEPLOY_QA_LEDGER_HOLD_MS', LOCK_WAIT_MS);
      if (hold) sleep(hold);
      const done = apply(loaded, input, now);
      saveLedger(o.ledger, done.ledger);
      return done.result;
    });
    return { out: result, code: 0 };
  }
  const ledger = loadLedger(o.ledger);
  if (cmd === 'targets') {
    const limit = o.limit === undefined ? undefined : /^\d+$/.test(o.limit) ? Number(o.limit) : Number.NaN;
    return { out: targets(ledger, o.env, limit), code: 0 };
  }
  if (cmd === 'manual') return { out: manual(ledger, o.env), code: 0 };
  const r = check(ledger, o.env, json(o.source, 'source'), json(o.post, 'post'));
  return { out: r, code: r.ok ? 0 : 1 };
}

function isMain() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    const { out, code } = main(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(out)}\n`);
    process.exitCode = code;
  } catch (e) {
    if (!(e instanceof InputError) && !(e instanceof LockBusy)) throw e;
    process.stderr.write(`ledger: ${e.message}\n`);
    process.exitCode = e instanceof LockBusy ? 3 : 2;
  }
}
