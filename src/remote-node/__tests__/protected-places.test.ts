/**
 * RN-9 (#1540, review K7) — an allowed root or a checkout may not be, hold or lie inside a place the node runs or trusts
 * outside the sandbox: the home's startup and trust files (shell rc files, `~/.gitconfig`, LaunchAgents, `~/.ssh` …)
 * and its credential places (the gh login, cloud logins …) — the same list the main host keeps every session off
 * (`src/sandbox/admin-sandbox-profile.ts`), resolved against the node's home — and the system's launch folders. One
 * list (`@soma/remote-node/protected-places`) for the main side's judgment and the node's own check; this test holds it
 * to the host's.
 */
import { protectedPlaceOf, protectedPlacesOf } from '@soma/remote-node/protected-places';
import { describe, expect, it } from 'vitest';
import { credentialPaths, protectedWriteDenyRules } from '../../sandbox/admin-sandbox-profile';

const HOME = '/Users/me';

describe('RN-9 — the node’s protected places', () => {
  it('cover every startup, trust and credential place the main host protects in a home', () => {
    const places = protectedPlacesOf([HOME]);
    const host = [
      ...protectedWriteDenyRules({ roots: [], home: HOME })
        .map((rule) => /^Edit\(\/(.*?)(\/\*\*)?\)$/.exec(rule)?.[1])
        .filter((p): p is string => p !== undefined),
      ...credentialPaths(HOME),
    ];
    for (const p of host) expect(places, p).toContain(p);
    expect(places).toEqual(expect.arrayContaining(['/Library/LaunchAgents', '/Library/LaunchDaemons']));
  });

  it('each spelling of the home counts', () => {
    expect(protectedPlacesOf([HOME, '/private/Users/me'])).toEqual(
      expect.arrayContaining([`${HOME}/.ssh`, '/private/Users/me/.ssh']),
    );
  });

  it.each([
    ['is one', `${HOME}/.ssh`],
    ['holds one', `${HOME}/.config`],
    ['holds one (LaunchAgents)', `${HOME}/Library`],
    ['lies inside one', `${HOME}/Library/LaunchAgents/x`],
    ['is a startup file', `${HOME}/.zshrc`],
  ])('a folder that %s is named', (_what, p) => {
    expect(protectedPlaceOf(p, protectedPlacesOf([HOME]))).toEqual(expect.any(String));
  });

  it('an ordinary folder of the home is not', () => {
    expect(protectedPlaceOf(`${HOME}/src`, protectedPlacesOf([HOME]))).toBeUndefined();
    expect(protectedPlaceOf(`${HOME}/src/repo`, protectedPlacesOf([HOME]))).toBeUndefined();
  });
});
