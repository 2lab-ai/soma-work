/**
 * V4c.2 (#1533, RN-4c): a node card's prompt is built from its uploads at their places on the node and its node folder
 * as the cwd; the uploads the node is to fetch stay on the session for the turn. Any other card is untouched.
 */
import { describe, expect, it, vi } from 'vitest';
import { nodeCardPromptInputs } from '../stream-executor';
import type { ProcessedFile } from '../types';

const FILE: ProcessedFile = {
  path: '/main/data/U1/uploads/slack-file-1-a.png',
  name: 'a.png',
  mimetype: 'image/png',
  isImage: true,
  isText: false,
  isVideo: false,
  isAudio: false,
  size: 3,
};
const FOLDER = '/Users/owner/soma-work/card-1';

describe('nodeCardPromptInputs', () => {
  it('a node card: files at their node places, the node folder as cwd, the uploads kept for the turn', () => {
    const session: { nodePlacement?: { nodeId: string; workDir: string }; nodeUploads?: unknown } = {
      nodePlacement: { nodeId: 'node_a', workDir: FOLDER },
    };
    const uploads = [{ source: FILE.path, target: 'uploads/slack-file-1-a.png', size: 3 }];
    const placed = { ...FILE, nodePath: `${FOLDER}/uploads/slack-file-1-a.png` };
    const place = vi.fn(() => ({ files: [placed], uploads }));
    const out = nodeCardPromptInputs(session as never, [FILE], '/tmp/U1/main-folder', place);
    expect(place).toHaveBeenCalledWith([FILE], FOLDER);
    expect(out).toEqual({ files: [placed], workingDirectory: FOLDER });
    expect(session.nodeUploads).toEqual(uploads);
  });

  // RN-9 (#1540, review K1) — a card in its chosen checkout: the prompt's cwd is the checkout (where its CLI works), while
  // its uploads stay in the card's folder under the work root (the prompt names them there).
  it('RN-9: a card in a chosen checkout — the checkout as cwd, the uploads still placed in the card folder', () => {
    const CHECKOUT = '/Users/owner/src/soma-work';
    const session: {
      nodePlacement?: { nodeId: string; workDir: string; checkout?: { root: string; path: string } };
      nodeUploads?: unknown;
    } = {
      nodePlacement: { nodeId: 'node_a', workDir: FOLDER, checkout: { root: '/Users/owner/src', path: CHECKOUT } },
    };
    const uploads = [{ source: FILE.path, target: 'uploads/slack-file-1-a.png', size: 3 }];
    const placed = { ...FILE, nodePath: `${FOLDER}/uploads/slack-file-1-a.png` };
    const place = vi.fn(() => ({ files: [placed], uploads }));
    const out = nodeCardPromptInputs(session as never, [FILE], '/tmp/U1/main-folder', place);
    expect(place).toHaveBeenCalledWith([FILE], FOLDER);
    expect(out).toEqual({ files: [placed], workingDirectory: CHECKOUT });
    expect(session.nodeUploads).toEqual(uploads);
  });

  it('any other card: as it is, nothing placed', () => {
    const session: { nodeUploads?: unknown } = {};
    const place = vi.fn();
    const out = nodeCardPromptInputs(session as never, [FILE], '/tmp/U1/main-folder', place as never);
    expect(out).toEqual({ files: [FILE], workingDirectory: '/tmp/U1/main-folder' });
    expect(place).not.toHaveBeenCalled();
    expect(session.nodeUploads).toBeUndefined();
  });
});
