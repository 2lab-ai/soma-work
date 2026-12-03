/**
 * The registration switch (#1529, .prd/42 §7): `config.json` `remoteNodes: { registration, publicUrl }`. Off unless
 * `registration` is exactly `true` and `publicUrl` is a main origin a node can dial — anything else is off with a
 * warning, never half on.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  getRemoteNodesConfig,
  isNodeRegistrationOn,
  normalizePublicUrl,
  parseRemoteNodesConfig,
  setRemoteNodesConfig,
} from '../remote-nodes-config';

afterEach(() => setRemoteNodesConfig({ registration: false }));

describe('remoteNodes config', () => {
  it('is off when the section is absent, and the process starts off', () => {
    expect(parseRemoteNodesConfig(undefined)).toEqual({ registration: false, dispatch: false });
    expect(getRemoteNodesConfig()).toEqual({ registration: false, dispatch: false });
    expect(isNodeRegistrationOn()).toBe(false);
  });

  it('is on with registration true and an https origin (trailing slash dropped)', () => {
    const warnings: string[] = [];
    const parsed = parseRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example.com/' }, (m) =>
      warnings.push(m),
    );
    expect(parsed).toEqual({ registration: true, dispatch: false, publicUrl: 'https://soma.example.com' });
    expect(warnings).toEqual([]);
    setRemoteNodesConfig(parsed);
    expect(isNodeRegistrationOn()).toBe(true);
  });

  it('plain http only for this machine', () => {
    expect(normalizePublicUrl('http://127.0.0.1:33000')).toBe('http://127.0.0.1:33000');
    expect(normalizePublicUrl('http://localhost:3000/')).toBe('http://localhost:3000');
    expect(normalizePublicUrl('http://soma.example.com')).toBeUndefined();
  });

  it('refuses a publicUrl with a path, query, fragment or credentials, or that is not a URL', () => {
    for (const bad of [
      'https://soma.example.com/app',
      'https://soma.example.com/?x=1',
      'https://soma.example.com/#a',
      'https://user:pw@soma.example.com',
      'ftp://soma.example.com',
      'soma.example.com',
      '',
      42,
      null,
    ]) {
      expect(normalizePublicUrl(bad), String(bad)).toBeUndefined();
    }
  });

  it('registration without a usable publicUrl stays off, with a warning that names the key', () => {
    for (const publicUrl of [undefined, 'not a url', 'http://soma.example.com']) {
      const warnings: string[] = [];
      expect(parseRemoteNodesConfig({ registration: true, publicUrl }, (m) => warnings.push(m))).toEqual({
        registration: false,
        dispatch: false,
      });
      expect(warnings.join('\n')).toContain('remoteNodes.publicUrl');
    }
  });

  it('anything but the boolean true is off; a malformed section warns', () => {
    for (const registration of ['true', 1, 'yes', null]) {
      const warnings: string[] = [];
      expect(
        parseRemoteNodesConfig({ registration, publicUrl: 'https://soma.example.com' }, (m) => warnings.push(m)),
      ).toEqual({ registration: false, dispatch: false });
      expect(warnings.join('\n')).toContain('remoteNodes.registration');
    }
    expect(parseRemoteNodesConfig({ registration: false, publicUrl: 'https://x.example.com' })).toEqual({
      registration: false,
      dispatch: false,
    });
    const warnings: string[] = [];
    expect(parseRemoteNodesConfig(['registration'], (m) => warnings.push(m))).toEqual({
      registration: false,
      dispatch: false,
    });
    expect(warnings).toHaveLength(1);
  });

  it('dispatch (#1534, RN-5) takes effect with registration on; alone, or not a boolean, it is off with a warning', () => {
    const warnings: string[] = [];
    expect(
      parseRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example.com', dispatch: true }, (m) =>
        warnings.push(m),
      ),
    ).toEqual({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' });
    expect(warnings).toEqual([]);
    expect(parseRemoteNodesConfig({ dispatch: true }, (m) => warnings.push(m))).toEqual({
      registration: false,
      dispatch: false,
    });
    expect(warnings.join('\n')).toContain('remoteNodes.dispatch');
  });
});
