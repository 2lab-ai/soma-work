import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// `readdirSync` passes through to the real one; one test makes it fail once (an ESM namespace cannot be spied on).
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return { ...real, readdirSync: vi.fn(real.readdirSync) };
});

import { resetAuthRuntimeForTests, setLlmuxSettings } from '../auth-runtime';
import { moveLlmuxKeyToHelper, setLlmuxKeyHelperDirForTests } from '../llmux-key-helper';

/**
 * #1581 — the llmux key a turn authenticates with stays out of the agent's environment (the shell, hooks and stdio MCP
 * servers all inherit it): the CLI reads it through `apiKeyHelper` from a file only the CLI — never the sandboxed shell
 * — can read. Measured on the real CLI 2.1.321: `apiKeySource: apiKeyHelper`, the shell's `printenv` holds no key, and
 * the sandbox refuses the file to the shell while the helper reads it.
 */

describe('moveLlmuxKeyToHelper', () => {
  let dir: string;

  beforeEach(() => {
    dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'llmux-key-helper-')), 'llmux-key-helper');
    setLlmuxKeyHelperDirForTests(dir);
  });
  afterEach(() => setLlmuxKeyHelperDirForTests(null));

  const optionsWith = (env: Record<string, string | undefined>, settings?: Options['settings']): Options =>
    ({ env, ...(settings ? { settings } : {}) }) as Options;

  it('takes the key out of the env and hands it to the CLI through apiKeyHelper, from an owner-only file', () => {
    const options = optionsWith(
      { ANTHROPIC_BASE_URL: 'http://localhost:3456', ANTHROPIC_API_KEY: 'lmk-tenant-secret', PATH: '/bin' },
      { permissions: { deny: ['Read(/secrets/**)'] } },
    );

    expect(moveLlmuxKeyToHelper(options)).toBe(true);

    expect(options.env?.ANTHROPIC_API_KEY).toBeUndefined();
    // Unset, not just absent: a spawner that merged a parent env holding a key under it still sends none.
    expect({ ANTHROPIC_API_KEY: 'lmk-parent', ...options.env }.ANTHROPIC_API_KEY).toBeUndefined();
    expect(options.env?.ANTHROPIC_BASE_URL).toBe('http://localhost:3456');
    const settings = options.settings as { apiKeyHelper?: string; permissions?: { deny?: string[] } };
    const file = /^\/bin\/cat '([^']+)'$/.exec(settings.apiKeyHelper ?? '')?.[1];
    expect(file).toBeDefined();
    expect(path.dirname(file as string)).toBe(dir);
    expect(fs.readFileSync(file as string, 'utf8')).toBe('lmk-tenant-secret');
    expect(fs.statSync(file as string).mode & 0o777).toBe(0o600);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    // The file name says nothing about the secret: it is the SHA-256 digest of the key (first 32 hex digits).
    const digest = createHash('sha256').update('lmk-tenant-secret').digest('hex').slice(0, 32);
    expect(path.basename(file as string)).toBe(`${digest}.key`);
    // Existing settings stay; the file tools may not read the folder even with the sandbox off — filesystem-absolute
    // (`//`), since one leading `/` is relative to the project root.
    expect(settings.permissions?.deny).toEqual(
      expect.arrayContaining(['Read(/secrets/**)', `Read(/${dir})`, `Read(/${dir}/**)`]),
    );
    expect(settings.permissions?.deny?.filter((r) => r.includes(dir)).every((r) => r.startsWith('Read(//'))).toBe(true);
  });

  it('the same key reuses its file; another key gets its own (a rotation never rewrites a file a running turn reads)', () => {
    const a1 = optionsWith({ ANTHROPIC_API_KEY: 'lmk-a' });
    const a2 = optionsWith({ ANTHROPIC_API_KEY: 'lmk-a' });
    const b = optionsWith({ ANTHROPIC_API_KEY: 'lmk-b' });
    moveLlmuxKeyToHelper(a1);
    moveLlmuxKeyToHelper(a2);
    moveLlmuxKeyToHelper(b);
    const helper = (o: Options) => (o.settings as { apiKeyHelper: string }).apiKeyHelper;
    expect(helper(a1)).toBe(helper(a2));
    expect(helper(b)).not.toBe(helper(a1));
    expect(fs.readdirSync(dir)).toHaveLength(2);
  });

  it('files no turn has used for a week are removed; files in use are kept', () => {
    moveLlmuxKeyToHelper(optionsWith({ ANTHROPIC_API_KEY: 'lmk-old' }));
    const [old] = fs.readdirSync(dir);
    const weekAgo = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(path.join(dir, old), weekAgo, weekAgo);

    moveLlmuxKeyToHelper(optionsWith({ ANTHROPIC_API_KEY: 'lmk-new' }));

    expect(fs.readdirSync(dir)).toHaveLength(1);
    expect(fs.readdirSync(dir)).not.toContain(old);
  });

  it('a key a turn uses again is kept, however old its file was — only files no turn used for a week go', () => {
    moveLlmuxKeyToHelper(optionsWith({ ANTHROPIC_API_KEY: 'lmk-a' }));
    const [a] = fs.readdirSync(dir);
    const weekAgo = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(path.join(dir, a), weekAgo, weekAgo);

    moveLlmuxKeyToHelper(optionsWith({ ANTHROPIC_API_KEY: 'lmk-a' })); // used again
    moveLlmuxKeyToHelper(optionsWith({ ANTHROPIC_API_KEY: 'lmk-b' })); // prunes

    expect(fs.readdirSync(dir)).toContain(a);
    expect(fs.readFileSync(path.join(dir, a), 'utf8')).toBe('lmk-a');
    expect(fs.readdirSync(dir)).toHaveLength(2);
  });

  it("the helper is run by absolute path, never a `cat` found on the turn's PATH", () => {
    const options = optionsWith({ ANTHROPIC_API_KEY: 'lmk-p', PATH: '/tmp/agent-bin:/usr/bin:/bin' });
    moveLlmuxKeyToHelper(options);
    expect((options.settings as { apiKeyHelper: string }).apiKeyHelper.startsWith('/bin/cat ')).toBe(true);
  });

  it('settings given as a file path are left alone: the key stays in the env and it says so', () => {
    const errors: unknown[] = [];
    const options = {
      env: { ANTHROPIC_API_KEY: 'lmk-f' },
      settings: '/etc/claude/settings.json',
    } as unknown as Options;
    expect(moveLlmuxKeyToHelper(options, { error: (...a: unknown[]) => errors.push(a) })).toBe(false);
    expect(options.settings).toBe('/etc/claude/settings.json');
    expect(options.env?.ANTHROPIC_API_KEY).toBe('lmk-f');
    expect(errors).toHaveLength(1);
  });

  it('a pruning error after the file is written does not send the key back to the env', () => {
    moveLlmuxKeyToHelper(optionsWith({ ANTHROPIC_API_KEY: 'lmk-seed' }));
    vi.mocked(fs.readdirSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('EIO'), { code: 'EIO' });
    });
    const options = optionsWith({ ANTHROPIC_API_KEY: 'lmk-q' });
    const errors: unknown[] = [];
    expect(moveLlmuxKeyToHelper(options, { error: (...a: unknown[]) => errors.push(a) })).toBe(true);
    expect(options.env?.ANTHROPIC_API_KEY).toBeUndefined();
    expect(vi.mocked(fs.readdirSync)).toHaveBeenCalled();
    // Said in the log (old key files would otherwise stay unnoticed), without the key.
    expect(JSON.stringify(errors)).toContain('EIO');
    expect(JSON.stringify(errors)).not.toContain('lmk-q');
  });

  it("no key in the env: no helper, but the folder is still denied — it holds other turns' keys", () => {
    moveLlmuxKeyToHelper(optionsWith({ ANTHROPIC_API_KEY: 'lmk-earlier-turn' }));
    const options = optionsWith({ PATH: '/usr/bin' });
    expect(moveLlmuxKeyToHelper(options)).toBe(false);
    const settings = options.settings as { apiKeyHelper?: string; permissions?: { deny?: string[] } };
    expect(settings.apiKeyHelper).toBeUndefined();
    expect(settings.permissions?.deny).toEqual([`Read(/${dir})`, `Read(/${dir}/**)`]);
    expect(options.env).toEqual({ PATH: '/usr/bin' });
  });

  it('a turn with no key and no helper folder yet changes nothing on disk', () => {
    expect(moveLlmuxKeyToHelper(optionsWith({ PATH: '/usr/bin' }))).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('the helper command reads the key back through a shell, even from a folder named with a space and a quote', () => {
    const odd = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "it's a dir-")), "key's helper");
    setLlmuxKeyHelperDirForTests(odd);
    const options = optionsWith({ ANTHROPIC_API_KEY: 'lmk-quoted' });
    expect(moveLlmuxKeyToHelper(options)).toBe(true);
    const helper = (options.settings as { apiKeyHelper: string }).apiKeyHelper;
    expect(execFileSync('/bin/sh', ['-c', helper], { encoding: 'utf8' })).toBe('lmk-quoted');
  });

  it('the bot’s own key never stays: a turn that cannot hide it does not start', () => {
    fs.writeFileSync(dir, 'a file where the folder belongs');
    resetAuthRuntimeForTests(path.join(path.dirname(dir), 'auth-runtime.json'));
    try {
      setLlmuxSettings({ baseUrl: 'https://llmux.example.com', apiKey: 'lmk-admin-of-the-bot' });
      expect(() => moveLlmuxKeyToHelper(optionsWith({ ANTHROPIC_API_KEY: 'lmk-admin-of-the-bot' }))).toThrow(/llmux/);
      expect(moveLlmuxKeyToHelper(optionsWith({ ANTHROPIC_API_KEY: 'lmk-of-a-person' }))).toBe(false);
    } finally {
      resetAuthRuntimeForTests();
    }
  });

  it('when the file cannot be written the key stays in the env (the turn still runs) and it says so', () => {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.writeFileSync(dir, 'not a directory');
    const errors: unknown[] = [];
    const options = optionsWith({ ANTHROPIC_API_KEY: 'lmk-x' });
    expect(moveLlmuxKeyToHelper(options, { error: (...a: unknown[]) => errors.push(a) })).toBe(false);
    expect(options.env?.ANTHROPIC_API_KEY).toBe('lmk-x');
    expect(errors).toHaveLength(1);
    expect(JSON.stringify(errors)).not.toContain('lmk-x');
  });
});
