/**
 * The file bridge of a node turn (#1532, .prd/42 §4, R9 — V4b.4): a relayed slack-mcp upload names a file on the node;
 * the bridge brings it into the turn's staging folder here, piece by piece, and the call gets the copy. Refused — and
 * nothing asked of the node — for a path outside the session folder; refused for a file over the cap (the size the
 * node reports, or more bytes than it said); refused once the turn has ended, before or between pieces.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MAX_FRAME_DATA_BYTES, toWireData } from '@soma/remote-node/frames';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileBridge, FileBridgeRefusedError, insideFolder, MAX_BRIDGED_FILE_BYTES } from '../file-bridge';

const WORK = '/Users/owner/soma-work/session-1';

let staging: string;
let alive: boolean;
let reads: Array<{ path: string; offset: number; length: number }>;
/** The node's files, by path. */
let nodeFiles: Map<string, Buffer>;
/** Overrides of what the node answers. */
let lie: { size?: number; extra?: number } | undefined;

function bridge(maxBytes?: number) {
  return new FileBridge({
    workDir: WORK,
    alive: () => alive,
    stagingRoot: staging,
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    read: async (params) => {
      reads.push(params);
      const file = nodeFiles.get(params.path);
      if (!file) throw new Error('no such file in the task folder');
      const piece = file.subarray(params.offset, params.offset + params.length);
      const data = lie?.extra ? Buffer.concat([piece, Buffer.alloc(lie.extra)]) : piece;
      return { size: String(lie?.size ?? file.length), data: toWireData(data), eof: '0' };
    },
  });
}

beforeEach(() => {
  staging = fs.mkdtempSync(path.join(os.tmpdir(), 'file-bridge-'));
  alive = true;
  reads = [];
  nodeFiles = new Map();
  lie = undefined;
});

afterEach(() => {
  fs.rmSync(staging, { recursive: true, force: true });
});

