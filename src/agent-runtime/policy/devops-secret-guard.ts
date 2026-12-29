/**
 * Devops-secret checks (.prd/16-devops-tools-architecture.md §1, §2): stored GitHub and keychain
 * credentials, and the devops broker's root-owned code and broker-owned data.
 *
 * Each check returns a short reason, or null. `evaluateToolPolicy` picks the check and its
 * arguments per tool (`checkDevopsSecretForTool`) and denies on any reason, in every permission
 * mode and for admins too. Lexical only, like the sensitive-path checks. Defense in depth: the real
 * boundary is the broker's separate OS user, not these checks.
 *
 * Also the secret store (`SECRETS_DIR`) and the approval records (.prd/25-env-access-architecture.md
 * §1, §2): no model reaches the store with any tool, and no model handles an approval or grant
 * record with a file tool. For sandboxed Bash the OS `denyRead`/`denyWrite` of the same paths
 * (`build-stream-options.ts`) is the boundary; these checks are the boundary for the native tools.
 * The file system facts the checks read (where a path lands through links, the home directory) come from a
 * `PathFactsHost` — this host's by default, a remote node's for a card placed there (#1534, D7: the node answers the
 * facts, this code judges them).
 *
 * On a node card (review round 1 of #1564) two more things: the node agent's own home — its key, its settings — is
 * closed to every tool but for the folders a turn still reaches there, read only (the plugin copies, the CLI's folder,
 * the git helper; the node names them), and a relative spelling is judged where it lands from the card's folder (`cwd`,
 * the node's) rather than left to the CLI's rules. A card on this host has neither (no node agent; `cwd` not given):
 * what it is judged by is unchanged.
 */

import * as fs from 'node:fs';
import { posix as posixPath } from 'node:path';
import { PROJECT_VAULT_DIRNAME } from '@soma/process-shared/projects/memory.js';
import { DATA_DIR, SECRETS_DIR } from '../../env-paths';
import { localPathFacts, NODE_AGENT_HOME_REASON, type PathFactsHost, PathFactsUnknown } from './path-facts';

/** Root-owned code and broker-owned data of the devops broker (.prd/16-devops-tools-architecture.md §2, §8). */
const DEVOPS_BROKER_ROOTS = ['/usr/local/var/soma-devops', '/usr/local/libexec/soma-devops'];

const BROKER_PATH_REASON = 'devops broker path';

/**
 * A broker root not continued by another name character (so `soma-devops-other` is not one); the
 * leading `/` is optional to catch relative spellings. Case-insensitive: the default macOS volume is.
 */
const DEVOPS_BROKER_PATH_RE = new RegExp(
  `(?:${DEVOPS_BROKER_ROOTS.map((root) => root.slice(1)).join('|')})(?![\\w.-])`,
  'i',
);

const KEYCHAIN_SECRET_SUBCOMMANDS = ['find-generic-password', 'find-internet-password', 'dump-keychain', 'export'];

function isBrokerPath(p: string): boolean {
  return p !== '' && DEVOPS_BROKER_PATH_RE.test(posixPath.normalize(p));
}

const SECRET_STORE_REASON = 'secret store path';
const APPROVAL_RECORD_REASON = 'approval record';

/**
 * `DATA_DIR/<this>`: where the CLI's `apiKeyHelper` reads each local turn's llmux key (#1581,
 * `src/auth/llmux-key-helper.ts` — same name, pinned by `tool-policy-secret-store.test.ts`). It holds every
 * tenant's key for up to a week, so it is kept like the secret store: a sandboxed shell cannot read `DATA_DIR`
 * at all, and these checks hold for a shell with the sandbox off (admins on hosts that allow it).
 */
const LLMUX_KEY_HELPER_DIRNAME = 'llmux-key-helper';

/** The folders of `DATA_DIR` no model reaches: the llmux key helper's, and everyone's projects with their memory. */
const PROTECTED_DATA_DIRNAMES: readonly string[] = [LLMUX_KEY_HELPER_DIRNAME, PROJECT_VAULT_DIRNAME];

/**
 * `DATA_DIR/<these>`, kept the same way: every tenant's llmux key in plaintext (`src/auth/llmux-tenant-keys.ts`), and
 * the llmux address with the key the bot calls it with (`src/auth/auth-runtime.ts`) — for a remote llmux an admin's.
 */
const LLMUX_KEY_FILES: readonly string[] = ['llmux-tenant-keys.json', 'auth-runtime.json'];

/**
 * What the copies of the key files are named, less their last part: the `.bak`, and `.<file>.tmp-…` while one is saved
 * (`@soma/common/atomic-write`; an older build wrote `<file>.tmp-<pid>`). They hold the same keys.
 */
function keyFileCopies(dataDir: string): string[] {
  return LLMUX_KEY_FILES.flatMap((name) => [name, `.${name}`]).map((name) => posixPath.join(dataDir, name));
}

/**
 * The places no model reaches with any tool: the secret store, the llmux key helper folder, the files with llmux keys
 * and the project vault (a project task reads its own project through the `PROJECT_MEMORY` command only).
 */
function protectedStores(secretsDir: string = SECRETS_DIR, dataDir: string = DATA_DIR): string[] {
  return [
    secretsDir,
    ...PROTECTED_DATA_DIRNAMES.map((name) => posixPath.join(dataDir, name)),
    ...LLMUX_KEY_FILES.map((name) => posixPath.join(dataDir, name)),
  ];
}

/**
 * Bash that reaches a folder named like one of {@link PROTECTED_DATA_DIRNAMES} by a RELATIVE name — descends into it
 * (`cd <data> && cat llmux-key-helper/x`) or changes into it (`cd llmux-key-helper`) — what the path checks cannot
 * resolve, since they do not follow `cd`. Absolute paths are left to the path checks (an unrelated
 * `/tmp/x/llmux-key-helper/` is not it); the name as a whole path segment only, so the source module
 * (`llmux-key-helper.ts`) and a grep for the name pass. Lexical like the rest of this tier; the OS sandbox stays the
 * boundary.
 */
