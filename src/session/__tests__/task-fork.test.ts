/** A task made of another one: which part of its conversation goes along, and the copy the CLI resumes. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { encodeContextAnchor } from '@soma/slack/context-anchor';
import { findTranscriptPath } from '@soma/slack/pipeline/transcript-sanitizer';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { forkOf, isTaskFork, stageFork } from '../task-fork';

const SID = 'a1b2c3d4-0000-4000-8000-000000000001';
const U = '00000000-0000-4000-8000-000000000003';
const anchor = (epoch = 0) => encodeContextAnchor({ sid: SID, epoch, uuid: U });
let root: string;
let from: string;
const before = process.env.CLAUDE_CONFIG_DIR;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-fork-'));
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'config');
  from = path.join(root, 'config/projects/-old', `${SID}.jsonl`);
  fs.mkdirSync(path.dirname(from), { recursive: true });
  fs.writeFileSync(from, `{"a":1}\n{"uuid":"${U}","parentUuid":null}\n{"half`);
});
afterEach(() => {
  if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = before;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('forkOf', () => {
  it('goes up to the point that was chosen, else to the last whole step', () => {
    expect(forkOf({ sessionId: SID }, anchor())).toEqual({ sessionId: SID, uuid: U });
    expect(forkOf({ sessionId: SID, contextAnchor: anchor() })).toEqual({ sessionId: SID, uuid: U });
  });
  it('without such a step it ends before what is not finished yet, as it is when it is asked for', async () => {
    const said = (type: string, content: object[], over = {}) =>
      `${JSON.stringify({ type, message: { content }, ...over })}\n`;
    const first = said('user', [{ type: 'text', text: 'go' }]);
    fs.writeFileSync(from, first);
    expect(forkOf({ sessionId: SID })).toHaveProperty('why');
    const whole = first + said('assistant', [{ type: 'text', text: 'on it' }]);
    fs.writeFileSync(from, `${whole}${said('assistant', [{ type: 'tool_use', id: 't1' }])}{"half`);
    const fork = forkOf({ sessionId: SID });
    expect(fork).toEqual({ sessionId: SID, until: Buffer.byteLength(whole) });
    // A call that was cut off gets no result: what was said after it goes along.
    const cut = said('assistant', [{ type: 'tool_use', id: 't0' }]);
    const after =
      first +
      cut +
      said('user', [{ type: 'text', text: 'go on' }]) +
      said('assistant', [{ type: 'text', text: 'yes' }]);
    fs.writeFileSync(from, after);
    expect(forkOf({ sessionId: SID })).toEqual({ sessionId: SID, until: Buffer.byteLength(after) });
    // The task goes on while the copy waits for its turn.
    fs.writeFileSync(from, whole + said('assistant', [{ type: 'text', text: 'later' }]));
    const cwd = path.join(root, 'waits');
    fs.mkdirSync(cwd);
    await stageFork(fork as never, cwd);
    const folder = path.join(root, 'config/projects', fs.realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, '-'));
    expect(fs.readFileSync(path.join(folder, `${SID}.jsonl`), 'utf8')).toBe(whole);
  });
  it('says why there is none', () => {
    expect(forkOf({})).toHaveProperty('why');
    expect(forkOf({ sessionId: SID.replace('1', '2') })).toHaveProperty('why');
    expect(forkOf({ sessionId: SID, compactionCount: 1 }, anchor())).toHaveProperty('why');
    expect(forkOf({ sessionId: SID, nodePlacement: {} })).toHaveProperty('why');
  });
});

const V = '00000000-0000-4000-8000-000000000004';
const W = '00000000-0000-4000-8000-000000000005';
const line = (uuid: string, parentUuid: string | null, over = {}) =>
  `${JSON.stringify({ uuid, parentUuid, ...over })}\n`;

describe('a task that was taken back to an earlier point', () => {
  it('is copied from no step that was dropped', () => {
    fs.writeFileSync(from, line(U, null) + line(V, U) + line(W, U));
    const at = (uuid: string) => encodeContextAnchor({ sid: SID, epoch: 0, uuid });
    const source = { sessionId: SID, contextAnchor: at(W) };
    expect(forkOf(source, at(V))).toHaveProperty('why');
    expect(forkOf(source, at(U))).toEqual({ sessionId: SID, uuid: U });
  });

  it('a copy that waited for its turn ends where it was made, whatever the task did since', async () => {
    const cwd = path.join(root, 'later');
    fs.mkdirSync(cwd);
    const quotes = line(V, U, { says: `"uuid":"${W}"` });
    fs.writeFileSync(from, line(U, null) + quotes + line(W, U) + line(SID, W));
    await stageFork({ sessionId: SID, uuid: W }, cwd);
    const folder = path.join(root, 'config/projects', fs.realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, '-'));
    expect(fs.readFileSync(path.join(folder, `${SID}.jsonl`), 'utf8')).toBe(line(U, null) + quotes + line(W, U));
    expect(fs.readdirSync(folder)).toHaveLength(1);
    await expect(stageFork({ sessionId: SID, uuid: 'gone' }, cwd)).rejects.toThrow();
  });
});

describe('stageFork', () => {
  it('puts whole lines where the CLI looks for the new folder; the task’s own transcript stays the one that is found', async () => {
    const cwd = path.join(root, 'new_folder');
    fs.mkdirSync(cwd);
    await stageFork({ sessionId: SID }, cwd);
    const folder = fs.realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, '-');
    expect(fs.readFileSync(path.join(root, 'config/projects', folder, `${SID}.jsonl`), 'utf8')).toBe(
      `{"a":1}\n{"uuid":"${U}","parentUuid":null}\n`,
    );
    expect(findTranscriptPath(SID)).toBe(from);
    expect(fs.readFileSync(from, 'utf8')).toContain('{"half');
    fs.rmSync(from);
    await expect(stageFork({ sessionId: SID.replace('1', '2') }, cwd)).rejects.toThrow();
  });
});

it('what is read from the disk is checked', () => {
  expect(isTaskFork({ sessionId: SID, uuid: U })).toBe(true);
  for (const bad of [
    undefined,
    null,
    'x',
    {},
    { sessionId: 1 },
    { sessionId: SID, uuid: 2 },
    { sessionId: SID, until: 'x' },
  ])
    expect(isTaskFork(bad)).toBe(false);
});
