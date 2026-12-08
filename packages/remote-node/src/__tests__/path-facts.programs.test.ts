/**
 * RN-9 (#1540, review K4) — a path-facts call may ask the node where it runs programs from outside the sandbox
 * (`programs`: its CLI's PATH folders, the agent's Node.js and entry point, the CLI's settings folder, the folders of
 * links on the way to them and where they land — `programFolders` on the node): the main side refuses a checkout that
 * holds or lies inside one at choose time, as the node's spawn would. The answer is a short list of absolute paths;
 * anything else is incomplete.
 */
import { describe, expect, it } from 'vitest';
import {
  decodePathFactsAnswer,
  decodePathFactsQuery,
  encodePathFactsAnswer,
  encodePathFactsQuery,
  MAX_PROGRAM_FOLDERS,
  PathFactsError,
} from '../path-facts';

describe('RN-9 — the node’s program folders as a path fact', () => {
  it('a query may ask for them; the answer round-trips as absolute paths', () => {
    const query = { paths: ['/Users/me/src/repo'], programs: true };
    const params = encodePathFactsQuery(query);
    expect(params.programs).toBe('1');
    expect(decodePathFactsQuery(params)).toEqual(query);
    const fact = {
      lstat: { kind: 'directory' as const, nlink: 1 },
      stat: { kind: 'directory' as const, nlink: 1 },
      real: '/Users/me/src/repo',
      realLoose: '/Users/me/src/repo',
    };
    const answer = encodePathFactsAnswer(query, { paths: [fact], programs: ['/usr/bin', '/Users/me/.local/bin'] });
    expect(decodePathFactsAnswer(answer, query).programs).toEqual(['/usr/bin', '/Users/me/.local/bin']);
  });

  it.each([
    ['not a list', JSON.stringify('/usr/bin')],
    ['a relative path', JSON.stringify(['bin'])],
    ['too many', JSON.stringify(Array.from({ length: MAX_PROGRAM_FOLDERS + 1 }, (_, i) => `/p${i}`))],
    ['missing', undefined],
  ])('an answer whose programs is %s is incomplete', (_what, programs) => {
    const query = { paths: [] as string[], programs: true };
    const result: Record<string, string> = programs === undefined ? {} : { programs };
    expect(() => decodePathFactsAnswer(result, query)).toThrow(PathFactsError);
  });

  it('a node answering programs nobody asked for is incomplete', () => {
    const query = { paths: [] as string[], home: true };
    expect(() => decodePathFactsAnswer({ home: '/Users/me', programs: '[]' }, query)).toThrow(PathFactsError);
  });
});

describe("RN-9 (review K4') — where the PATH's programs lead, near a place", () => {
  it('a query names the place; the answer round-trips, at most the cap (any one refuses)', () => {
    const query = decodePathFactsQuery(encodePathFactsQuery({ paths: [], programLinks: '/n/src/repo' }));
    expect(query).toEqual({ paths: [], programLinks: '/n/src/repo' });
    const many = Array.from({ length: MAX_PROGRAM_FOLDERS + 5 }, (_, i) => `/n/src/repo/t${i}`);
    const answer = decodePathFactsAnswer(encodePathFactsAnswer(query, { paths: [], programLinks: many }), query);
    expect(answer.programLinks).toEqual(many.slice(0, MAX_PROGRAM_FOLDERS));
  });

  it('an answer without them, or with a relative one, is incomplete', () => {
    const query = { paths: [], programLinks: '/n/src/repo' };
    expect(() => decodePathFactsAnswer({}, query)).toThrow(/incomplete/);
    expect(() => decodePathFactsAnswer({ programLinks: JSON.stringify(['tools']) }, query)).toThrow();
  });
});

