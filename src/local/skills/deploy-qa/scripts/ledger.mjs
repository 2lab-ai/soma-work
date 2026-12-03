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
 *   node ledger.mjs check   --ledger <f> --env <name> --source '["PROJ-12"]' --post '["PROJ-12"]'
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
 * - check: every source key has an entry, and the post lists exactly the open keys.
 *
 * Pure functions are exported (ingest / record / targets / manual / check take and return plain objects); the CLI
 * below loads, applies, and saves. Writes are atomic (temp file + fsync + rename, the previous valid generation kept
 * as `<f>.bak`); a torn live file is read from `.bak`, and both unreadable is an error, never an empty ledger.
 * No file lock: each command is one short read-modify-write, and deploy-qa ingests outside its lane and lock (a run
 * that ends queued must keep its keys), so two runs can write at nearly the same moment. A lost write can only drop a
 * change: it shows up as a `check` difference (a source key missing, which the run ingests again) or as one more
 * automatic attempt, never as a key silently closed.
 *
 * Every command prints one JSON line. Exit codes: 0 ok · 1 check found differences · 2 bad input or unreadable ledger.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STATES = ['complete', 'incomplete', 'rolled-back'];
export const TERMINAL = ['pass', 'fail', 'report-only', 'human-done'];
export const OPEN_OUTCOMES = ['partial', 'blocked', 'not-run'];
const STATE_REASON = { incomplete: 'deploy not complete', 'rolled-back': 'rolled back' };
const MERGE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+:[0-9a-f]{7,40}$/;
const SHA = /^[0-9a-f]{7,40}$/;
const TOKEN = /^\S{1,200}$/;

class InputError extends Error {}
const bad = (msg) => {
  throw new InputError(msg);
};

export function emptyLedger() {
  return { version: 1, envs: {} };
}

function validLedger(v) {
  return (
    !!v &&
    typeof v === 'object' &&
    v.version === 1 &&
    !!v.envs &&
    typeof v.envs === 'object' &&
    !Array.isArray(v.envs) &&
    Object.values(v.envs).every((e) => e && Array.isArray(e.entries))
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

function envOf(ledger, env) {
  if (!ledger.envs[env]) ledger.envs[env] = { lastIngestedHead: '', nextOrder: 0, entries: [] };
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
  need(env, 'env');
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
  need(env, 'env');
  need(key, 'key');
  const set = mergeSetOf(mergeSet, '--merge-set');
  if (![...TERMINAL, ...OPEN_OUTCOMES].includes(outcome)) bad(`--outcome must be one of ${[...TERMINAL, ...OPEN_OUTCOMES].join(', ')}`);
  if (typeof reason !== 'string' || !reason.trim()) bad('--reason is required');
  const next = structuredClone(ledger);
  const entry = next.envs[env]?.entries.find((x) => x.key === key && sameSet(x.mergeSet, set));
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
  reason: STATE_REASON[x.deployState] || x.reason || (x.attempts ? '' : 'not QA\'d yet'),
  needs: x.needs,
  attempts: x.attempts,
  outcome: x.outcome,
  firstSeen: x.firstSeen,
  lastSeen: x.lastSeen,
});
const openOf = (ledger, env) =>
  (ledger.envs[env]?.entries || []).filter((x) => x.status === 'open').sort((a, b) => a.order - b.order);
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

/** Source keys all in the ledger, and the post's lists = the open keys. */
export function check(ledger, env, source, post) {
  for (const [name, v] of [
    ['source', source],
    ['post', post],
  ]) {
    if (!Array.isArray(v) || !v.every((k) => typeof k === 'string' && TOKEN.test(k))) bad(`--${name} must be a JSON array of keys`);
  }
  const entries = ledger.envs[env]?.entries || [];
  const known = new Set(entries.map((x) => x.key));
  const open = new Set(entries.filter((x) => x.status === 'open').map((x) => x.key));
  const posted = new Set(post);
  const missingFromLedger = [...new Set(source)].filter((k) => !known.has(k)).sort();
  const openNotInPost = [...open].filter((k) => !posted.has(k)).sort();
  const postNotOpen = [...posted].filter((k) => !open.has(k)).sort();
  const differences = missingFromLedger.length + openNotInPost.length + postNotOpen.length;
  return {
    env,
    ok: differences === 0,
    missingFromLedger,
    openNotInPost,
    postNotOpen,
    line: `ledger check: source ${new Set(source).size} · ledger open ${open.size} · post ${posted.size} · differences ${differences}`,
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

const OPTIONS = {
  ingest: { required: ['ledger', 'env', 'run', 'head', 'state', 'keys'], optional: [] },
  record: { required: ['ledger', 'env', 'key', 'merge-set', 'outcome', 'reason'], optional: ['needs', 'run'] },
  targets: { required: ['ledger', 'env'], optional: ['limit'] },
  manual: { required: ['ledger', 'env'], optional: [] },
  check: { required: ['ledger', 'env', 'source', 'post'], optional: [] },
};

function parse(argv) {
  const [cmd, ...rest] = argv;
  const spec = OPTIONS[cmd];
  if (!spec) bad(`usage: ledger.mjs ${Object.keys(OPTIONS).join('|')} --ledger <file> --env <name> …`);
  const out = {};
  for (let i = 0; i < rest.length; i++) {
    const name = rest[i].startsWith('--') ? rest[i].slice(2) : '';
    if (![...spec.required, ...spec.optional].includes(name)) bad(`unknown argument for ${cmd}: ${rest[i]}`);
    if (i + 1 >= rest.length) bad(`--${name} needs a value`);
    if (name in out) bad(`--${name} given twice`);
    out[name] = rest[++i];
  }
  const missing = spec.required.filter((n) => !(n in out));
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
  need(o.env, 'env');
  const now = new Date().toISOString();
  if (cmd === 'ingest' || cmd === 'record') {
    const input = cmd === 'ingest' ? { ...o, keys: json(o.keys, 'keys') } : { ...o, mergeSet: json(o['merge-set'], 'merge-set') };
    const { ledger, result } = (cmd === 'ingest' ? ingest : record)(loadLedger(o.ledger), input, now);
    saveLedger(o.ledger, ledger);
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
    if (!(e instanceof InputError)) throw e;
    process.stderr.write(`ledger: ${e.message}\n`);
    process.exitCode = 2;
  }
}
