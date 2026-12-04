/**
 * RN-7 (#1538, R9) — a node card's artifacts. The file the model sent to Slack is on the node, at a path of the node: its
 * bytes are copied from there (the host's node source — a read of the card's folder), never from whatever file this
 * host has at the same path (another session's file under `/tmp`, when the node's folder is spelled like one here). A
 * node that cannot give them (offline, outside the card's folder) leaves the artifact listed without bytes, as a file
 * too large or gone is. A main card is snapshotted as before.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  backfillArtifactsFromWorkLog,
  captureArtifactFromWorkLog,
  nodeCardSnapshotSource,
  resetArtifactCaptureForTests,
  setArtifactSnapshotSource,
  type WorkLogReader,
} from '../artifact-capture';
import { ArtifactStore } from '../artifacts';

let root: string;
let store: ArtifactStore;
let nodePath: string;

beforeEach(() => {
  root = fs.mkdtempSync('/tmp/artifacts-node-test-');
  store = new ArtifactStore(path.join(root, 'store'));
  // The node card's file, spelled as a path this host also has: this host's file there is someone else's.
  nodePath = path.join(root, 'card-1', 'chart.png');
  fs.mkdirSync(path.dirname(nodePath));
  fs.writeFileSync(nodePath, 'THIS HOST’S FILE');
  resetArtifactCaptureForTests();
});

afterEach(() => {
  setArtifactSnapshotSource(undefined);
  fs.rmSync(root, { recursive: true, force: true });
});

const tool = (input: Record<string, unknown>, toolUseId: string) => ({
  kind: 'tool',
  tool: 'mcp__slack-mcp__send_media',
  toolUseId,
  turnId: 't1',
  text: 'send_media',
  raw: JSON.stringify(input),
});
const result = (reply: Record<string, unknown>, toolUseId: string) => ({
  kind: 'tool_result',
  tool: 'mcp__slack-mcp__send_media',
  toolUseId,
  turnId: 't1',
  ok: true,
  text: 'send_media ok',
  raw: JSON.stringify(reply),
});

async function upload(conversationId: string, size: number): Promise<void> {
  await captureArtifactFromWorkLog(conversationId, tool({ file_path: nodePath }, 'tu_1'), store);
  await captureArtifactFromWorkLog(
    conversationId,
    result({ uploaded: true, file_id: 'F1', filename: 'chart.png', size, permalink: 'https://s/F1' }, 'tu_1'),
    store,
  );
}

describe('a node card’s artifacts (RN-7)', () => {
  it('copies the bytes from the node, not from this host’s file at the same path', async () => {
    const fromNode = Buffer.from('THE NODE’S CHART');
    const asked: string[] = [];
    setArtifactSnapshotSource((conversationId, filePath) => {
      if (conversationId !== 'node-conv') return undefined;
      asked.push(String(filePath));
      return store.snapshotBytes(conversationId, fromNode);
    });
    await upload('node-conv', fromNode.length);
    expect(asked).toEqual([nodePath]);
    const [artifact] = store.list('node-conv');
    expect(artifact).toMatchObject({ name: 'chart.png', stored: true, size: fromNode.length });
    expect(fs.readFileSync(store.blobPath('node-conv', artifact.id) as string)).toEqual(fromNode);
  });

  it('a node that cannot give them: listed without bytes, still with its Slack link', async () => {
    setArtifactSnapshotSource((conversationId) => (conversationId === 'node-conv' ? Promise.resolve(null) : undefined));
    await upload('node-conv', 16);
    const [artifact] = store.list('node-conv');
    expect(artifact).toMatchObject({ name: 'chart.png', stored: false, permalink: 'https://s/F1' });
  });

  it('the backfill of a node card’s past uploads: the bytes from the node too, never this host’s file', async () => {
    const fromNode = Buffer.from('THE NODE’S OLD CHART');
    setArtifactSnapshotSource((conversationId) =>
      conversationId === 'node-conv' ? store.snapshotBytes(conversationId, fromNode) : undefined,
    );
    const entries = [
      { kind: 'tool', tool: 'mcp__slack-mcp__send_media', text: 'send', raw: JSON.stringify({ file_path: nodePath }) },
      {
        kind: 'tool_result',
        tool: 'mcp__slack-mcp__send_media',
        ok: true,
        text: 'ok',
        raw: JSON.stringify({ uploaded: true, file_id: 'F9', filename: 'chart.png' }),
      },
    ];
    const reader: WorkLogReader = {
      readWorkLog: async (_cid, opts) => ({
        entries:
          (opts.afterSeq ?? 0) > 0
            ? []
            : entries.map(({ raw, ...e }, i) => ({ ...e, seq: i + 1, rawBytes: raw.length })),
        hasMore: false,
      }),
      readWorkLogRaw: async (_cid, seq) => ({ raw: entries[seq - 1].raw }),
    };
    await backfillArtifactsFromWorkLog('node-conv', store, reader);
    const [artifact] = store.list('node-conv');
    expect(artifact).toMatchObject({ name: 'chart.png', stored: true, size: fromNode.length });
    expect(fs.readFileSync(store.blobPath('node-conv', artifact.id) as string)).toEqual(fromNode);
  });

  describe('review R1 of #1611 (F4) — before the node reads are up (the daemon’s start), a node card waits', () => {
    const reader = (): WorkLogReader => {
      const entries = [
        {
          kind: 'tool',
          tool: 'mcp__slack-mcp__send_media',
          text: 'send',
          raw: JSON.stringify({ file_path: nodePath }),
        },
        {
          kind: 'tool_result',
          tool: 'mcp__slack-mcp__send_media',
          ok: true,
          text: 'ok',
          raw: JSON.stringify({ uploaded: true, file_id: 'F7', filename: 'chart.png' }),
        },
      ];
      return {
        readWorkLog: async (_cid, opts) => ({
          entries:
            (opts.afterSeq ?? 0) > 0
              ? []
              : entries.map(({ raw, ...e }, i) => ({ ...e, seq: i + 1, rawBytes: raw.length })),
          hasMore: false,
        }),
        readWorkLogRaw: async (_cid, seq) => ({ raw: entries[seq - 1].raw }),
      };
    };

    it('the backfill reads no file of this host, records nothing and is not marked done — then runs once the reads are up', async () => {
      setArtifactSnapshotSource((conversationId) =>
        conversationId === 'node-conv' ? Promise.resolve('later') : undefined,
      );
      await backfillArtifactsFromWorkLog('node-conv', store, reader());
      expect(store.list('node-conv')).toEqual([]);
      expect(store.isBackfilled('node-conv')).toBe(false);
      const fromNode = Buffer.from('THE NODE’S CHART, LATER');
      setArtifactSnapshotSource((conversationId) =>
        conversationId === 'node-conv' ? store.snapshotBytes(conversationId, fromNode) : undefined,
      );
      await backfillArtifactsFromWorkLog('node-conv', store, reader());
      const [artifact] = store.list('node-conv');
      expect(artifact).toMatchObject({ name: 'chart.png', stored: true, size: fromNode.length });
      expect(fs.readFileSync(store.blobPath('node-conv', artifact.id) as string)).toEqual(fromNode);
      expect(store.isBackfilled('node-conv')).toBe(true);
    });

    it('a live upload in that window: listed with its Slack link, no bytes — never this host’s file', async () => {
      setArtifactSnapshotSource((conversationId) =>
        conversationId === 'node-conv' ? Promise.resolve('later') : undefined,
      );
      await upload('node-conv', 16);
      const [artifact] = store.list('node-conv');
      expect(artifact).toMatchObject({ name: 'chart.png', stored: false, permalink: 'https://s/F1' });
    });
  });

  it('review R2 of #1611 (G3): node reads that failed to start answer `later` too — nothing recorded, the backfill not marked', async () => {
    const card = { ownerId: 'U1', nodePlacement: { nodeId: 'node_a', workDir: path.dirname(nodePath) } };
    let reads: ((c: unknown) => { artifactBytes: (p: string) => Promise<Buffer | null> }) | undefined;
    // The daemon's source: its node card lookup, and the reads — none while they are not up, none after a failed start.
    setArtifactSnapshotSource(
      nodeCardSnapshotSource({
        cardOf: async (conversationId) => (conversationId === 'node-conv' ? card : undefined),
        reads: () => reads,
      }),
    );
    const entries = [
      { kind: 'tool', tool: 'mcp__slack-mcp__send_media', text: 'send', raw: JSON.stringify({ file_path: nodePath }) },
      {
        kind: 'tool_result',
        tool: 'mcp__slack-mcp__send_media',
        ok: true,
        text: 'ok',
        raw: JSON.stringify({ uploaded: true, file_id: 'F8', filename: 'chart.png' }),
      },
    ];
    const reader: WorkLogReader = {
      readWorkLog: async (_cid, opts) => ({
        entries:
          (opts.afterSeq ?? 0) > 0
            ? []
            : entries.map(({ raw, ...e }, i) => ({ ...e, seq: i + 1, rawBytes: raw.length })),
        hasMore: false,
      }),
      readWorkLogRaw: async (_cid, seq) => ({ raw: entries[seq - 1].raw }),
    };
    await backfillArtifactsFromWorkLog('node-conv', store, reader);
    expect(store.list('node-conv')).toEqual([]);
    expect(store.isBackfilled('node-conv')).toBe(false);
    // The next healthy start: the node's bytes, and only then marked.
    const fromNode = Buffer.from('THE NODE’S CHART AFTER A RESTART');
    reads = () => ({ artifactBytes: async () => fromNode });
    await backfillArtifactsFromWorkLog('node-conv', store, reader);
    const [artifact] = store.list('node-conv');
    expect(artifact).toMatchObject({ stored: true, size: fromNode.length });
    expect(store.isBackfilled('node-conv')).toBe(true);
    // A main card is not the source's: this host's file, as before.
    expect(
      await nodeCardSnapshotSource({ cardOf: async () => undefined, reads: () => reads })('main-conv', nodePath, store),
    ).toBeUndefined();
  });

  it('a main card: this host’s file, as before', async () => {
    setArtifactSnapshotSource((conversationId) =>
      conversationId === 'node-conv' ? store.snapshotBytes(conversationId, Buffer.from('x')) : undefined,
    );
    await upload('main-conv', fs.statSync(nodePath).size);
    const [artifact] = store.list('main-conv');
    expect(artifact.stored).toBe(true);
    expect(fs.readFileSync(store.blobPath('main-conv', artifact.id) as string, 'utf8')).toBe('THIS HOST’S FILE');
  });

  it('review R3 of #1611 (H4): a live upload recorded while the reads were down gets its bytes from the backfill once they are up', async () => {
    const card = { ownerId: 'U1', nodePlacement: { nodeId: 'node_a', workDir: path.dirname(nodePath) } };
    const fromNode = Buffer.from('THE NODE’S CHART, LIVE THEN BACKFILLED');
    let reads: ((c: unknown) => { artifactBytes: (p: string) => Promise<Buffer | null> }) | undefined;
    setArtifactSnapshotSource(
      nodeCardSnapshotSource({
        cardOf: async (conversationId) => (conversationId === 'node-conv' ? card : undefined),
        reads: () => reads,
      }),
    );
    // Live, while the node reads are not up: listed with its Slack file id, no bytes.
    await upload('node-conv', fromNode.length);
    const [live] = store.list('node-conv');
    expect(live).toMatchObject({ stored: false, slackFileId: 'F1' });
    // The reads come up; the backfill of the same upload brings the node's bytes for that file id.
    reads = () => ({ artifactBytes: async () => fromNode });
    const entries = [
      { kind: 'tool', tool: 'mcp__slack-mcp__send_media', text: 'send', raw: JSON.stringify({ file_path: nodePath }) },
      {
        kind: 'tool_result',
        tool: 'mcp__slack-mcp__send_media',
        ok: true,
        text: 'ok',
        raw: JSON.stringify({ uploaded: true, file_id: 'F1', filename: 'chart.png', size: fromNode.length }),
      },
    ];
    const reader: WorkLogReader = {
      readWorkLog: async (_cid, opts) => ({
        entries:
          (opts.afterSeq ?? 0) > 0
            ? []
            : entries.map(({ raw, ...e }, i) => ({ ...e, seq: i + 1, rawBytes: raw.length })),
        hasMore: false,
      }),
      readWorkLogRaw: async (_cid, seq) => ({ raw: entries[seq - 1].raw }),
    };
    await backfillArtifactsFromWorkLog('node-conv', store, reader);
    const after = store.list('node-conv');
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: live.id, stored: true, size: fromNode.length });
    expect(fs.readFileSync(store.blobPath('node-conv', after[0].id) as string)).toEqual(fromNode);
    // Bytes kept are never replaced: other bytes for the same file id later change nothing.
    const other = await store.snapshotBytes('node-conv', Buffer.alloc(fromNode.length, 0x41));
    await store.recordSlackUpload({
      conversationId: 'node-conv',
      snapshot: other,
      slackFileId: 'F1',
      size: fromNode.length,
    });
    expect(fs.readFileSync(store.blobPath('node-conv', after[0].id) as string)).toEqual(fromNode);
  });

  it('review R4 of #1611 (L1): a conversation already backfilled — a live upload while the reads are down is filled once they are up', async () => {
    const card = { ownerId: 'U1', nodePlacement: { nodeId: 'node_a', workDir: path.dirname(nodePath) } };
    const fromNode = Buffer.from('THE NODE’S CHART, AFTER ITS BACKFILL');
    let reads: ((c: unknown) => { artifactBytes: (p: string) => Promise<Buffer | null> }) | undefined;
    setArtifactSnapshotSource(
      nodeCardSnapshotSource({
        cardOf: async (conversationId) => (conversationId === 'node-conv' ? card : undefined),
        reads: () => reads,
      }),
    );
    const entries = [
      { kind: 'tool', tool: 'mcp__slack-mcp__send_media', text: 'send', raw: JSON.stringify({ file_path: nodePath }) },
      {
        kind: 'tool_result',
        tool: 'mcp__slack-mcp__send_media',
        ok: true,
        text: 'ok',
        raw: JSON.stringify({ uploaded: true, file_id: 'F1', filename: 'chart.png', size: fromNode.length }),
      },
    ];
    let logged = 0;
    const reader: WorkLogReader = {
      readWorkLog: async (_cid, opts) => ({
        entries:
          (opts.afterSeq ?? 0) > 0
            ? []
            : entries.slice(0, logged).map(({ raw, ...e }, i) => ({ ...e, seq: i + 1, rawBytes: raw.length })),
        hasMore: false,
      }),
      readWorkLogRaw: async (_cid, seq) => ({ raw: entries[seq - 1].raw }),
    };
    // Its (empty) work log was backfilled already.
    await backfillArtifactsFromWorkLog('node-conv', store, reader);
    store.markBackfilled('node-conv', true);
    expect(store.isBackfilled('node-conv')).toBe(true);
    // A live upload while the node reads are down: listed without bytes — and the conversation is to be backfilled again.
    await upload('node-conv', fromNode.length);
    logged = entries.length;
    expect(store.list('node-conv')[0]).toMatchObject({ stored: false, slackFileId: 'F1' });
    expect(store.isBackfilled('node-conv')).toBe(false);
    // The reads come up: the next backfill (the board's) fills it.
    reads = () => ({ artifactBytes: async () => fromNode });
    await backfillArtifactsFromWorkLog('node-conv', store, reader);
    const [filled] = store.list('node-conv');
    expect(filled).toMatchObject({ stored: true, size: fromNode.length });
    expect(fs.readFileSync(store.blobPath('node-conv', filled.id) as string)).toEqual(fromNode);
  });

  it('review R4 of #1611 (L2): a version past the kept ten of its key stays without bytes — the fill keeps the retention rule', async () => {
    const record = async (fileId: string, bytes?: Buffer) =>
      store.recordSlackUpload({
        conversationId: 'node-conv',
        slackFileId: fileId,
        filename: 'chart.png',
        key: 'chart',
        size: 5,
        ...(bytes ? { snapshot: await store.snapshotBytes('node-conv', bytes) } : {}),
      });
    // Version 1 without bytes (its node's reads were down), then ten newer versions with theirs.
    await record('V1');
    for (let i = 2; i <= 11; i += 1) await record(`V${i}`, Buffer.from(`v${String(i).padStart(4, '0')}`));
    const versions = store.list('node-conv').filter((a) => a.slackFileId?.startsWith('V'));
    expect(versions).toHaveLength(11);
    expect(versions.filter((a) => a.stored)).toHaveLength(10);
    // Its verified bytes come late: version 1 is past the kept ten — it stays a row and a Slack link.
    await record('V1', Buffer.from('v-one'));
    const v1 = store.list('node-conv').find((a) => a.slackFileId === 'V1');
    expect(v1).toMatchObject({ stored: false });
    // Within the kept ten a bytes-less version is filled (the fill itself still works).
    await record('W1');
    await record('W1', Buffer.from('w-one'));
    expect(store.list('node-conv').find((a) => a.slackFileId === 'W1')).toMatchObject({ stored: true });
  });

  it('review R3 of #1611 (H4): bytes that do not match what Slack got (size) do not fill the entry', async () => {
    await store.recordSlackUpload({ conversationId: 'node-conv', slackFileId: 'F2', filename: 'a.png', size: 5 });
    const wrong = await store.snapshotBytes('node-conv', Buffer.from('not five bytes'));
    await store.recordSlackUpload({ conversationId: 'node-conv', snapshot: wrong, slackFileId: 'F2', size: 5 });
    expect(store.list('node-conv')[0]).toMatchObject({ slackFileId: 'F2', stored: false });
  });
});