function reachesProtectedFolderRelatively(unquoted: string): boolean {
  const words = unquoted.split(/[\s;&|()`<>]+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    for (const piece of words[i].split(/[=:,@]/)) {
      if (piece === '' || piece.startsWith('/') || piece.startsWith('~') || piece.startsWith('$')) continue;
      const segments = piece.split('/');
      const at = segments.findIndex((segment) => PROTECTED_DATA_DIRNAMES.includes(segment.toLowerCase()));
      if (at === -1) continue;
      // Into it (`llmux-key-helper/x`, `llmux-key-helper/`), or `cd` to it.
      if (at < segments.length - 1 || words[i - 1] === 'cd') return true;
    }
  }
  return false;
}

/**
 * Bash that names a file with llmux keys by its name (`cd <data> && cat llmux-tenant-keys.json`), its `.bak` or a
 * temp copy (`.<file>.tmp-…`) included — again what the path checks cannot resolve after a `cd`. A grep for the literal
 * name is refused too; `llmux-tenant-keys[.]json` gets past it for source work.
 */
const LLMUX_KEY_FILE_NAME_RE = new RegExp(
  `(?:^|[^\\w.-])\\.?(?:${LLMUX_KEY_FILES.map((name) => name.replace('.', '\\.')).join('|')})(?![\\w-])`,
  'i',
);

/** The approval and grant records in `DATA_DIR` that only the bot's buttons and dashboard write. */
const APPROVAL_RECORD_FILES: readonly string[] = [
  'env-skill-grants.json',
  'mcp-tool-grants.json',
  'skill-perm-requests.json',
  'admin-requests.json',
  'cron-run-requests.json',
  'instruction-approvals.json',
  // The secret store's audit ledger (secret-access WU1, #1337): only the dashboard's secret routes append to it.
  'secret-audit.jsonl',
  // Remote execution nodes (#1529): the node registry (who owns which key), the registration tokens and their audit
  // ledger — only the node routes and `agent install` write them (src/remote-node/).
  'remote-nodes.json',
  'remote-node-tokens.json',
  'remote-node-audit.jsonl',
  // Node turns' git token ledger (#1531): live entries hold the token value the revoke call needs — no model reads or
  // writes it; only the git credentials (src/remote-node/git-credentials.ts) do.
  'remote-node-git-tokens.json',
];

/**
 * Per-owner grants: `DATA_DIR/<owner>/skill-grants.json` (`user-skill-grants-store.ts`).
 * Note: these checks read the filesystem (`realpath`), so the step-1b decision depends on what
 * exists — `evaluateToolPolicy` is pure in its inputs apart from this guard.
 */
const PER_OWNER_APPROVAL_RECORD = 'skill-grants.json';

/**
 * `name` is `record` or a sibling the stores keep beside it: the `.bak` a damaged live file falls
 * back to (`readJsonWithBackup`), so a forged backup is a forged record, and the temp files.
 */
function isRecordName(name: string, record: string): boolean {
  return name === record || name.startsWith(`${record}.`);
}

/**
 * The approval records of `dataDir` every model sandbox write-denies, each with the `.bak` it falls
 * back to: the fixed files, and the per-owner grants of every owner directory that exists when the
 * session starts. A file need not exist to be denied — creating one is the forgery. (Temp files
 * have names no model can guess, opened exclusively; the CLI deny rules cover them by pattern.)
 */
export function approvalRecordPaths(dataDir: string = DATA_DIR): string[] {
  const withBackup = (record: string) => [record, `${record}.bak`];
  const fixed = APPROVAL_RECORD_FILES.flatMap((file) => withBackup(posixPath.join(dataDir, file)));
  let owners: string[] = [];
  try {
    owners = fs
      .readdirSync(dataDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => withBackup(posixPath.join(dataDir, entry.name, PER_OWNER_APPROVAL_RECORD)));
  } catch {
    // No data directory yet: nothing of it is writable either.
  }
  return [...fixed, ...owners];
}

/**
 * The permission rules every session gets (`settings.permissions.deny`, .prd/25 §1): the CLI checks
 * them after its own path expansion, so they also hold for spellings this lexical guard cannot
 * resolve (a path relative to the session's directory). Read rules cover Grep and Glob, Edit rules
 * Write.
 */
export function secretStoreDenyRules(secretsDir: string = SECRETS_DIR, dataDir: string = DATA_DIR): string[] {
  const rule = (tool: string, p: string) => `${tool}(/${p})`;
  const stores = protectedStores(secretsDir, dataDir).flatMap((store) => rootsOf(store, localPathFacts));
  const records = rootsOf(dataDir, localPathFacts).flatMap((root) => [
    ...APPROVAL_RECORD_FILES.map((file) => posixPath.join(root, file)),
    posixPath.join(root, '*', PER_OWNER_APPROVAL_RECORD),
  ]);
  const fileStores = keyFileCopies(dataDir).flatMap((copy) => rootsOf(copy, localPathFacts));
  return [
    ...stores.flatMap((store) => [
      rule('Read', store),
      rule('Read', `${store}/**`),
      rule('Edit', store),
      rule('Edit', `${store}/**`),
    ]),
    ...fileStores.flatMap((store) => [rule('Read', `${store}.*`), rule('Edit', `${store}.*`)]),
    // `<record>.*`: the `.bak` and the temp files beside each record.
    ...records.flatMap((record) => [
      rule('Read', record),
      rule('Edit', record),
      rule('Read', `${record}.*`),
      rule('Edit', `${record}.*`),
    ]),
  ];
}

/**
 * `p` as written and as the OS resolves it — through its deepest existing ancestor when it does not
 * exist yet (on macOS `/var/…` is `/private/var/…`) — the spellings a root is known by.
 */
function rootsOf(p: string, facts: PathFactsHost): string[] {
  const lexical = posixPath.normalize(p);
  return [...new Set([lexical, landing(lexical, facts)])];
}

/** Longer than any path the OS opens (`PATH_MAX` is 1024 on macOS, 4096 on Linux). */
const MAX_OPENABLE_PATH = 4096;

/**
 * Where the target of a path lands: the deepest existing ancestor through `realpath`, then the
 * missing names. A dangling symbolic link on the way is followed to where it points (a write through
 * it creates its target). Lexical when nothing resolves, or when `p` is too long to open at all.
 */
function landing(p: string, facts: PathFactsHost, depth = 0): string {
  if (p.length > MAX_OPENABLE_PATH) return p;
  const missing: string[] = [];
  let current = p;
  for (;;) {
    const real = facts.realpathLoose(current);
    if (real.ok) return missing.length ? posixPath.join(real.value, ...missing.reverse()) : real.value;
    // Not there: maybe a dangling link, else go up.
    if (depth < 40) {
      const own = facts.lstat(current);
      if (own.ok && own.value.kind === 'symlink') {
        const link = facts.readlink(current);
        if (link.ok) {
          const target = posixPath.resolve(posixPath.dirname(current), link.value);
          return landing(missing.length ? posixPath.join(target, ...[...missing].reverse()) : target, facts, depth + 1);
        }
      }
    }
    const parent = posixPath.dirname(current);
    if (parent === current) return p;
    missing.push(posixPath.basename(current));
    current = parent;
  }
}

function normalizeCase(s: string): string {
  return (s.replace(/\/+$/, '') || '/').toLowerCase();
}

/**
 * Every absolute path a tool may open for `raw`, the way the SDK reads one — trimmed, `~` / `~/` to
 * the home directory, Unicode NFC — each also where it lands through links unless `resolveLinks` is
 * off; lower-cased (macOS volumes are). A relative spelling: joined to `cwd` when it is given (a node card's folder,
 * review round 1 of #1564), else none — {@link relativeHits} checks it instead.
 */
function readingsOf(raw: string, facts: PathFactsHost, resolveLinks = true, cwd?: string): string[] {
  const trimmed = raw.trim();
  const expanded =
    trimmed === '~'
      ? facts.homedir()
      : trimmed.startsWith('~/')
        ? posixPath.join(facts.homedir(), trimmed.slice(2))
        : trimmed;
  const lexicals = new Set<string>();
  for (const candidate of [raw, trimmed, expanded]) {
    for (const form of [candidate, candidate.normalize('NFC')]) {
      if (posixPath.isAbsolute(form)) lexicals.add(posixPath.normalize(form));
      else if (cwd !== undefined && form !== '' && form === form.trim() && !form.startsWith('~')) {
        lexicals.add(posixPath.join(cwd, form));
      }
    }
  }
  const out = new Set<string>();
  for (const lexical of lexicals) {
    out.add(normalizeCase(lexical));
    if (resolveLinks) out.add(normalizeCase(landing(lexical, facts)));
  }
  return [...out];
}

/** The last two names of `p`, lower-cased: how a relative spelling that reaches it must end. */
function tailOf(p: string): string {
  const parts = posixPath.normalize(p).split('/').filter(Boolean);
  return parts.slice(-2).join('/').toLowerCase();
}

function isWithin(p: string, root: string): boolean {
  return p === root || p.startsWith(root === '/' ? '/' : `${root}/`);
}

/**
 * A relative spelling (resolved by the session, which this check cannot see) that climbs with `..`
 * and then names the secret store by its last two names — `../../dev/secrets/x` — or an approval
 * record. Without a climb a relative path stays below the session's directory, and a project's own
 * `dev/secrets/` folder is not the store. The CLI deny rules ({@link secretStoreDenyRules}) hold for
 * the rest.
 */
function relativeHits(raw: string): 'store' | 'record' | null {
  const trimmed = raw.trim().normalize('NFC');
  if (trimmed === '' || posixPath.isAbsolute(trimmed) || trimmed.startsWith('~')) return null;
  const rel = `/${posixPath.normalize(trimmed).toLowerCase().replace(/\/+$/, '')}/`;
  if (!rel.split('/').includes('..')) return null;
  if (protectedStores().some((store) => rel.includes(`/${tailOf(store)}/`))) return 'store';
  const data = posixPath.basename(DATA_DIR).toLowerCase();
  const names = rel.split('/').filter(Boolean);
  const name = names[names.length - 1] ?? '';
  if (names[names.length - 2] === data && APPROVAL_RECORD_FILES.some((file) => isRecordName(name, file))) {
    return 'record';
  }
  return names[names.length - 3] === data && isRecordName(name, PER_OWNER_APPROVAL_RECORD) ? 'record' : null;
}

/** The spellings of the protected stores, lower-cased, resolved now (they may not exist yet). */
function storeRoots(facts: PathFactsHost): string[] {
  return protectedStores()
    .flatMap((store) => rootsOf(store, facts))
    .map(normalizeCase);
}

/**
 * True when `raw` is the secret store or inside it, or — with `scan`, which reaches everything below
 * it — a directory above it.
 */
function isSecretStorePath(
  raw: string,
  scan: boolean,
  facts: PathFactsHost,
  roots: string[] = storeRoots(facts),
  resolveLinks = true,
  cwd?: string,
): boolean {
  if (relativeHits(raw) === 'store') return true;
  // The roots of the key files' copies are resolved only for a path that names one, so a long command's other words cost
  // nothing more.
  let fileStores: string[] | null = null;
  for (const s of readingsOf(raw, facts, resolveLinks, cwd)) {
    for (const root of roots) {
      if (isWithin(s, root) || (scan && isWithin(root, s))) return true;
    }
    if (LLMUX_KEY_FILES.some((name) => s.includes(`${name}.`))) {
      fileStores ??= keyFileCopies(DATA_DIR)
        .flatMap((copy) => rootsOf(copy, facts))
        .map(normalizeCase);
      if (fileStores.some((store) => s.startsWith(`${store}.`))) return true;
    }
  }
  return false;
}

/** `DATA_DIR/<fixed record>` or `DATA_DIR/<owner>/skill-grants.json`, or a sibling of one ({@link isRecordName}). */
function isApprovalRecord(raw: string, facts: PathFactsHost, cwd?: string): boolean {
  if (relativeHits(raw) === 'record') return true;
  const dataRoots = rootsOf(DATA_DIR, facts).map(normalizeCase);
  for (const s of readingsOf(raw, facts, true, cwd)) {
    for (const root of dataRoots) {
      if (s === root || !isWithin(s, root)) continue;
      const parts = s.slice(root === '/' ? 1 : root.length + 1).split('/');
      if (parts.length === 1 && APPROVAL_RECORD_FILES.some((file) => isRecordName(parts[0], file))) return true;
      if (parts.length === 2 && isRecordName(parts[1], PER_OWNER_APPROVAL_RECORD)) return true;
    }
  }
  return false;
}

/** A node agent's home, lower-cased: its spellings and the folders a turn still reaches in it (none on this host). */
interface AgentHomeRoots {
  readonly homes: readonly string[];
  readonly reachable: readonly string[];
}

function agentHomeRoots(facts: PathFactsHost): AgentHomeRoots {
  const agent = facts.agentHome();
  return { homes: agent.home.map(normalizeCase), reachable: agent.reachable.map(normalizeCase) };
}

/**
 * `s` (an absolute reading, lower-cased) is in the agent home — or, with `scan`, a folder above it — and, unless `write`,
 * not in a folder a turn still reaches there.
 */
function hitsAgentHome(s: string, roots: AgentHomeRoots, scan: boolean, write: boolean): boolean {
  for (const home of roots.homes) {
    if (isWithin(s, home)) {
      if (write || !roots.reachable.some((folder) => isWithin(s, folder))) return true;
    } else if (scan && isWithin(home, s)) {
      return true;
    }
  }
  return false;
}

/** `raw` reaches the node agent's home (review round 1 of #1564): as written, from `cwd`, through links. */
function isAgentHomePath(
  raw: string,
  scan: boolean,
  facts: PathFactsHost,
  options: { readonly cwd?: string; readonly write?: boolean; readonly resolveLinks?: boolean } = {},
  roots: AgentHomeRoots = agentHomeRoots(facts),
): boolean {
  if (roots.homes.length === 0) return false;
  return readingsOf(raw, facts, options.resolveLinks ?? true, options.cwd).some((s) =>
    hitsAgentHome(s, roots, scan, options.write === true),
  );
}

/**
 * The agent home named in a shell string, however the rest of it is split: one of its spellings, or — for a home whose
 * own name is a hidden folder's (`.soma-agent`) — that name as a path segment (`cd ~ && cat .soma-agent/…`), each not
 * continued by a name character, and not leading into a folder a turn still reaches.
 */
function namesAgentHome(lower: string, roots: AgentHomeRoots): boolean {
  if (roots.homes.length === 0) return false;
  // The folders a turn reaches, relative to the home they are in (`plugins`, `run/proxy-bin`, …).
  const parts: string[] = [];
  for (const home of roots.homes) {
    for (const folder of roots.reachable) {
      if (folder !== home && isWithin(folder, home)) parts.push(folder.slice(home === '/' ? 1 : home.length + 1));
    }
  }
  const names = new Set<string>(roots.homes);
  for (const home of roots.homes) {
    const name = posixPath.basename(home);
    if (name.startsWith('.') && name.length > 2) names.add(name);
  }
  // Where the rest of a word leads from the home: normalised below a stand-in for it. Bounded (bot review at 75e2a7b9):
  // the rest is read no further than any openable path, and a string naming the home more often than that is refused.
  const anchor = '/0/1/2/3/agent-home';
  const restOfWord = new RegExp(`[^\\s;&|()\`<>'"]{0,${MAX_OPENABLE_PATH}}`, 'y');
  let named = 0;
  for (const name of names) {
    const pattern = new RegExp(`(?:^|[^\\w.-])${escapeRegExp(name)}(?![\\w.-])`, 'g');
    for (const match of lower.matchAll(pattern)) {
      if (++named > MAX_LINK_RESOLVED_WORDS) return true;
      restOfWord.lastIndex = (match.index ?? 0) + match[0].length;
      const rest = restOfWord.exec(lower)?.[0] ?? '';
      // The home itself, or something run into it that is not a path step (`.soma-agent+…`): named.
      if (!rest.startsWith('/')) return true;
      const landed = posixPath.normalize(`${anchor}${rest}`);
      // Climbing out of the home again names something else (the other checks' business).
      if (!isWithin(landed, anchor)) continue;
      const inside = landed.slice(anchor.length + 1);
      if (!parts.some((part) => inside === part || inside.startsWith(`${part}/`))) return true;
    }
  }
  return false;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A protected store named in a string (lower-cased match), not continued by another name character. */
function namesSecretStore(text: string, facts: PathFactsHost): boolean {
  const lower = text.toLowerCase();
  return storeRoots(facts).some((root) => new RegExp(`${escapeRegExp(root)}(?![\\w.-])`).test(lower));
}

/** What separates the words of a shell string. A plain split: linear on any input. */
const SHELL_WORD_SPLIT_RE = /[\s;&|()`<>]+/;

/** What joins a path to an option, a list or a file argument (`--in=/p`, `a:/p`, `curl -d @/p`). */
const SHELL_PIECE_SPLIT_RE = /[=:,@]/;

/**
 * A network URL (`https://host/…`, a git or object-store URL) in an unquoted shell string (whose `//` is collapsed):
 * the host's path, not one the command opens here (review round 1 of #1564 — a PR body's links were read as paths). A
 * `file:` URL is not one. It starts a word (or an option's `=` / `,` value) — inside a path it is part of that path (bot
 * review at 75e2a7b9) — and ends where the shell's word does: at a space, an operator or a redirection (bot review at
 * 282f2e99: `https://x;cat<path` is two words, the second judged).
 */
const NETWORK_URL_RE = /(?<=^|[\s;&|()`<>=,])(?:https?|wss?|ftps?|git|s3|gs):\/{1,2}[^\s/.;&|()`<>][^\s;&|()`<>]*/gi;

/**
 * An unquoted shell string's network URLs taken out (each a word break), and the URLs. A URL that climbs (`/..`) stays
 * a word too: to the shell it is a relative path (`https:` a folder) — on a node card every URL-shaped word is also
 * judged as one ({@link commandReaches}).
 */
function splitNetworkUrls(unquoted: string): { readonly rest: string; readonly urls: readonly string[] } {
  const urls: string[] = [];
  const rest = unquoted.replace(NETWORK_URL_RE, (url) => {
    urls.push(url);
    return /\/\.\.(?:\/|$)/.test(url) ? url : ' ';
  });
  return { rest, urls };
}

/** A word's home prefix as the shell expands it: `~`, `$HOME`, `${HOME}`. */
const HOME_WORD_RE = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/;

/**
 * Path words whose links {@link commandReaches} resolves on this host. Past it the words are read
 * lexically only, so one command cannot cost unbounded file-system calls; the sandbox holds links. Not on a node card
 * (review round 2 of #1564): there every word is resolved — the node is asked about them all at once, and a call that
 * names more than one round carries is refused as a whole (`src/remote-node/workspace-host.ts`).
 */
const MAX_LINK_RESOLVED_WORDS = 64;

/**
 * A path word of an unquoted shell string that reaches the secret store — or (review round 1 of #1564) a node agent's
 * home — the way the OS reads it: the word and its pieces, `{a,b}` expanded, `~` and `$HOME` expanded, `.` and `..`
 * collapsed, through links, any case; on a node card a relative word from the card's folder (`cwd`). A network URL is
 * no absolute path (`//host/…` is not `/host/…`); on a node card it is judged as the relative path the shell would open
 * from the card's folder (a folder named `https:` there is a folder — bot review at 75e2a7b9). A command that changes
 * directory first (`cd <cfg> && cat secrets/x`) or a shell wildcard (`<cfg>/sec*\/x`) is past a lexical check — the
 * sandbox `denyRead` holds there.
 *
 * On a node card (`cwd`) no word is left unresolved or unenumerated (review round 2 of #1564): every word's links are
 * resolved on the node's facts, and a brace pattern too large to enumerate refuses the call as one naming more paths
 * than are checked (`PathFactsUnknown`, over the limit) — the main host's bounds stay as they were.
 */
function commandReaches(unquoted: string, facts: PathFactsHost, cwd?: string): 'store' | 'agent' | null {
  const roots = storeRoots(facts);
  const agent = agentHomeRoots(facts);
  const seen = new Set<string>();
  const seenPieces = new Set<string>();
  const onNode = cwd !== undefined;
  const { rest, urls } = splitNetworkUrls(unquoted);
  if (onNode) {
    for (const url of urls) {
      if (seen.has(url)) continue;
      seen.add(url);
      if (isSecretStorePath(url, false, facts, roots, true, cwd)) return 'store';
      if (isAgentHomePath(url, false, facts, { cwd }, agent)) return 'agent';
    }
  }
  for (const word of rest.split(SHELL_WORD_SPLIT_RE)) {
    if (!word.includes('/')) continue;
    for (const piece of [word, ...word.split(SHELL_PIECE_SPLIT_RE)]) {
      if (!piece.includes('/') || seenPieces.has(piece)) continue;
      seenPieces.add(piece);
      // Too many braces to expand: on this host read as written (the sandbox holds what that misses); on a node card
      // the call is refused — its paths would not all be checked.
      const alternatives = expandBraces(piece);
      if (alternatives === null && onNode) {
        throw new PathFactsUnknown('a brace pattern names more paths than are checked', { overLimit: true });
      }
      for (const alternative of alternatives ?? [piece]) {
        const path = alternative.replace(HOME_WORD_RE, facts.homedir());
        if (seen.has(path)) continue;
        seen.add(path);
        const resolveLinks = onNode || seen.size <= MAX_LINK_RESOLVED_WORDS;
        if (isSecretStorePath(path, false, facts, roots, resolveLinks, cwd)) return 'store';
        if (isAgentHomePath(path, false, facts, { cwd, resolveLinks }, agent)) return 'agent';
      }
    }
  }
  return null;
}

/** The longest name a file system gives one entry (`NAME_MAX`): a longer argument is no file's name. */
const MAX_FILE_NAME = 255;

/**
 * One shell argument piece: single-quoted, double-quoted, or a run of anything but white space, operators and quotes —
 * a backslash keeps the character after it in the run (`\-x`, `a\ b`; review round 4 of #1564).
 */
const SHELL_ARGUMENT_RE = /'([^']*)'|"((?:[^"\\]|\\.)*)"|((?:\\[\s\S]|[^\s;&|()<>`'"\\])+)/g;

/** A redirection operator between two arguments (`<`, `>`, `>>`, `&>`, `>&`, `<<<`, `<>`, `>|` …). */
const REDIRECTION_RE = /&>>?|[<>]&|<<<|<<|<>|>>|>\||[<>]/g;

/** What ends a simple command between two arguments, its redirections taken out: a list or pipe, a subshell, a line. */
const COMMAND_BREAK_RE = /[;&|()`\n]/;

/** A bare piece that ends in a `$` of its own (not `\$`): the `$'…'` / `$"…"` quoting a quoted piece after it opens. */
const QUOTE_DOLLAR_RE = /(?:^|[^\\])(?:\\\\)*\$$/;

/** One argument of a shell string as the shell reads it, and where it stands. */
interface ShellWord {
  text: string;
  /** A redirection's target — a file whatever its first letter. */
  readonly redirect: boolean;
  /** Its place among its simple command's arguments (0: the command's name); a redirection's target has none. */
  readonly place: number;
  /** The last piece was bare and ended in its own `$` (a quoted piece next drops it: `$'-x'` is `-x`). */
  dollar: boolean;
}

/** One argument piece as the shell reads it: quotes taken off, a backslash dropped (a line continuation as a whole). */
function pieceText(match: RegExpMatchArray): string {
  return (
    match[1] ??
    match[2]?.replace(/\\([$`"\\])/g, '$1') ??
    (match[3] ?? '').replace(/\\\n/g, '').replace(/\\([\s\S])/g, '$1')
  );
}

/** A heredoc operator ending the text between two arguments: `<<` (not the here-string `<<<`), then only blanks. */
const HEREDOC_OPERATOR_RE = /(?<!<)<<([ \t]*)$/;

/** A heredoc opened on the line being read: the line that ends its body, and whether its lines lose leading tabs. */
interface OpenHeredoc {
  readonly delimiter: string;
  readonly tabs: boolean;
}

/** Where the text after `open`'s bodies starts (each body ends at its delimiter's line); undefined when one never ends. */
function afterHeredocBodies(command: string, at: number, open: readonly OpenHeredoc[]): number | undefined {
  let cursor = at;
  for (const { delimiter, tabs } of open) {
    for (;;) {
      if (cursor >= command.length) return undefined;
      const newline = command.indexOf('\n', cursor);
      const line = command.slice(cursor, newline === -1 ? command.length : newline);
      cursor = newline === -1 ? command.length : newline + 1;
      if ((tabs ? line.replace(/^\t+/, '') : line) === delimiter) break;
    }
  }
  return cursor;
}

/**
 * Review round 5 of #1564 (astra P1) — `command` with each heredoc's body left out, a heredoc being a real operator
 * only: `<<` / `<<-` between two arguments as the shell tokenizes them — not inside quotes (`echo "<<EOF"` prints it), not
 * after a backslash, not in a comment, not in `((…))` arithmetic (a shift) — with its delimiter word on the same line
 * (quotes and backslashes taken off) and a line that ends the body. When any of that cannot be told, nothing more is
 * left out: the lines are checked as commands.
 */
function withoutHeredocBodies(command: string): string {
  const re = new RegExp(SHELL_ARGUMENT_RE.source, 'g');
  const open: OpenHeredoc[] = [];
  let kept = '';
  let from = 0;
  let end = 0;
  let arithmetic = 0;
  /** The delimiter word being read after an operator (pieces joined), and whether that operator is `<<-`. */
  let reading: { text: string; tabs: boolean } | undefined;
  for (;;) {
    re.lastIndex = end;
    const match = re.exec(command);
    const start = match ? match.index : command.length;
    const gap = command.slice(end, start);
    if (reading && (gap !== '' || !match)) {
      // `<<- EOF`: the dash was the operator's, the word comes after the blanks.
      const dashOnly = reading.tabs && reading.text === '' && match && /^[ \t]+$/.test(gap);
      if (!dashOnly) {
        if (reading.text !== '') open.push({ delimiter: reading.text, tabs: reading.tabs });
        reading = undefined;
      }
    }
    const newline = gap.indexOf('\n');
    if (newline !== -1 && open.length > 0) {
      const bodyStart = end + newline + 1;
      const after = afterHeredocBodies(command, bodyStart, open);
      if (after === undefined) break;
      kept += command.slice(from, bodyStart);
      from = after;
      end = after;
      open.length = 0;
      continue;
    }
    if (!match) break;
    for (const paren of gap.matchAll(/\(\(|\)\)/g)) {
      arithmetic = paren[0] === '((' ? arithmetic + 1 : Math.max(0, arithmetic - 1);
    }
    const operator = gap !== '' && arithmetic === 0 ? HEREDOC_OPERATOR_RE.exec(gap) : null;
    const bare = match[3];
    if (!operator && !reading && (gap !== '' || start === 0) && bare?.startsWith('#')) {
      // A comment: nothing in it is an operator, to the end of its line.
      const lineEnd = command.indexOf('\n', start);
      end = lineEnd === -1 ? command.length : lineEnd;
      continue;
    }
    let piece = pieceText(match);
    if (operator) {
      const tabs = operator[1] === '' && bare?.startsWith('-') === true;
      if (tabs) piece = piece.slice(1);
      reading = { text: '', tabs };
    }
    if (reading) reading.text += piece;
    end = start + match[0].length;
  }
  return kept + command.slice(from);
}

/** The arguments of a shell string (a heredoc's body left out): its pieces joined as the shell joins them, unquoted. */
function shellWords(text: string): ShellWord[] {
  const words: ShellWord[] = [];
  let current: ShellWord | undefined;
  let place = 0;
  let end = 0;
  for (const match of text.matchAll(SHELL_ARGUMENT_RE)) {
    const gap = text.slice(end, match.index);
    end = (match.index ?? 0) + match[0].length;
    const bare = match[3];
    const quoted = bare === undefined;
    const piece = pieceText(match);
    if (current !== undefined && gap === '') {
      if (quoted && current.dollar) current.text = current.text.slice(0, -1);
      current.text += piece;
      current.dollar = !quoted && QUOTE_DOLLAR_RE.test(bare);
      continue;
    }
    // Between this argument and the one before: a redirection (this is its target), or the end of a command (this
    // starts the next one — that wins: `<(` opens a command).
    const rest = gap.replace(REDIRECTION_RE, '');
    const breaks = COMMAND_BREAK_RE.test(rest);
    if (breaks) place = 0;
    const redirect = !breaks && rest !== gap;
    current = {
      text: piece,
      redirect,
      place: redirect ? -1 : place++,
      dollar: !quoted && QUOTE_DOLLAR_RE.test(bare),
    };
    words.push(current);
  }
  return words;
}

/**
 * Review round 3 of #1564 (D7) — the arguments of a shell string that name a single entry of the folder it runs in (no
 * `/`): bare, quoted (white space and all), after a redirection. Not text: a heredoc's body (a real one only — review
 * round 5, `withoutHeredocBodies`), an option, and an argument longer than any file name (a commit message). An `=` value
 * counts too. When in doubt, a name.
 *
 * Review round 4 of #1564 (astra P1) — an option is a `-` word right after the command's name, nothing else: a
 * redirection's target, an argument after `--`, after an operand (BSD tools stop at the first) or after another option
 * (it may take a file) is a name whatever its first letter, and so is an `=` value. Each argument is read as the shell
 * reads it: its pieces joined (`-"x"`), a backslash dropped (`\-x`), `$'…'` unquoted.
 */
function singleNameArguments(command: string): string[] {
  const names = new Set<string>();
  for (const word of shellWords(withoutHeredocBodies(command))) {
    const option = !word.redirect && word.place === 1 && word.text.startsWith('-');
    const eq = word.text.indexOf('=');
    const candidates = option ? [] : [word.text];
    if (eq >= 0) candidates.push(word.text.slice(eq + 1));
    for (const name of candidates) {
      if (name === '' || name.includes('/') || name.includes('\n') || name.length > MAX_FILE_NAME) continue;
      names.add(name);
    }
  }
  return [...names];
}

/** Most alternatives a brace pattern may expand to before the check gives up enumerating it. */
const MAX_GLOB_ALTERNATIVES = 256;

/** Most brace groups a pattern may hold before the check gives up enumerating it. */
const MAX_BRACE_GROUPS = 64;

/**
 * Every alternative of a brace pattern (`{a,b}` and nested ones), innermost first; null for a
 * pattern longer than any openable path, or past {@link MAX_BRACE_GROUPS} or
 * {@link MAX_GLOB_ALTERNATIVES} — the caller decides what a pattern it cannot enumerate means.
 */
function expandBraces(pattern: string): string[] | null {
  if (!pattern.includes('{')) return [pattern];
  if (pattern.length > MAX_OPENABLE_PATH) return null;
  let groups = 0;
  for (const ch of pattern) if (ch === '{' && ++groups > MAX_BRACE_GROUPS) return null;
  let out = [pattern];
  for (;;) {
    const next: string[] = [];
    let expanded = false;
    for (const p of out) {
      const m = /\{([^{}]*)\}/.exec(p);
      if (!m) {
        next.push(p);
        continue;
      }
      expanded = true;
      for (const alt of m[1].split(',')) next.push(p.slice(0, m.index) + alt + p.slice(m.index + m[0].length));
      if (next.length > MAX_GLOB_ALTERNATIVES) return null;
    }
    if (!expanded) return out;
    out = next;
  }
}

/**
 * A Glob walk over `target` that starts in the secret store or above it. The walk starts at the
 * directory above the first segment with a wildcard (`/cfg/sec*\/x` walks `/cfg/`) and reaches
 * everything below it.
 */
function globWalkReachesStore(target: string, facts: PathFactsHost): boolean {
  if (namesSecretStore(target, facts)) return true;
  const first = target.search(/[*?[]/);
  if (first === -1) return isSecretStorePath(target, false, facts);
  const head = target.slice(0, first);
  const walkRoot = head.slice(0, head.lastIndexOf('/') + 1);
  return walkRoot !== '' && isSecretStorePath(walkRoot, true, facts);
}

/**
 * Review round 1 of #1564 — a Glob walk over `target` that starts in a node agent's home, or above it, or names a part of
 * it a turn does not reach. None on this host.
 */
function globWalkReachesAgentHome(target: string, facts: PathFactsHost): boolean {
  const roots = agentHomeRoots(facts);
  if (roots.homes.length === 0) return false;
  if (namesAgentHome(target.toLowerCase(), roots)) return true;
  const first = target.search(/[*?[]/);
  if (first === -1) return isAgentHomePath(target, false, facts, {}, roots);
  const head = target.slice(0, first);
  const walkRoot = head.slice(0, head.lastIndexOf('/') + 1);
  return walkRoot !== '' && isAgentHomePath(walkRoot, true, facts, {}, roots);
}

/** True for a short-flag cluster or long flag that makes `gh auth status` print the token. */
function isShowTokenFlag(word: string): boolean {
  return word === '--show-token' || word.startsWith('--show-token=') || /^-[A-Za-z]*t[A-Za-z]*$/.test(word);
}

/** A shell string with quotes and backslashes dropped as the shell would, and `//`, `/./` collapsed. */
function unquoteShell(command: string): string {
  return command
    .replace(/['"\\]/g, '')
    .replace(/\/\.(?=\/)/g, '')
    .replace(/\/{2,}/g, '/');
}

/**
 * The words of each simple command in an unquoted shell string, so `bash -c 'gh auth token'` and
 * `$(gh auth token)` yield `gh auth token`.
 */
function shellSegments(unquoted: string): string[][] {
  return unquoted.split(/[;&|\n\r()`{}<>]/).map((segment) => segment.split(/\s+/).filter(Boolean));
}

function basename(word: string): string {
  return word.slice(word.lastIndexOf('/') + 1);
}

/**
 * Bash: a command that prints a stored credential or names the broker's paths — or (a node card, review round 1 of
 * #1564) one that names its agent's home; `cwd` (a node card's folder) is where its relative words start.
 */
export function checkDevopsSecretCommand(
  command: string,
  facts: PathFactsHost = localPathFacts,
  cwd?: string,
): string | null {
  const unquoted = unquoteShell(command);
  if (DEVOPS_BROKER_PATH_RE.test(unquoted) || /soma-devops-broker/i.test(unquoted)) {
    return BROKER_PATH_REASON;
  }
  if (
    namesSecretStore(unquoted, facts) ||
    reachesProtectedFolderRelatively(unquoted) ||
    LLMUX_KEY_FILE_NAME_RE.test(unquoted)
  ) {
    return SECRET_STORE_REASON;
  }
  if (namesAgentHome(unquoted.toLowerCase(), agentHomeRoots(facts))) return NODE_AGENT_HOME_REASON;
  const reaches = commandReaches(unquoted, facts, cwd);
  if (reaches === 'store') return SECRET_STORE_REASON;
  if (reaches === 'agent') return NODE_AGENT_HOME_REASON;
  // Review round 3 of #1564 (D7) — on a node card a single name is an entry of the card's folder: asked about too (a link
  // there to a protected file). The main host leaves it to its CLI deny rules, as before.
  if (cwd !== undefined) {
    const roots = storeRoots(facts);
    const agent = agentHomeRoots(facts);
    for (const name of singleNameArguments(command)) {
      if (isSecretStorePath(name, false, facts, roots, true, cwd)) return SECRET_STORE_REASON;
      if (isAgentHomePath(name, false, facts, { cwd }, agent)) return NODE_AGENT_HOME_REASON;
    }
  }
  for (const words of shellSegments(unquoted)) {
    for (let i = 0; i < words.length; i++) {
      const name = basename(words[i]);
      const rest = words.slice(i + 1);
      if (name === 'gh') {
        // `gh auth …` only: `auth` must be the first non-flag word, so `gh pr list --search "auth token"` passes.
        const sub = rest.findIndex((w) => !w.startsWith('-'));
        if (sub === -1 || rest[sub] !== 'auth') continue;
        const authArgs = rest.slice(sub + 1);
        if (authArgs.includes('token')) return 'gh auth token';
        if (authArgs.includes('git-credential')) return 'gh auth git-credential';
        if (authArgs.includes('status') && authArgs.some(isShowTokenFlag)) return 'gh auth status --show-token';
      } else if (name === 'security' && rest.some((w) => KEYCHAIN_SECRET_SUBCOMMANDS.includes(w))) {
        return 'keychain secret read';
      }
    }
  }
  return null;
}

/**
 * Read, Edit and Write `file_path`, Grep `path`: a path under a broker root; the secret store, a path
 * in it or (Grep's scan) a directory above it; an approval record; on a node card (review round 1 of #1564) its agent's
 * home but for what a turn reaches there (a `write` reaches nothing there), and a relative path from `cwd`, the card's
 * folder on the node.
 */
export function checkDevopsSecretPath(
  filePath: string,
  facts: PathFactsHost = localPathFacts,
  options: { readonly cwd?: string; readonly write?: boolean } = {},
): string | null {
  if (isBrokerPath(filePath)) return BROKER_PATH_REASON;
  if (isSecretStorePath(filePath, true, facts, storeRoots(facts), true, options.cwd)) return SECRET_STORE_REASON;
  if (isApprovalRecord(filePath, facts, options.cwd)) return APPROVAL_RECORD_REASON;
  if (isAgentHomePath(filePath, true, facts, { cwd: options.cwd, write: options.write })) return NODE_AGENT_HOME_REASON;
  return null;
}

/**
 * Glob: the pattern, the base path, or both joined, under a broker root; a walk that starts in the
 * secret store or above it. An absolute pattern walks from its own root — the CLI ignores `path`
 * then — so the pattern is checked alone as well as joined to `path`. A relative pattern with no
 * `path` (`**\/*.ts`) walks the session's directory, which this check cannot see — the CLI deny
 * rules hold there.
 */
export function checkDevopsSecretGlob(
  pattern: string,
  basePath: string,
  facts: PathFactsHost = localPathFacts,
  cwd?: string,
): string | null {
  // On a node card (review round 1 of #1564) a relative `path`, or a relative pattern with none, walks from the card's
  // folder there (`cwd`).
  const relative = (p: string) => p !== '' && !posixPath.isAbsolute(p) && !p.startsWith('~');
  const base = cwd !== undefined && relative(basePath.trim()) ? posixPath.join(cwd, basePath.trim()) : basePath;
  const joined =
    base && pattern
      ? posixPath.join(base, pattern)
      : cwd !== undefined && relative(pattern.trim())
        ? posixPath.join(cwd, pattern.trim())
        : '';
  if (isBrokerPath(pattern) || isBrokerPath(basePath) || isBrokerPath(joined)) return BROKER_PATH_REASON;
  for (const target of new Set([pattern.trim(), joined.trim()])) {
    if (target === '') continue;
    const alternatives = expandBraces(target);
    if (alternatives === null || alternatives.some((alternative) => globWalkReachesStore(alternative, facts))) {
      return SECRET_STORE_REASON;
    }
    if (alternatives.some((alternative) => globWalkReachesAgentHome(alternative, facts))) return NODE_AGENT_HOME_REASON;
  }
  return null;
}
