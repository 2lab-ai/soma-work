import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { log, setLlmuxSettings, settings, useSettingsFile } from './harness';

/** Makes the next saves fail as a full disk does. */
const disk = vi.hoisted(() => ({ full: false }));
vi.mock('@soma/common/atomic-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@soma/common/atomic-write')>();
  return {
    ...actual,
    atomicWriteJson: (...args: Parameters<typeof actual.atomicWriteJson>) => {
      if (disk.full)
        throw Object.assign(new Error(`ENOSPC: no space left on device, open '${args[0]}'`), { code: 'ENOSPC' });
      actual.atomicWriteJson(...args);
    },
  };
});

describe('the live llmux settings', () => {
  let dir: string;
  let storePath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-runtime-'));
    storePath = path.join(dir, 'auth-runtime.json');
    useSettingsFile(storePath);
  });

  afterEach(() => {
    disk.full = false;
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('the defaults when no persisted file exists', () => {
    expect(settings.settings()).toEqual({ baseUrl: 'http://localhost:3456', apiKey: 'llmux-local' });
  });

  it('setLlmuxSettings is partial — blank/omitted fields keep current values', () => {
    setLlmuxSettings({ baseUrl: 'http://10.0.0.5:3456/' });
    expect(settings.settings()).toEqual({
      baseUrl: 'http://10.0.0.5:3456', // trailing slash stripped
      apiKey: 'llmux-local',
    });
    setLlmuxSettings({ apiKey: 'proxy-key-1' });
    expect(settings.settings()).toEqual({ baseUrl: 'http://10.0.0.5:3456', apiKey: 'proxy-key-1' });
    setLlmuxSettings({ baseUrl: '', apiKey: '  ' });
    expect(settings.settings()).toEqual({ baseUrl: 'http://10.0.0.5:3456', apiKey: 'proxy-key-1' });
  });

  it('the persisted settings win over the defaults, field by field, after a restart', () => {
    setLlmuxSettings({ baseUrl: 'http://x:9' });
    useSettingsFile(storePath);
    expect(settings.settings()).toEqual({ baseUrl: 'http://x:9', apiKey: 'llmux-local' });

    fs.writeFileSync(storePath, JSON.stringify({ llmux: { apiKey: 'only-a-key' } }));
    useSettingsFile(storePath);
    expect(settings.settings()).toEqual({ baseUrl: 'http://localhost:3456', apiKey: 'only-a-key' });
  });

  // A host updated from an older build still has the mode that build kept.
  it.each([
    'llmux',
    'ccp',
    'cct',
    42,
  ])('a file with `mode: %s` loads its llmux settings; the mode is ignored', (mode) => {
    const llmux = { baseUrl: 'http://x:9', apiKey: 'k' };
    fs.writeFileSync(storePath, JSON.stringify({ mode, llmux }));
    useSettingsFile(storePath);
    expect(settings.settings()).toEqual(llmux);
  });

  it('a file with a mode and no llmux settings gives the defaults', () => {
    fs.writeFileSync(storePath, JSON.stringify({ mode: 'ccp' }));
    useSettingsFile(storePath);
    expect(settings.settings()).toEqual({ baseUrl: 'http://localhost:3456', apiKey: 'llmux-local' });
  });

  it('a save changes only the llmux settings of the file', () => {
    fs.writeFileSync(storePath, JSON.stringify({ mode: 'llmux', later: { a: 1 }, llmux: { baseUrl: 'http://x:9' } }));
    useSettingsFile(storePath);
    setLlmuxSettings({ apiKey: 'k' });
    expect(JSON.parse(fs.readFileSync(storePath, 'utf-8'))).toEqual({
      mode: 'llmux',
      later: { a: 1 },
      llmux: { baseUrl: 'http://x:9', apiKey: 'k' },
    });
  });

  it.each([
    '{not json',
    '[]',
    'null',
    '"text"',
    '{"llmux":"text"}',
  ])('a corrupt persisted file (%s) falls back to the defaults', (content) => {
    fs.writeFileSync(storePath, content);
    useSettingsFile(storePath);
    expect(settings.settings()).toEqual({ baseUrl: 'http://localhost:3456', apiKey: 'llmux-local' });
  });

  describe('saving', () => {
    const OLD = { llmux: { baseUrl: 'http://x:9', apiKey: 'k' } };
    const modeOf = (file: string) => fs.statSync(file).mode & 0o777;

    it('keeps the file and its .bak readable by the owner only, whatever they were before', () => {
      fs.writeFileSync(storePath, JSON.stringify(OLD), { mode: 0o644 });
      useSettingsFile(storePath);
      setLlmuxSettings({ apiKey: 'k2' });
      expect(modeOf(storePath)).toBe(0o600);
      expect(modeOf(`${storePath}.bak`)).toBe(0o600);
    });

    it("leaves the data directory's own mode alone", () => {
      fs.chmodSync(dir, 0o755);
      setLlmuxSettings({ apiKey: 'k2' });
      expect(modeOf(dir)).toBe(0o755);
    });

    it('a save that fails throws, and the settings in use stay the old ones', () => {
      fs.writeFileSync(storePath, JSON.stringify(OLD));
      useSettingsFile(storePath);
      disk.full = true;
      expect(() => setLlmuxSettings({ baseUrl: 'http://y:9', apiKey: 'secret-new' })).toThrow(
        /auth-runtime\.json.*ENOSPC/,
      );
      expect(settings.settings()).toEqual(OLD.llmux);
      expect(JSON.parse(fs.readFileSync(storePath, 'utf-8'))).toEqual(OLD);
    });

    it('names neither the key nor the folder in the error an admin is shown', () => {
      disk.full = true;
      let message = '';
      try {
        setLlmuxSettings({ apiKey: 'secret-new' });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).not.toBe('');
      expect(message).not.toContain('secret-new');
      expect(message).not.toContain(dir);
    });

    it('works through a data directory that is a symlink, and through a symlinked file', () => {
      const link = path.join(dir, 'link');
      fs.mkdirSync(path.join(dir, 'real'));
      fs.symlinkSync(path.join(dir, 'real'), link);
      useSettingsFile(path.join(link, 'auth-runtime.json'));
      setLlmuxSettings({ apiKey: 'k2' });
      useSettingsFile(path.join(link, 'auth-runtime.json'));
      expect(settings.settings().apiKey).toBe('k2');

      fs.writeFileSync(path.join(dir, 'elsewhere.json'), JSON.stringify(OLD));
      fs.symlinkSync(path.join(dir, 'elsewhere.json'), storePath);
      useSettingsFile(storePath);
      expect(settings.settings()).toEqual(OLD.llmux);
      setLlmuxSettings({ apiKey: 'k3' });
      expect(fs.lstatSync(storePath).isSymbolicLink()).toBe(true);
      const kept = JSON.parse(fs.readFileSync(path.join(dir, 'elsewhere.json'), 'utf-8'));
      expect(kept.llmux).toEqual({ ...OLD.llmux, apiKey: 'k3' });
    });
  });

  describe('a damaged file', () => {
    const SAVED = { baseUrl: 'http://x:9', apiKey: 'k' };

    it.each([
      '{not json',
      '',
      '[]',
      'null',
      '{"llmux":"text"}',
    ])('(%s) gives back the last save from its .bak, and can be saved over again', (content) => {
      setLlmuxSettings({ baseUrl: 'http://old:9', apiKey: 'old' });
      setLlmuxSettings(SAVED);
      fs.writeFileSync(storePath, content);
      useSettingsFile(storePath);
      expect(settings.settings()).toEqual(SAVED);

      setLlmuxSettings({ apiKey: 'k2' });
      useSettingsFile(storePath);
      expect(settings.settings()).toEqual({ ...SAVED, apiKey: 'k2' });
    });

    it('with no .bak is not saved over: the save throws and the file stays for an operator', () => {
      const damaged = '{"llmux":{"baseUrl":"http://x:9","apiKey":"only-copy"';
      fs.writeFileSync(storePath, damaged);
      useSettingsFile(storePath);
      expect(settings.settings()).toEqual({ baseUrl: 'http://localhost:3456', apiKey: 'llmux-local' });
      expect(() => setLlmuxSettings({ baseUrl: 'http://y:9' })).toThrow(/auth-runtime\.json/);
      expect(settings.settings().baseUrl).toBe('http://localhost:3456');
      expect(fs.readFileSync(storePath, 'utf-8')).toBe(damaged);
    });

    it('repaired by an operator, the next change builds on what it says — no restart needed', () => {
      fs.writeFileSync(storePath, '{not json');
      useSettingsFile(storePath);
      expect(settings.settings().apiKey).toBe('llmux-local');
      fs.writeFileSync(storePath, JSON.stringify({ mode: 'llmux', llmux: SAVED }));
      setLlmuxSettings({ baseUrl: 'http://y:9' });
      expect(settings.settings()).toEqual({ baseUrl: 'http://y:9', apiKey: 'k' });
      expect(JSON.parse(fs.readFileSync(storePath, 'utf-8')).mode).toBe('llmux');
    });
  });

  it('settings() returns a defensive copy', () => {
    settings.settings().baseUrl = 'http://mutated';
    expect(settings.settings().baseUrl).toBe('http://localhost:3456');
  });

  it('writes the mode an older build looks for, and keeps one that is there', () => {
    settings.update({ baseUrl: 'http://localhost:4000' });
    expect(JSON.parse(fs.readFileSync(storePath, 'utf-8')).mode).toBe('llmux');
    fs.writeFileSync(storePath, JSON.stringify({ mode: 'ccp', llmux: {} }));
    fs.rmSync(`${storePath}.bak`, { force: true });
    useSettingsFile(storePath);
    settings.update({ baseUrl: 'http://localhost:4001' });
    expect(JSON.parse(fs.readFileSync(storePath, 'utf-8')).mode).toBe('ccp');
  });

  it('logs the address without the login in it', () => {
    const info = vi.spyOn(log, 'info');
    settings.update({ baseUrl: 'https://bot:pass@llmux.example.com:8443/?token=t' });
    useSettingsFile(storePath);
    settings.settings();
    const lines = info.mock.calls.map(([line]) => String(line));
    expect(lines.filter((line) => line.includes('baseUrl=https://llmux.example.com:8443'))).toHaveLength(2);
    expect(lines.join()).not.toMatch(/pass|token/);
    info.mockRestore();
  });

  describe('adminKey (control-plane credential)', () => {
    let originalLlmuxConfig: string | undefined;
    let originalXdg: string | undefined;

    beforeEach(() => {
      originalLlmuxConfig = process.env.LLMUX_CONFIG;
      originalXdg = process.env.XDG_CONFIG_HOME;
      delete process.env.LLMUX_CONFIG;
      // Point the second candidate (`$XDG_CONFIG_HOME/llmux.json`) at an empty
      // temp dir so a real llmux install on the host cannot leak in.
      process.env.XDG_CONFIG_HOME = dir;
    });

    afterEach(() => {
      if (originalLlmuxConfig === undefined) delete process.env.LLMUX_CONFIG;
      else process.env.LLMUX_CONFIG = originalLlmuxConfig;
      if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = originalXdg;
    });

    it('returns an operator-set key as-is — no llmux config file is consulted', () => {
      // Reading a malformed file is logged, so no line means the file was left alone.
      const llmuxConfig = path.join(dir, 'llmux.json');
      fs.writeFileSync(llmuxConfig, '{not json');
      process.env.LLMUX_CONFIG = llmuxConfig;
      const warn = vi.spyOn(log, 'warn');
      setLlmuxSettings({ apiKey: 'operator-key' });
      expect(settings.adminKey()).toBe('operator-key');
      expect(warn).not.toHaveBeenCalled();

      useSettingsFile(path.join(dir, 'none.json'));
      settings.adminKey();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(llmuxConfig));
    });

    it.each([
      ['is missing', null],
      ['is malformed', '{not json'],
      ['has no key', '{"proxy":{}}'],
    ])('LLMUX_CONFIG is the only file asked, also when it %s', (_what, content) => {
      fs.writeFileSync(path.join(dir, 'llmux.json'), JSON.stringify({ proxy: { api_key: 'another-llmux' } }));
      const llmuxConfig = path.join(dir, 'chosen.json');
      if (content !== null) fs.writeFileSync(llmuxConfig, content);
      process.env.LLMUX_CONFIG = llmuxConfig;
      expect(settings.adminKey()).toBe('llmux-local');
    });

    it('without LLMUX_CONFIG the file is $XDG_CONFIG_HOME/llmux.json', () => {
      fs.writeFileSync(path.join(dir, 'llmux.json'), JSON.stringify({ proxy: { api_key: 'from-xdg' } }));
      expect(settings.adminKey()).toBe('from-xdg');
    });

    it('falls back to the co-located llmux config key when the operator left the placeholder', () => {
      const llmuxConfig = path.join(dir, 'llmux.json');
      fs.writeFileSync(llmuxConfig, JSON.stringify({ proxy: { api_key: 'admin-from-llmux-config' } }));
      process.env.LLMUX_CONFIG = llmuxConfig;
      expect(settings.settings().apiKey).toBe('llmux-local'); // placeholder
      expect(settings.adminKey()).toBe('admin-from-llmux-config');
    });

    it('falls back to the co-located llmux config key with the value the setup guide used to give, too', () => {
      const llmuxConfig = path.join(dir, 'llmux.json');
      fs.writeFileSync(llmuxConfig, JSON.stringify({ proxy: { api_key: 'admin-from-llmux-config' } }));
      process.env.LLMUX_CONFIG = llmuxConfig;
      settings.update({ apiKey: 'anything' });
      expect(settings.adminKey()).toBe('admin-from-llmux-config');
    });

    it('keeps the placeholder when no llmux config file yields a key', () => {
      process.env.LLMUX_CONFIG = path.join(dir, 'does-not-exist.json');
      expect(settings.adminKey()).toBe('llmux-local');
    });

    it('never hands the LOCAL llmux config key to a remote baseUrl', () => {
      // The config file describes the daemon on THIS host, and callers send
      // whatever this returns to whatever baseUrl points at — so a remote
      // target must be configured with its own key instead.
      const llmuxConfig = path.join(dir, 'llmux.json');
      fs.writeFileSync(llmuxConfig, JSON.stringify({ proxy: { api_key: 'local-admin-secret' } }));
      process.env.LLMUX_CONFIG = llmuxConfig;

      // Every name but this machine's own stays without it, also one that starts like its address.
      for (const baseUrl of ['http://10.0.0.5:3456', 'http://127.example.com:3456', 'http://localhost.example.com']) {
        setLlmuxSettings({ baseUrl });
        expect(settings.adminKey()).toBe('llmux-local');
        expect(settings.adminKey(baseUrl)).toBe('llmux-local');
      }

      // Every spelling of loopback unlocks it (the whole list: loopback.test.ts).
      for (const baseUrl of [
        'http://127.0.0.1:3456',
        'http://127.5.5.5:3456',
        'http://[::1]:3456',
        'http://localhost.:3456',
        'http://[::ffff:127.0.0.1]:3456',
        'http://0.0.0.0:3456',
      ]) {
        setLlmuxSettings({ baseUrl });
        expect(settings.adminKey()).toBe('local-admin-secret');
      }

      // An unparseable baseUrl is NOT loopback.
      setLlmuxSettings({ baseUrl: 'not a url' });
      expect(settings.adminKey()).toBe('llmux-local');
    });

    it("an operator's own key goes to a remote llmux, never this machine's", () => {
      const llmuxConfig = path.join(dir, 'llmux.json');
      fs.writeFileSync(llmuxConfig, JSON.stringify({ proxy: { api_key: 'local-admin-secret' } }));
      process.env.LLMUX_CONFIG = llmuxConfig;
      setLlmuxSettings({ baseUrl: 'http://10.0.0.5:3456', apiKey: 'their-admin-key' });
      expect(settings.adminKey()).toBe('their-admin-key');
      expect(settings.adminKey('http://10.0.0.5:3456')).toBe('their-admin-key');
    });

    it('gates on the REQUEST destination, not the persisted setting', () => {
      // llmux-client takes a per-request baseUrl override (the Settings modal
      // probes a CANDIDATE url), so a loopback setting must not unlock the
      // local secret for a request that actually leaves this host.
      const llmuxConfig = path.join(dir, 'llmux.json');
      fs.writeFileSync(llmuxConfig, JSON.stringify({ proxy: { api_key: 'local-admin-secret' } }));
      process.env.LLMUX_CONFIG = llmuxConfig;

      setLlmuxSettings({ baseUrl: 'http://localhost:3456' });
      expect(settings.adminKey('http://10.0.0.5:3456')).toBe('llmux-local');
      expect(settings.adminKey()).toBe('local-admin-secret');

      // Converse: a remote live setting still allows an explicit loopback target.
      setLlmuxSettings({ baseUrl: 'http://10.0.0.5:3456' });
      expect(settings.adminKey('http://127.0.0.1:3456')).toBe('local-admin-secret');
      expect(settings.adminKey()).toBe('llmux-local');
    });
  });
});
