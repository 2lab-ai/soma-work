/**
 * #1535 (RN-3) review round 1 of #1571 (astra P1 1) — setting the default run location never makes or changes anyone's
 * approval. The new-user gate (`runNewUserGate`) reads the same settings record: a person with no record yet is new
 * (a pending record is made and the admins are asked), a pending one is still pending, an accepted one passes. Saving
 * a default run location for a person with no record would make one with `accepted: true` (the store's
 * `patchUserSettings` default) — the person would pass the gate without an admin. So the location is saved only on a
 * record that exists, and its approval stays what it was.
 *
 * The real settings store on a scratch folder; the rule's own `setDefaultRunLocation` as the `node default` command and
 * the settings page call it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runNewUserGate } from '@soma/slack/pipeline/session-initializer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDefaultRunLocation, type UserNode, type UserNodeDirectory } from '../remote-node-placement';
import { UserSettingsStore } from '../user-settings-store';

const NEWCOMER = 'U0NEW1535';
const PENDING = 'U0PENDING1535';
const ACCEPTED = 'U0ACCEPTED1535';

const nodeOf = (owner: string): UserNode => ({
  id: `node_${owner}`,
  owner,
  name: `${owner}-mac`,
  workRoot: `/Users/${owner}/soma-work`,
});
const directory: UserNodeDirectory = {
  get: (id) => [NEWCOMER, PENDING, ACCEPTED].map(nodeOf).find((n) => n.id === id),
  ownedBy: (user) => [nodeOf(user)],
  isOnline: () => true,
  setSandbox: () => {
    throw new Error('unused');
  },
};

describe('the default run location never makes or changes an approval (astra P1 1)', () => {
  let dir: string;
  let store: UserSettingsStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-default-run-node-'));
    store = new UserSettingsStore(dir);
    store.createPendingUser(PENDING, 'pending');
    store.ensureUserExists(ACCEPTED, 'accepted');
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const defaults = () => ({
    get: (userId: string) => store.getUserDefaultRunNode(userId),
    set: (userId: string, nodeId: string | undefined) => store.setUserDefaultRunNode(userId, nodeId),
  });

  async function gate(user: string, settingsStore: UserSettingsStore = store) {
    const createPendingUser = vi.fn((u: string, n: string) => settingsStore.createPendingUser(u, n));
    const notifyAdmins = vi.fn(async () => undefined);
    const result = await runNewUserGate(
      {
        getUserSettings: (u) => settingsStore.getUserSettings(u),
        createPendingUser,
        notifyAdmins,
        postMessage: vi.fn(async () => ({ ts: '1' })),
        logger: { info: vi.fn(), debug: vi.fn(), error: vi.fn() },
      },
      { user, userName: user, channel: 'C1535', threadTs: '1.0' },
    );
    return { result, notifyAdmins };
  }

  it('a person with no settings record: nothing is saved, no record is made — the gate still finds them new', async () => {
    const set = setDefaultRunLocation(directory, defaults(), NEWCOMER, `node_${NEWCOMER}`);
    expect(set.ok).toBe(false);
    expect(store.getUserSettings(NEWCOMER)).toBeUndefined();
    expect(store.isUserAccepted(NEWCOMER)).toBe(false);
    // Read back from disk as a restart would: no record there either.
    expect(new UserSettingsStore(dir).getUserSettings(NEWCOMER)).toBeUndefined();
    const { result, notifyAdmins } = await gate(NEWCOMER);
    expect(result).toBe('new');
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
    // Clearing it (`node default main`) makes no record either.
    setDefaultRunLocation(directory, defaults(), 'U0OTHERNEW1535', null);
    expect(store.getUserSettings('U0OTHERNEW1535')).toBeUndefined();
  });

  it('a pending person: the location is saved and they stay pending', async () => {
    expect(setDefaultRunLocation(directory, defaults(), PENDING, `node_${PENDING}`).ok).toBe(true);
    expect(store.getUserDefaultRunNode(PENDING)).toBe(`node_${PENDING}`);
    expect(store.getUserSettings(PENDING)?.accepted).toBe(false);
    expect(new UserSettingsStore(dir).getUserSettings(PENDING)?.accepted).toBe(false);
    expect((await gate(PENDING)).result).toBe('pending');
  });

  it('an accepted person: the location is saved and cleared; they stay accepted', async () => {
    expect(setDefaultRunLocation(directory, defaults(), ACCEPTED, `node_${ACCEPTED}`).ok).toBe(true);
    expect(new UserSettingsStore(dir).getUserDefaultRunNode(ACCEPTED)).toBe(`node_${ACCEPTED}`);
    expect((await gate(ACCEPTED)).result).toBe('pass');
    expect(setDefaultRunLocation(directory, defaults(), ACCEPTED, null).ok).toBe(true);
    expect(store.getUserDefaultRunNode(ACCEPTED)).toBeUndefined();
    expect(store.getUserSettings(ACCEPTED)?.accepted).toBe(true);
  });
});
