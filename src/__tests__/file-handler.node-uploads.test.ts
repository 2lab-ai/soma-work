/**
 * V4c.2 (#1533, RN-4c): a Slack upload of a node card goes to the card's folder on the node, and the prompt names it
 * there. The bot keeps its own copy (it reads a text file's content from it); the node gets the file from that copy
 * before the CLI starts (`profile-read`), under `uploads/` in the card's folder.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { FileHandler, type ProcessedFile, placeUploadsOnNode } from '../file-handler';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-uploads-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const NODE_FOLDER = '/Users/owner/soma-work/C1-1700000000.0001';

function file(name: string, over: Partial<ProcessedFile>, content = 'x'): ProcessedFile {
  const local = path.join(dir, `slack-file-1700000000-${name}`);
  fs.writeFileSync(local, content);
  return {
    path: local,
    name,
    mimetype: 'application/octet-stream',
    isImage: false,
    isText: false,
    isVideo: false,
    isAudio: false,
    size: Buffer.byteLength(content),
    ...over,
  };
}

describe('placeUploadsOnNode (V4c.2)', () => {
  it('names each downloaded file in the card’s folder on the node, and lists what the node is to get', () => {
    const image = file('shot.png', { mimetype: 'image/png', isImage: true }, 'PNG');
    const pdf = file('spec.pdf', { mimetype: 'application/pdf' }, 'PDF!!');
    const missing: ProcessedFile = { ...file('big.zip', {}), path: '', unavailable: 'too_large' };
    const placed = placeUploadsOnNode([image, pdf, missing], NODE_FOLDER);
    expect(placed.files[0].nodePath).toBe(`${NODE_FOLDER}/uploads/slack-file-1700000000-shot.png`);
    expect(placed.files[1].nodePath).toBe(`${NODE_FOLDER}/uploads/slack-file-1700000000-spec.pdf`);
    expect(placed.files[2].nodePath).toBeUndefined();
    expect(placed.uploads).toEqual([
      { source: image.path, target: 'uploads/slack-file-1700000000-shot.png', size: 3 },
      { source: pdf.path, target: 'uploads/slack-file-1700000000-spec.pdf', size: 5 },
    ]);
  });

  it('the prompt gives the node paths, never the bot’s copy; a text file’s content still comes from the copy', async () => {
    const image = file('shot.png', { mimetype: 'image/png', isImage: true }, 'PNG');
    const long = file('notes.txt', { mimetype: 'text/plain', isText: true }, 'n'.repeat(12_000));
    const short = file('short.txt', { mimetype: 'text/plain', isText: true }, 'hello short');
    const placed = placeUploadsOnNode([image, long, short], NODE_FOLDER);
    const prompt = await new FileHandler().formatFilePrompt(placed.files, 'look');
    expect(prompt).toContain(`Path: ${NODE_FOLDER}/uploads/slack-file-1700000000-shot.png`);
    expect(prompt).toContain(`Path: ${NODE_FOLDER}/uploads/slack-file-1700000000-notes.txt`);
    expect(prompt).toContain('hello short');
    expect(prompt).not.toContain(dir);
  });

  it('a card without a node keeps the bot’s paths (unchanged)', async () => {
    const image = file('local.png', { mimetype: 'image/png', isImage: true }, 'PNG');
    const prompt = await new FileHandler().formatFilePrompt([image], 'look');
    expect(prompt).toContain(`Path: ${image.path}`);
  });
});
