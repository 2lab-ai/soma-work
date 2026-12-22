import fs from 'fs';
import path from 'path';
// The one import outside node builtins: the shared refusal rules, which import
// nothing themselves, so the bootstrap stays import-lean.
import { type CatalogResolver, type CatalogRow, findModelRefusal } from '../metrics/model-refusal-rules';

const DEFAULT_DEV_SOURCE_DIR = '/opt/soma-work/dev';
const DEFAULT_LEGACY_ROOT_DIR = '/Users/dd/app.claude-code-slack-bot';
const MARKER_FILE_NAME = '.main-bootstrap.json';
// Mirrors user-settings-store.DEFAULT_MODEL — the resolved `opus` alias
// (claude-opus-5-6[1m]; DEFAULT_MODEL follows `opus` since 2026-11-19 and
// followed the `gpt` alias, gpt-5.6-sol, from 2026-07-10). Bootstrap is
// import-lean (runs before the main process and must not pull in the settings
// store), so the literal is duplicated here. Drift is caught by
// `VALID_MODELS + DEFAULT_MODEL stay in sync` in main-env-bootstrap.test.ts.
const DEFAULT_MODEL = 'claude-opus-5-6[1m]';

// Duplicated from user-settings-store.AVAILABLE_MODELS because bootstrap is
// import-lean (it runs before the main process and must not pull in the
// settings store). Drift is guarded by an exact-set equality test in
// main-env-bootstrap.test.ts — that test imports AVAILABLE_MODELS directly.
const VALID_MODELS = new Set([
  'claude-fable-5-2',
  'claude-fable-5-2[1m]',
  'claude-fable-5-1',
  'claude-fable-5-1[1m]',
  'claude-fable-5',
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'claude-sonnet-4-6',
  'claude-sonnet-4-5-20250929',
  'claude-opus-4-5-20251101',
  'claude-haiku-4-5-20251001',
  'claude-fable-5[1m]',
  'claude-opus-5-6[1m]',
  'claude-opus-5-5[1m]',
  'claude-opus-5[1m]',
  'claude-opus-4-8[1m]',
  'claude-opus-4-7[1m]',
  'claude-opus-4-6[1m]',
  'claude-sonnet-4-6[1m]',
  'claude-sonnet-5-5[1m]',
  'claude-haiku-5-5[1m]',
  'claude-sonnet-5-6[1m]',
  'gpt-5.6-sol',
  'gpt-5.6-sol[1m]',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-6-astra',
  'gpt-6-astra[1m]',
  'gpt-6-luna',
  'gpt-6-luna[1m]',
  'gpt-6.1-sol',
  'gpt-6.1-sol[1m]',
  'gpt-6.1-terra',
  'gpt-6.1-terra[1m]',
  'gpt-6.2-sol',
  'gpt-6.2-sol[1m]',
  'gpt-6.2-astra',
  'gpt-6.2-astra[1m]',
  'gpt-6.3-astra',
  'gpt-6.3-astra[1m]',
  'grok-4.7',
  'grok-4.6',
]);

/** Exposed for drift tests only — asserts exact-set equality with AVAILABLE_MODELS. */
export const __TEST_ONLY_VALID_MODELS: ReadonlySet<string> = VALID_MODELS;

/** The llmux catalog snapshot, as far as the bootstrap needs it. */
interface CatalogSnapshot {
  /** Row ids, trimmed and lowercased. */
  readonly ids: ReadonlySet<string>;
  /** Id, then alias → row — the same lookup order as `modelCatalog.resolveInput`. */
  readonly resolve: CatalogResolver;
}

const EMPTY_SNAPSHOT: CatalogSnapshot = { ids: new Set(), resolve: () => null };

/**
 * Read the llmux model-catalog snapshot from `${dataDir}/model-catalog.json`
 * (written by `src/model-catalog.ts`). Fail-soft: any fs/parse problem →
 * empty snapshot (static VALID_MODELS behavior). Import-lean by design — the
 * bootstrap must not pull in the runtime catalog module.
 */
function readCatalogSnapshot(dataDir: string | undefined): CatalogSnapshot {
  if (!dataDir) return EMPTY_SNAPSHOT;
  const file = path.join(dataDir, 'model-catalog.json');
  // Mirror modelCatalog.loadSnapshotSync: try the live snapshot, then the
  // `.bak` kept by the atomic writer — a corrupt live file must not coerce
  // persisted catalog models (e.g. grok-4.5) down to DEFAULT_MODEL when the
  // backup still knows them.
  for (const candidate of [file, `${file}.bak`]) {
    try {
      const raw = fs.readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(raw) as { models?: Array<{ id?: unknown; aliases?: unknown; group?: unknown }> };
      if (!Array.isArray(parsed?.models)) continue;
      const byId = new Map<string, CatalogRow>();
      const byAlias = new Map<string, CatalogRow>();
      for (const entry of parsed.models) {
        if (!entry || typeof entry.id !== 'string' || entry.id.trim().length === 0) continue;
        const id = entry.id.trim().toLowerCase();
        if (byId.has(id)) continue;
        const group = typeof entry.group === 'string' ? entry.group.trim().toLowerCase() : '';
        const row: CatalogRow = { id, group: group.length > 0 ? group : null };
        byId.set(id, row);
        if (!Array.isArray(entry.aliases)) continue;
        for (const alias of entry.aliases) {
          const key = typeof alias === 'string' ? alias.trim().toLowerCase() : '';
          if (key.length > 0 && !byAlias.has(key)) byAlias.set(key, row);
        }
      }
      return { ids: new Set(byId.keys()), resolve: (key) => byId.get(key) ?? byAlias.get(key) ?? null };
    } catch {
      // fail-soft: missing/corrupt candidate → try the next one
    }
  }
  return EMPTY_SNAPSHOT;
}