describe("RN-9 (review K7') — where the protected places lead, near a place", () => {
  it('a query names the place; the answer round-trips; leaving it out is incomplete', () => {
    const query = decodePathFactsQuery(encodePathFactsQuery({ paths: [], protectedLinks: '/n/src/dotfiles' }));
    expect(query).toEqual({ paths: [], protectedLinks: '/n/src/dotfiles' });
    const targets = ['/n/src/dotfiles/zsh/zshrc'];
    // Review R3 R5 — with the protected places the node could not walk in full.
    const unseen = ['/n/home/.config/fish'];
    // Review R6 N2 — and the folders a `..` on their way leaves.
    const left = ['/n/src/dotfiles/sub'];
    const answer = decodePathFactsAnswer(
      encodePathFactsAnswer(query, {
        paths: [],
        protectedLinks: targets,
        protectedUnseen: unseen,
        protectedLeft: left,
      }),
      query,
    );
    expect(answer.protectedLinks).toEqual(targets);
    expect(answer.protectedUnseen).toEqual(unseen);
    expect(answer.protectedLeft).toEqual(left);
    expect(() => decodePathFactsAnswer({}, query)).toThrow(/incomplete/);
    expect(() => decodePathFactsAnswer({ protectedLinks: JSON.stringify(targets) }, query)).toThrow(/incomplete/);
    expect(() =>
      decodePathFactsAnswer(
        { protectedLinks: JSON.stringify(targets), protectedUnseen: JSON.stringify(unseen) },
        query,
      ),
    ).toThrow(/incomplete/);
  });

  // Review R7 P1 · P2 — the folders a `..` leaves are named strictly inside the scope asked (the allowed root; by default
  // the place) before any cap, and more than one answer names is incomplete; the targets at or above the place come
  // first, so a cap never drops one that refuses it.
  const deep = `/${Array.from({ length: 70 }, (_, i) => `d${i}`).join('/')}`;
  const ancestors = Array.from(
    { length: 70 },
    (_, i) => `/${Array.from({ length: i + 1 }, (__, j) => `d${j}`).join('/')}`,
  );

  it('review R7 P2: a deep root — the one folder strictly inside it is named though many ancestors come first', () => {
    const query = decodePathFactsQuery(encodePathFactsQuery({ paths: [], protectedLinks: deep }));
    const answer = decodePathFactsAnswer(
      encodePathFactsAnswer(query, {
        paths: [],
        protectedLinks: [...ancestors.map((a) => `${a}-x/f`), ...ancestors.slice(0, 3)],
        protectedUnseen: [],
        protectedLeft: [...ancestors, `${deep}/inner`],
      }),
      query,
    );
    expect(answer.protectedLeft).toEqual([`${deep}/inner`]);
    // The targets holding the place come first: none is dropped by the cap.
    expect(answer.protectedLinks).toEqual(expect.arrayContaining(ancestors.slice(0, 3)));
  });

  it('review R7 P2: more folders strictly inside the scope than one answer names — incomplete', () => {
    const query = decodePathFactsQuery(encodePathFactsQuery({ paths: [], protectedLinks: '/n/src' }));
    const many = Array.from({ length: 65 }, (_, i) => `/n/src/f${i}`);
    expect(() =>
      encodePathFactsAnswer(query, { paths: [], protectedLinks: [], protectedUnseen: [], protectedLeft: many }),
    ).toThrow(/incomplete/);
  });

  it('review R7 P1: the scope of the folders a `..` leaves is asked apart (the allowed root), and round-trips', () => {
    const query = decodePathFactsQuery(
      encodePathFactsQuery({ paths: [], protectedLinks: '/n/src/project', protectedLeftIn: '/n/src' }),
    );
    expect(query).toEqual({ paths: [], protectedLinks: '/n/src/project', protectedLeftIn: '/n/src' });
    const answer = decodePathFactsAnswer(
      encodePathFactsAnswer(query, {
        paths: [],
        protectedLinks: [],
        protectedUnseen: [],
        protectedLeft: ['/n/src', '/n/src/other', '/n/elsewhere/x'],
      }),
      query,
    );
    expect(answer.protectedLeft).toEqual(['/n/src/other']);
    expect(() => decodePathFactsQuery({ protectedLeftIn: '/n/src' })).toThrow();
  });
});
