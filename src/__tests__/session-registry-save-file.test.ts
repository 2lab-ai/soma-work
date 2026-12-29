/**
 * How sessions.json is written: record by record into a temp file that then replaces it (#612 R4).
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = '/tmp/soma-work-session-save-file-test';
const FILE = path.join(TEST_DIR, 'sessions.json');

vi.mock(import('../env-paths'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, DATA_DIR: '/tmp/soma-work-session-save-file-test' };
});

import { SessionRegistry } from '../session-registry';

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

function registryOf(count: number): SessionRegistry {
  const registry = new SessionRegistry();
  for (let i = 1; i <= count; i++) {
    const session = registry.createSession('U1', 'Tester', 'C1', `17${i}.001`);
    session.sessionId = `sess-${i}`;
    session.title = `세션 ${i} 😀 "따옴표"`;
    session.links = { issue: LINK };
    session.instructions = [{ text: '첫 줄\n둘째 줄' }] as never;
    session.starred = true;
  }
  return registry;
}

const LINK = { type: 'issue', url: 'https://example.com/issues/1', label: '#1' } as never;

const tempFiles = () => fs.readdirSync(TEST_DIR).filter((name) => name.endsWith('.tmp'));

describe('sessions.json', () => {
  it('holds every session, reads back the same, and keeps its access mode', () => {
    const registry = registryOf(300);
    registry.saveSessions();
    expect(fs.statSync(FILE).mode & 0o777).toBe(0o600);
    fs.chmodSync(FILE, 0o640);
    const stringify = vi.spyOn(JSON, 'stringify');
    registry.saveSessions();
    const lists = stringify.mock.calls.filter(([value]) => Array.isArray(value) && value.length >= 300);
    stringify.mockRestore();
    expect(lists, 'one string of every session').toEqual([]);

    const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    expect(saved).toHaveLength(300);
    for (const [i, record] of saved.entries()) {
      expect(record).toMatchObject({
        ownerId: 'U1',
        ownerName: 'Tester',
        channelId: 'C1',
        threadTs: `17${i + 1}.001`,
        sessionId: `sess-${i + 1}`,
        title: `세션 ${i + 1} 😀 "따옴표"`,
        links: { issue: LINK },
        instructions: [{ text: '첫 줄\n둘째 줄' }],
        starred: true,
        displayLangTold: false,
      });
    }
    expect(fs.statSync(FILE).mode & 0o777).toBe(0o640);
    expect(tempFiles()).toEqual([]);
    expect(new SessionRegistry().loadSessions()).toBe(300);
  });

  it('is written once, after the event, for the changes a first message makes', async () => {
    const registry = registryOf(3);
    const save = vi.spyOn(registry, 'saveSessions');
    const change = (i: number) => {
      registry.noteSessionLinks(
        'C1',
        `17${i}.001`,
        [{ ...(LINK as object), url: `https://example.com/pull/${i}` }] as never,
        'always',
      );
      registry.transitionToMain('C1', `17${i}.001`, 'default');
    };
    change(1);
    await Promise.resolve();
    change(2);
    expect(save).not.toHaveBeenCalled();
    await new Promise(setImmediate);
    expect(save).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    expect(saved.map((record: { state?: string }) => record.state)).toEqual(['MAIN', 'MAIN', 'INITIALIZING']);

    // A save in between has the change already; the next change is saved again.
    change(3);
    registry.saveSessions();
    await new Promise(setImmediate);
    expect(save).toHaveBeenCalledTimes(2);
    registry.noteSessionLinks(
      'C1',
      '171.001',
      [{ ...(LINK as object), url: 'https://example.com/issues/9' }] as never,
      'always',
    );
    await new Promise(setImmediate);
    expect(save).toHaveBeenCalledTimes(3);
  });

  it('gets a transition that comes with no other change', async () => {
    const registry = registryOf(1);
    registry.transitionToMain('C1', '171.001', 'default');
    await new Promise(setImmediate);
    expect(JSON.parse(fs.readFileSync(FILE, 'utf8'))[0].state).toBe('MAIN');
  });

  it('still gets a change whose save was queued when a save in between fails', async () => {
    const registry = registryOf(1);
    registry.transitionToMain('C1', '171.001', 'default');
    const session = registry.getSession('C1', '171.001') as unknown as Record<string, unknown>;
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    session.lastErrorContext = loop;
    expect(() => registry.saveSessionsOrThrow()).toThrow(/circular/i);
    session.lastErrorContext = undefined;
    await new Promise(setImmediate);
    expect(JSON.parse(fs.readFileSync(FILE, 'utf8'))[0].state).toBe('MAIN');
  });

  it('gets the source folders a message brought, once, after the event that brought them', async () => {
    const registry = registryOf(1);
    const save = vi.spyOn(registry, 'saveSessions');
    const folders = ['one', 'two'].map((name) => path.join(TEST_DIR, 'source', name));
    for (const folder of folders) {
      fs.mkdirSync(folder, { recursive: true });
      expect(registry.addSourceWorkingDir('C1', '171.001', folder)).toBe(true);
    }
    expect(save).not.toHaveBeenCalled();
    await new Promise(setImmediate);
    expect(save).toHaveBeenCalledTimes(1);

    const restarted = new SessionRegistry();
    restarted.loadSessions();
    expect(restarted.getSession('C1', '171.001')?.sourceWorkingDirs).toEqual(folders);
  });

  it('is an empty list when no session is kept', () => {
    new SessionRegistry().saveSessions();
    expect(JSON.parse(fs.readFileSync(FILE, 'utf8'))).toEqual([]);
  });

  it('stays as it was when a save fails after some records were written', () => {
    const registry = registryOf(300);
    registry.saveSessionsOrThrow();
    const before = fs.readFileSync(FILE, 'utf8');

    const last = registry.getSession('C1', '17300.001');
    if (!last) throw new Error('setup failed');
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    (last as unknown as Record<string, unknown>).lastErrorContext = loop;

    expect(() => registry.saveSessionsOrThrow()).toThrow(/circular/i);
    expect(fs.readFileSync(FILE, 'utf8')).toBe(before);
    expect(tempFiles()).toEqual([]);
  });
});
