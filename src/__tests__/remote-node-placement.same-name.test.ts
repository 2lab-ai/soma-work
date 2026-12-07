/**
 * Two of a person's nodes may share a name: a Mac installed again after a failed first try keeps the earlier row (it
 * never connected) next to the new one, both named after the host. Found by name, the node is then the one that is
 * online — `node default <name>` used to take the first (the old, offline row), so new cards fell back to the main
 * host. When the name cannot tell them apart (none online, or more than one), the answer asks for an id and lists them.
 * An id still finds exactly that node.
 */
import { describe, expect, it } from 'vitest';
import {
  findOwnNode,
  type RunLocationDefaults,
  setDefaultRunLocation,
  type UserNode,
  type UserNodeDirectory,
} from '../remote-node-placement';

const OWNER = 'U0OWNER';
const OLD: UserNode = { id: 'node_old', owner: OWNER, name: 'owner-mac', workRoot: '/Users/o/soma-work' };
const NEW: UserNode = { id: 'node_new', owner: OWNER, name: 'Owner-Mac', workRoot: '/Users/o/soma-work' };
const OTHER: UserNode = { id: 'node_other', owner: OWNER, name: 'build-box', workRoot: '/home/o/soma-work' };

function directoryOf(nodes: UserNode[], online: string[]): UserNodeDirectory {
  return {
    get: (id) => nodes.find((n) => n.id === id),
    ownedBy: (user) => nodes.filter((n) => n.owner === user),
    isOnline: (id) => online.includes(id),
    setSandbox: (id) => nodes.find((n) => n.id === id) as UserNode,
  };
}

describe('nodes that share a name', () => {
  it('by name, the online one is found — not the first (older, offline) row', () => {
    const found = findOwnNode(directoryOf([OLD, NEW, OTHER], ['node_new']), OWNER, 'owner-mac');
    expect(found).toMatchObject({ ok: true, node: { id: 'node_new' } });
  });

  it('node default <name> stores the online one', () => {
    const stored: Record<string, string | undefined> = {};
    const defaults: RunLocationDefaults = {
      get: (u) => stored[u],
      set: (u, id) => {
        stored[u] = id ?? undefined;
      },
    };
    const result = setDefaultRunLocation(directoryOf([OLD, NEW], ['node_new']), defaults, OWNER, 'OWNER-MAC');
    expect(result).toMatchObject({ ok: true, node: { id: 'node_new' } });
    expect(stored[OWNER]).toBe('node_new');
  });

  it('none of them online, or more than one: no guess — the answer asks for an id and lists each with its state', () => {
    const none = findOwnNode(directoryOf([OLD, NEW, OTHER], []), OWNER, 'owner-mac');
    expect(none.ok).toBe(false);
    expect(none.ok ? '' : none.reason).toContain('`node_old` ⚪');
    expect(none.ok ? '' : none.reason).toContain('`node_new` ⚪');
    expect(none.ok ? '' : none.reason).not.toContain('node_other');
    const both = findOwnNode(directoryOf([OLD, NEW, OTHER], ['node_old', 'node_new']), OWNER, 'owner-mac');
    expect(both.ok).toBe(false);
    expect(both.ok ? '' : both.reason).toContain('`node_old` 🟢');
    expect(both.ok ? '' : both.reason).toContain('`node_new` 🟢');
  });

  it('a state that cannot be read is unknown, not offline: one online and one unreadable asks for an id (❔)', () => {
    const dir = directoryOf([OLD, NEW], ['node_new']);
    const found = findOwnNode(
      {
        ...dir,
        isOnline: (id) => {
          if (id === 'node_old') throw new Error('hub gone');
          return dir.isOnline(id);
        },
      },
      OWNER,
      'owner-mac',
    );
    expect(found.ok).toBe(false);
    expect(found.ok ? '' : found.reason).toContain('`node_old` ❔');
    expect(found.ok ? '' : found.reason).toContain('`node_new` 🟢');
  });

  it('someone else\u2019s node of the same name, online, is never taken', () => {
    const theirs: UserNode = { id: 'node_theirs', owner: 'U0OTHER', name: 'owner-mac', workRoot: '/Users/t/soma-work' };
    const leaky: UserNodeDirectory = { ...directoryOf([OLD, theirs], ['node_theirs']), ownedBy: () => [OLD, theirs] };
    expect(findOwnNode(leaky, OWNER, 'owner-mac')).toMatchObject({ ok: true, node: { id: 'node_old' } });
    expect(findOwnNode(leaky, OWNER, 'node_theirs').ok).toBe(false);
  });

  it('an id finds exactly that node, online or not — even when another node is named like that id', () => {
    const shadow: UserNode = { id: 'node_shadow', owner: OWNER, name: 'node_old', workRoot: '/Users/o/x' };
    expect(findOwnNode(directoryOf([OLD, NEW, shadow], ['node_new', 'node_shadow']), OWNER, 'node_old')).toMatchObject({
      ok: true,
      node: { id: 'node_old' },
    });
    // And the list a bare command answers with gives every id, so a name that reads like an id is no trap.
    const listing = findOwnNode(directoryOf([OLD, shadow], []), OWNER, undefined);
    expect(listing.ok ? '' : listing.reason).toContain('`node_old` `node_shadow`');
  });

  it('the settings page sends ids: with exactId a name is not looked up', () => {
    const stored: Record<string, string | undefined> = {};
    const defaults: RunLocationDefaults = {
      get: (u) => stored[u],
      set: (u, id) => {
        stored[u] = id ?? undefined;
      },
    };
    const result = setDefaultRunLocation(directoryOf([NEW], ['node_new']), defaults, OWNER, 'owner-mac', {
      exactId: true,
    });
    expect(result.ok).toBe(false);
    expect(stored[OWNER]).toBeUndefined();
    expect(
      setDefaultRunLocation(directoryOf([NEW], ['node_new']), defaults, OWNER, 'node_new', { exactId: true }),
    ).toMatchObject({ ok: true });
  });

  it('no name given and several nodes: the list says each id and state', () => {
    const found = findOwnNode(directoryOf([OLD, NEW], ['node_new']), OWNER, undefined);
    expect(found.ok).toBe(false);
    const reason = found.ok ? '' : found.reason;
    expect(reason).toContain('node_old');
    expect(reason).toContain('node_new');
  });
});