/**
 * Coerce persisted model strings to a VALID_MODELS entry, falling back to
 * DEFAULT_MODEL. Trims + lowercases so hand-edited JSON with stray whitespace
 * or `[1M]` uppercase round-trips cleanly.
 *
 * Same order as user-settings-store's `coerceToAvailableModel`: a refused
 * spelling goes to DEFAULT_MODEL first, through the very rules the runtime
 * store applies (`metrics/model-refusal-rules.ts` — retired ids, fake grok
 * `[1m]`, gemini models), with the snapshot as the catalog view; then the
 * static list; then, when `dataDir` is given, ids the llmux model-catalog
 * snapshot (`${dataDir}/model-catalog.json`, e.g. `grok-4.5`) lists.
 */
function coerceModel(raw: unknown, dataDir?: string): string {
  if (typeof raw !== 'string') return DEFAULT_MODEL;
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0) return DEFAULT_MODEL;
  const snapshot = readCatalogSnapshot(dataDir);
  if (findModelRefusal(normalized, snapshot.resolve)) return DEFAULT_MODEL;
  if (VALID_MODELS.has(normalized)) return normalized;
  if (snapshot.ids.has(normalized)) return normalized;
  return DEFAULT_MODEL;
}

/** Exposed for tests. */
export const __TEST_ONLY_coerceModel = coerceModel;

export interface BootstrapResult {
  bootstrapped: boolean;
  skipped: boolean;
  targetDir: string;
  markerFile: string;
}

export interface BootstrapOptions {
  targetDir: string;
  devSourceDir?: string;
  legacyRootDir?: string;
  normalize?: (targetDir: string) => Promise<void> | void;
  now?: () => Date;
}

function assertDirectoryExists(dirPath: string, label: string): void {
  if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
    throw new Error(`${label} directory not found: ${dirPath}`);
  }
}

function assertFileExists(filePath: string, label: string): void {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new Error(`${label} file not found: ${filePath}`);
  }
}

