import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setLlmuxSettings, settings, useSettingsFile } from './harness';

describe('the live llmux settings', () => {
  let dir: string;
  let storePath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-runtime-'));
    storePath = path.join(dir, 'auth-runtime.json');
    useSettingsFile(storePath);
  });

  afterEach(() => {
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

  it('settings() returns a defensive copy', () => {
    settings.settings().baseUrl = 'http://mutated';
    expect(settings.settings().baseUrl).toBe('http://localhost:3456');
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
      // Pointing LLMUX_CONFIG at a readable file proves it is NOT read: the
      // operator key wins outright.
      const llmuxConfig = path.join(dir, 'llmux.json');
      fs.writeFileSync(llmuxConfig, JSON.stringify({ proxy: { api_key: 'from-file' } }));
      process.env.LLMUX_CONFIG = llmuxConfig;
      setLlmuxSettings({ apiKey: 'operator-key' });
      expect(settings.adminKey()).toBe('operator-key');
    });

    it('falls back to the co-located llmux config key when the operator left the placeholder', () => {
      const llmuxConfig = path.join(dir, 'llmux.json');
      fs.writeFileSync(llmuxConfig, JSON.stringify({ proxy: { api_key: 'admin-from-llmux-config' } }));
      process.env.LLMUX_CONFIG = llmuxConfig;
      expect(settings.settings().apiKey).toBe('llmux-local'); // placeholder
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

      setLlmuxSettings({ baseUrl: 'http://10.0.0.5:3456' });
      expect(settings.adminKey()).toBe('llmux-local');

      // Loopback aliases do unlock it.
      for (const baseUrl of ['http://127.0.0.1:3456', 'http://127.5.5.5:3456', 'http://[::1]:3456']) {
        setLlmuxSettings({ baseUrl });
        expect(settings.adminKey()).toBe('local-admin-secret');
      }

      // An unparseable baseUrl is NOT loopback.
      setLlmuxSettings({ baseUrl: 'not a url' });
      expect(settings.adminKey()).toBe('llmux-local');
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
