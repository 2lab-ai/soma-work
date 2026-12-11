/**
 * RN-9 (#1540, review K4') — where the programs of the CLI's PATH really are: a PATH folder holding a link whose target
 * (or a link on its way) lies in a checkout makes that checkout one the node runs programs from — at choose time (the
 * node answers `programLinks` near the checkout) and at the spawn (the profile refuses, naming the folder).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_PATH_FOLDER_ENTRIES, overlapping, PATH_LINKS_TIME_MS, pathLinkFolders } from '../node-env';
import { materializeProfile } from '../node-profile';
import { agentHomeOf, agentPaths } from '../paths';

let base: string;
let bin: string;
let repo: string;

beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn9-path-links-')));
  bin = path.join(base, 'bin');
  repo = path.join(base, 'src', 'repo');
  fs.mkdirSync(path.join(repo, 'tools'), { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(repo, 'tools', 'fmt'), '#!/bin/sh\n', { mode: 0o755 });
  // A program on the PATH that is a link into the owner's checkout (a "dev install").
  fs.symlinkSync(path.join(repo, 'tools', 'fmt'), path.join(bin, 'fmt'));
  // A plain program, and a link to a system one.
  fs.writeFileSync(path.join(bin, 'plain'), '#!/bin/sh\n', { mode: 0o755 });
  fs.symlinkSync('/bin/sh', path.join(bin, 'sh-link'));
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe("review K4' — the PATH's links, followed", () => {
  it('names the folder a PATH link lands in; a checkout holding it overlaps, one elsewhere does not', () => {
    const folders = pathLinkFolders(`${bin}:relative/bin:`);
    expect(folders).toContain(path.join(repo, 'tools'));
    expect(folders).toContain(path.dirname(fs.realpathSync('/bin/sh')));
    expect(overlapping(folders, repo)).toEqual([path.join(repo, 'tools')]);
    expect(overlapping(folders, path.join(base, 'src', 'other'))).toEqual([]);
  });

  it('a link that does not resolve names the folder its target would be in (a turn could make the file)', () => {
    const dangling = path.join(base, 'bin-dangling');
    fs.mkdirSync(dangling);
    fs.symlinkSync(path.join(repo, 'later', 'tool'), path.join(dangling, 'tool'));
    expect(overlapping(pathLinkFolders(dangling), repo)).toEqual([path.join(repo, 'later')]);
  });

  it('a folder that cannot be listed, or holds too many entries, is not fully seen: `/` (fails closed)', () => {
    expect(pathLinkFolders(path.join(base, 'missing'))).toEqual(['/']);
    const crowded = path.join(base, 'crowded');
    fs.mkdirSync(crowded);
    for (let i = 0; i <= MAX_PATH_FOLDER_ENTRIES; i += 1) fs.writeFileSync(path.join(crowded, `p${i}`), '');
    expect(pathLinkFolders(crowded)).toEqual(['/']);
  });

  it('a look past the time limit is not fully seen: `/`', () => {
    let t = 0;
    const clock = () => {
      t += 2 * PATH_LINKS_TIME_MS;
      return t;
    };
    const fresh = path.join(base, 'bin-slow');
    fs.mkdirSync(fresh);
    fs.symlinkSync('/bin/sh', path.join(fresh, 'a'));
    expect(pathLinkFolders(fresh, clock)).toContain('/');
  });

  it('a link changed in the folder is seen at the next look (the folder changed)', () => {
    const later = path.join(base, 'bin-later');
    fs.mkdirSync(later);
    expect(overlapping(pathLinkFolders(later), repo)).toEqual([]);
    fs.symlinkSync(path.join(repo, 'tools', 'fmt'), path.join(later, 'fmt'));
    expect(overlapping(pathLinkFolders(later), repo)).toEqual([path.join(repo, 'tools')]);
  });

  // Review R3 R4 — a link behind a PATH link can be re-pointed while the PATH folder stays the same (its stamp too): the
  // spawn's look is always fresh; only the choose-time answer may reuse a folder's minute.
  it('review R3 R4: a link re-pointed behind a PATH link is seen at once by the spawn look (no reuse); choose time may reuse', () => {
    const chain = path.join(base, 'bin-chain');
    const mid = path.join(base, 'mid');
    fs.mkdirSync(chain);
    fs.mkdirSync(mid);
    fs.symlinkSync('/bin/sh', path.join(mid, 'tool'));
    fs.symlinkSync(path.join(mid, 'tool'), path.join(chain, 'tool'));
    expect(overlapping(pathLinkFolders(chain, Date.now, { reuse: true }), repo)).toEqual([]);
    fs.unlinkSync(path.join(mid, 'tool'));
    fs.symlinkSync(path.join(repo, 'tools', 'fmt'), path.join(mid, 'tool'));
    // The PATH folder itself did not change: the choose-time look may still answer from its minute …
    expect(overlapping(pathLinkFolders(chain, Date.now, { reuse: true }), repo)).toEqual([]);
    // … the spawn's (the default) never does.
    expect(overlapping(pathLinkFolders(chain), repo)).toEqual([path.join(repo, 'tools')]);
  });

  it('the spawn refuses a checkout holding one, naming the folder', async () => {
    const card = path.join(base, 'work', 'card');
    fs.mkdirSync(card, { recursive: true });
    await expect(
      materializeProfile({
        profile: { plugins: [], uploads: [] },
        folder: card,
        workRoot: path.join(base, 'work'),
        pluginsDir: path.join(base, 'plugins'),
        projectConfigDir: path.join(base, 'project-config'),
        checkout: repo,
        agentHome: agentHomeOf(agentPaths(path.join(base, 'agent-home'))),
        programFolders: overlapping(pathLinkFolders(bin), repo),
        read: async () => {
          throw new Error('nothing to read');
        },
      }),
    ).rejects.toThrow(path.join(repo, 'tools'));
  });
});
