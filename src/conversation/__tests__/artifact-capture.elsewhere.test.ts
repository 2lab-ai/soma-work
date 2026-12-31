/**
 * #1584 — a cron job's turn puts a file in one of the job's output channels. The card's readers are not that channel's
 * (it may be private, the card's thread public), so the file is no artifact of the card: not listed, no bytes kept.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  backfillArtifactsFromWorkLog,
  captureArtifactFromWorkLog,
  resetArtifactCaptureForTests,
  type WorkLogReader,
} from '../artifact-capture';
import { ArtifactStore } from '../artifacts';

const TOOL = 'mcp__slack-mcp__send_file';
let root: string;
let store: ArtifactStore;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifacts-elsewhere-'));
  store = new ArtifactStore(root);
  resetArtifactCaptureForTests();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const call = (input: object) => ({ kind: 'tool', tool: TOOL, text: 'send', raw: JSON.stringify(input) });
const reply = (over: object, ok = true) => ({
  kind: 'tool_result',
  tool: TOOL,
  ok,
  text: 'sent',
  raw: JSON.stringify({ uploaded: true, filename: 'report.png', ...over }),
});
const THERE = { file_path: '/tmp/there/report.png', channel: 'C0TEAM', thread_ts: '10.0' };
const HERE = { file_path: '/tmp/here/report.png', artifact_key: 'mine' };
/** One goes to the job's channel, one fails there, one stays here — all of one name. */
const TURN = [
  call(THERE),
  reply({ file_id: 'F_THERE', permalink: 'https://s/there', channel: 'C0TEAM', elsewhere: true }),
  call(THERE),
  { ...reply({}, false), raw: JSON.stringify({ error: 'not_in_channel' }) },
  call(HERE),
  reply({ file_id: 'F_HERE', permalink: 'https://s/here' }),
];

const onlyHere = () => {
  const listed = store.list('conv');
  expect(listed.map((artifact) => artifact.permalink)).toEqual(['https://s/here']);
};

describe('a file a cron job sent to its output channel', () => {
  it('is not taken from the running turn, and its bytes are never copied', async () => {
    const copied = vi.spyOn(store, 'snapshot');
    for (const entry of TURN) await captureArtifactFromWorkLog('conv', entry, store);
    onlyHere();
    expect(copied.mock.calls.map(([, file]) => file)).toEqual([HERE.file_path]);
  });

  it('is not when only its answer was heard: the call was before a restart', async () => {
    await captureArtifactFromWorkLog('conv', TURN[1], store);
    expect(store.list('conv')).toEqual([]);
  });

  it('is not found again in the work log', async () => {
    const reader: WorkLogReader = {
      readWorkLog: async (_id, { afterSeq = 0 }) => ({
        entries: TURN.map(({ raw, ...entry }, i) => ({ ...entry, seq: i + 1, rawBytes: raw.length })).slice(afterSeq),
        hasMore: false,
      }),
      readWorkLogRaw: async (_id, seq) => ({ raw: TURN[seq - 1].raw }),
    };
    await backfillArtifactsFromWorkLog('conv', store, reader);
    onlyHere();
  });
});
