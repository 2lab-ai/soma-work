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
  fs.writeFileSync(from, '{"a":1}\n{"b":2}\n{"half');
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
    expect(forkOf({ sessionId: SID })).toEqual({ sessionId: SID });
  });
  it('says why there is none', () => {
    expect(forkOf({})).toHaveProperty('why');
    expect(forkOf({ sessionId: SID.replace('1', '2') })).toHaveProperty('why');
    expect(forkOf({ sessionId: SID, compactionCount: 1 }, anchor())).toHaveProperty('why');
    expect(forkOf({ sessionId: SID, nodePlacement: {} })).toHaveProperty('why');
  });
});

describe('stageFork', () => {
  it('puts whole lines where the CLI looks for the new folder; the task’s own transcript stays the one that is found', async () => {
    const cwd = path.join(root, 'new_folder');
    fs.mkdirSync(cwd);
    await stageFork({ sessionId: SID }, cwd);
    const folder = fs.realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, '-');
    expect(fs.readFileSync(path.join(root, 'config/projects', folder, `${SID}.jsonl`), 'utf8')).toBe(
      '{"a":1}\n{"b":2}\n',
    );
    expect(findTranscriptPath(SID)).toBe(from);
    expect(fs.readFileSync(from, 'utf8')).toContain('{"half');
    fs.rmSync(from);
    await expect(stageFork({ sessionId: SID.replace('1', '2') }, cwd)).rejects.toThrow();
  });
});

it('what is read from the disk is checked', () => {
  expect(isTaskFork({ sessionId: SID, uuid: U })).toBe(true);
  for (const bad of [undefined, null, 'x', {}, { sessionId: 1 }, { sessionId: SID, uuid: 2 }])
    expect(isTaskFork(bad)).toBe(false);
});
