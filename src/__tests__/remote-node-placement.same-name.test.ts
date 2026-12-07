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

  it('none of them online, or more than one: no guess — the answer asks for an id and lists each', () => {
    for (const online of [[], ['node_old', 'node_new']]) {
      const found = findOwnNode(directoryOf([OLD, NEW, OTHER], online), OWNER, 'owner-mac');
      expect(found.ok).toBe(false);
      const reason = found.ok ? '' : found.reason;
      expect(reason).toContain('node_old');
      expect(reason).toContain('node_new');
      expect(reason).not.toContain('node_other');
    }
  });

  it('an id finds exactly that node, online or not', () => {
    expect(findOwnNode(directoryOf([OLD, NEW], ['node_new']), OWNER, 'node_old')).toMatchObject({
      ok: true,
      node: { id: 'node_old' },
    });
  });

  it('no name given and the names repeat: the list says each id', () => {
    const found = findOwnNode(directoryOf([OLD, NEW], ['node_new']), OWNER, undefined);
    expect(found.ok).toBe(false);
    const reason = found.ok ? '' : found.reason;
    expect(reason).toContain('node_old');
    expect(reason).toContain('node_new');
  });
});