function ensureParentDir(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function copyFile(source: string, destination: string): void {
  ensureParentDir(destination);
  fs.copyFileSync(source, destination);
}

function copyDirectory(source: string, destination: string): void {
  fs.mkdirSync(destination, { recursive: true });
  fs.cpSync(source, destination, { recursive: true, force: true });
}

function isNonEmptyDirectory(dirPath: string): boolean {
  if (!fs.existsSync(dirPath)) {
    return false;
  }

  const entries = fs.readdirSync(dirPath).filter((entry) => entry !== '.DS_Store');
  return entries.length > 0;
}

/**
 * True when `targetDir` already carries the protected runtime files that only a
 * prior successful bootstrap puts there (`.env` + `config.json` + `data/`).
 *
 * This is how we tell an already-provisioned main environment whose marker was
 * lost (e.g. an older deploy's `rsync --delete` wiped `.main-bootstrap.json`
 * because it was not in deploy/protected-paths.txt) apart from a genuinely
 * unknown non-empty directory we must not trample.
 */
function looksProvisioned(targetDir: string): boolean {
  const dataDir = path.join(targetDir, 'data');
  return (
    fs.existsSync(path.join(targetDir, '.env')) &&
    fs.existsSync(path.join(targetDir, 'config.json')) &&
    fs.existsSync(dataDir) &&
    fs.statSync(dataDir).isDirectory()
  );
}

function validateSeedFiles(devSourceDir: string): void {
  assertDirectoryExists(devSourceDir, 'dev source');
  assertFileExists(path.join(devSourceDir, '.system.prompt'), 'seed .system.prompt');
  assertFileExists(path.join(devSourceDir, 'config.json'), 'seed config.json');
}

function assertTargetParentWritable(targetDir: string): void {
  if (fs.existsSync(targetDir)) {
    return;
  }

  const parentDir = path.dirname(targetDir);
  assertDirectoryExists(parentDir, 'target parent');

  try {
    fs.accessSync(parentDir, fs.constants.W_OK);
  } catch {
    throw new Error(
      `Target parent directory is not writable: ${parentDir}. ` +
        `Pre-create ${targetDir} and chown it to the runner user.`,
    );
  }
}

function writeMarker(markerFile: string, now: Date, devSourceDir: string, legacyRootDir: string): void {
  const payload = {
    completedAt: now.toISOString(),
    devSourceDir,
    legacyRootDir,
  };
  fs.writeFileSync(markerFile, JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

export async function normalizeMainTargetData(targetDir: string): Promise<void> {
  const dataDir = path.join(targetDir, 'data');
  const settingsFile = path.join(dataDir, 'user-settings.json');
  const sessionsFile = path.join(targetDir, 'data', 'sessions.json');

  if (fs.existsSync(settingsFile)) {
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as Record<string, Record<string, unknown>>;

    for (const userSettings of Object.values(settings)) {
      // Coerce to VALID_MODELS. Known-legacy ids (sonnet-4-6, opus-4-5-20251101, etc.)
      // pass through; only unknown/missing values fall back to DEFAULT_MODEL.
      userSettings.defaultModel = coerceModel(userSettings.defaultModel, dataDir);
      if (userSettings.accepted === undefined) {
        userSettings.accepted = true;
      }
    }

    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  }

  if (fs.existsSync(sessionsFile)) {
    const sessions = JSON.parse(fs.readFileSync(sessionsFile, 'utf8')) as Array<Record<string, unknown>>;

    for (const session of sessions) {
      if (session.ownerId === undefined && typeof session.userId === 'string') {
        session.ownerId = session.userId;
      }
      if (session.state === undefined) {
        session.state = 'MAIN';
      }
      if (session.workflow === undefined) {
        session.workflow = 'default';
      }
      // Normalize session.model too — picks up `[1M]` uppercase typos and any
      // stale model id that was valid at some point but is no longer in
      // VALID_MODELS. Missing/non-string fields are left untouched.
      if (typeof session.model === 'string') {
        session.model = coerceModel(session.model, dataDir);
      }
    }

    fs.writeFileSync(sessionsFile, JSON.stringify(sessions, null, 2) + '\n', 'utf8');
  }
}

export async function bootstrapMainEnvironment(options: BootstrapOptions): Promise<BootstrapResult> {
  const targetDir = options.targetDir;
  const devSourceDir = options.devSourceDir || DEFAULT_DEV_SOURCE_DIR;
  const legacyRootDir = options.legacyRootDir || DEFAULT_LEGACY_ROOT_DIR;
  const markerFile = path.join(targetDir, MARKER_FILE_NAME);
  const normalize = options.normalize || normalizeMainTargetData;
  const now = (options.now || (() => new Date()))();

  if (fs.existsSync(markerFile)) {
    return {
      bootstrapped: false,
      skipped: true,
      targetDir,
      markerFile,
    };
  }

  // Self-heal: the marker is gone but the target already looks like a
  // provisioned main env (its protected runtime files survived). Adopt it —
  // rewrite the marker and skip the copy so we never clobber live production
  // data. This is independent of the seed/legacy sources, which an adopt does
  // not need. Pair this with `.main-bootstrap.json` being in
  // deploy/protected-paths.txt so `rsync --delete` stops wiping the marker.
  if (looksProvisioned(targetDir)) {
    writeMarker(markerFile, now, devSourceDir, legacyRootDir);
    return {
      bootstrapped: false,
      skipped: true,
      targetDir,
      markerFile,
    };
  }

  validateSeedFiles(devSourceDir);
  assertDirectoryExists(path.join(legacyRootDir, 'data'), 'legacy data');
  assertFileExists(path.join(legacyRootDir, '.env'), 'legacy .env');

  if (isNonEmptyDirectory(targetDir)) {
    throw new Error(`Refusing to bootstrap non-empty target without marker: ${targetDir}`);
  }

  assertTargetParentWritable(targetDir);
  fs.mkdirSync(targetDir, { recursive: true });
  fs.mkdirSync(path.join(targetDir, 'logs'), { recursive: true });

  copyFile(path.join(devSourceDir, '.system.prompt'), path.join(targetDir, '.system.prompt'));
  copyFile(path.join(devSourceDir, 'config.json'), path.join(targetDir, 'config.json'));

  const devPluginsDir = path.join(devSourceDir, 'plugins');
  if (fs.existsSync(devPluginsDir) && fs.statSync(devPluginsDir).isDirectory()) {
    copyDirectory(devPluginsDir, path.join(targetDir, 'plugins'));
  }

  copyFile(path.join(legacyRootDir, '.env'), path.join(targetDir, '.env'));
  copyDirectory(path.join(legacyRootDir, 'data'), path.join(targetDir, 'data'));

  await normalize(targetDir);
  writeMarker(markerFile, now, devSourceDir, legacyRootDir);

  return {
    bootstrapped: true,
    skipped: false,
    targetDir,
    markerFile,
  };
}

async function main(): Promise<void> {
  const targetDir = process.env.TARGET || '/opt/soma-work/main';
  const devSourceDir = process.env.DEV_SOURCE || DEFAULT_DEV_SOURCE_DIR;
  const legacyRootDir = process.env.LEGACY_ROOT || DEFAULT_LEGACY_ROOT_DIR;

  const result = await bootstrapMainEnvironment({
    targetDir,
    devSourceDir,
    legacyRootDir,
  });

  if (result.skipped) {
    console.log(`bootstrap: skipped (${result.markerFile})`);
    return;
  }

  console.log(`bootstrap: complete (${result.targetDir})`);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`bootstrap: failed (${message})`);
    process.exit(1);
  });
}