describe('the file bridge (V4b.4)', () => {
  it('brings a file of the session folder over in pieces, into the turn’s staging folder', async () => {
    const content = Buffer.alloc(MAX_FRAME_DATA_BYTES * 2 + 100, 0x41);
    nodeFiles.set(`${WORK}/out/report.pdf`, content);
    const b = bridge();
    const copy = await b.fetch(`${WORK}/out/report.pdf`);
    expect(copy.startsWith(fs.realpathSync(staging))).toBe(true);
    expect(path.basename(copy)).toBe('report.pdf');
    expect(fs.readFileSync(copy).equals(content)).toBe(true);
    expect(reads.map((r) => r.offset)).toEqual([0, MAX_FRAME_DATA_BYTES, MAX_FRAME_DATA_BYTES * 2]);
    b.dispose();
    expect(fs.existsSync(copy)).toBe(false);
  });

  it('refuses a path outside the session folder without asking the node', async () => {
    nodeFiles.set('/etc/passwd', Buffer.from('x'));
    for (const outside of [
      '/etc/passwd',
      `${WORK}/../session-2/secret.txt`,
      `${WORK}/a/../../session-2/x`,
      WORK,
      'relative/path.txt',
      `${WORK}-other/x`,
    ]) {
      await expect(bridge().fetch(outside), outside).rejects.toBeInstanceOf(FileBridgeRefusedError);
    }
    expect(reads).toEqual([]);
  });

  it('refuses a file over the cap — by the size the node reports, and by the bytes that actually come', async () => {
    nodeFiles.set(`${WORK}/big.bin`, Buffer.alloc(10));
    await expect(bridge(5).fetch(`${WORK}/big.bin`)).rejects.toThrow(/over the 5-byte cap/);
    expect(reads).toHaveLength(1);
    // The node claims a small file and sends more.
    reads = [];
    lie = { size: 4, extra: 0 };
    await expect(bridge(5).fetch(`${WORK}/big.bin`)).rejects.toThrow(/more than the file's 4 bytes/);
    // Nothing half-written stays behind.
    const left = fs.readdirSync(staging).flatMap((d) => fs.readdirSync(path.join(staging, d)));
    expect(left).toEqual([]);
    expect(MAX_BRIDGED_FILE_BYTES).toBe(1_073_741_824);
  });

  it('refuses once the turn has ended — before the first piece and between pieces', async () => {
    nodeFiles.set(`${WORK}/a.txt`, Buffer.alloc(MAX_FRAME_DATA_BYTES * 3));
    alive = false;
    await expect(bridge().fetch(`${WORK}/a.txt`)).rejects.toThrow(/turn has ended/);
    expect(reads).toEqual([]);
    alive = true;
    const b = new FileBridge({
      workDir: WORK,
      alive: () => alive,
      stagingRoot: staging,
      read: async (params) => {
        reads.push(params);
        alive = false;
        const file = nodeFiles.get(params.path) as Buffer;
        return { size: String(file.length), data: toWireData(file.subarray(0, params.length)) };
      },
    });
    await expect(b.fetch(`${WORK}/a.txt`)).rejects.toThrow(/turn has ended/);
    expect(reads).toHaveLength(1);
  });

  it('a file whose size changes while it comes over is refused: its pieces would be of two files', async () => {
    const b = new FileBridge({
      workDir: WORK,
      alive: () => true,
      stagingRoot: staging,
      read: async ({ offset }) => {
        const size = offset === 0 ? MAX_FRAME_DATA_BYTES + 10 : MAX_FRAME_DATA_BYTES + 5;
        const piece = Buffer.alloc(offset === 0 ? MAX_FRAME_DATA_BYTES : 5, 0x41);
        return { size: String(size), data: toWireData(piece) };
      },
    });
    await expect(b.fetch(`${WORK}/a.txt`)).rejects.toThrow(/changed/);
    expect(fs.readdirSync(b.stagingDir())).toEqual([]);
  });

  it('rewrites only the file argument of the tools that take one', async () => {
    nodeFiles.set(`${WORK}/x.png`, Buffer.from('png'));
    const b = bridge();
    const sent = await b.prepare('slack-mcp', 'send_media', { file_path: `${WORK}/x.png`, title: 't' });
    expect(sent.title).toBe('t');
    expect(String(sent.file_path).startsWith(fs.realpathSync(staging))).toBe(true);
    // A message whose text is a file: the node's file too, never this host's at the same path.
    const post = await b.prepare('slack-mcp', 'post_channel_message', { channel: 'C1', text_file: `${WORK}/x.png` });
    expect(String(post.text_file).startsWith(fs.realpathSync(staging))).toBe(true);
    expect(await b.prepare('slack-mcp', 'post_channel_message', { text: 'x' })).toEqual({ text: 'x' });
    await expect(b.prepare('slack-mcp', 'post_channel_message', { text_file: '/etc/hosts' })).rejects.toBeInstanceOf(
      FileBridgeRefusedError,
    );
    // A text is one message at most: a larger file is refused at its first piece, a file to send is not.
    nodeFiles.set(`${WORK}/big.log`, Buffer.alloc(120_001, 0x41));
    reads = [];
    await expect(b.prepare('slack-mcp', 'post_channel_message', { text_file: `${WORK}/big.log` })).rejects.toThrow(
      /120000-byte cap/,
    );
    expect(reads).toHaveLength(1);
    await b.prepare('slack-mcp', 'send_file', { file_path: `${WORK}/big.log` });
    // What is no path is not passed on: it could name a file of this host.
    for (const text_file of [[`${WORK}/x.png`], null, 7]) {
      await expect(b.prepare('slack-mcp', 'post_channel_message', { text_file })).rejects.toBeInstanceOf(
        FileBridgeRefusedError,
      );
    }
    const other = { file_path: `${WORK}/x.png` };
    expect(await b.prepare('slack-mcp', 'send_thread_message', other)).toBe(other);
    expect(await b.prepare('model-command', 'send_file', other)).toBe(other);
    await expect(b.prepare('slack-mcp', 'send_file', { file_path: '/etc/hosts' })).rejects.toBeInstanceOf(
      FileBridgeRefusedError,
    );
  });

  it('insideFolder: normalised paths strictly inside the folder', () => {
    expect(insideFolder(WORK, `${WORK}/a/./b`)).toBe(`${WORK}/a/b`);
    expect(insideFolder(WORK, `${WORK}/a/../b`)).toBe(`${WORK}/b`);
    expect(insideFolder(WORK, `${WORK}/../x`)).toBeUndefined();
    expect(insideFolder(WORK, `${WORK}/a\nb`)).toBeUndefined();
  });
});
