/**
 * What people attach to a project's chat. The bytes lie in the project's folder of the vault, which no model opens: the
 * host hands a picture or a short text to the chat's model itself, and passes every file on to the tasks it goes to.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { projectDir } from '@soma/process-shared/projects/memory.js';
import type { HostTurnBlock } from '../../agent-runtime/host-tool-turn';
import type { ChatFileData } from './port';
import { type ChatFile, newChatId } from './store';

const FILE_ID = /^f-[0-9a-f]{16}$/;
const PICTURES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const PICTURE_MAX = 5 * 1024 * 1024;
const TEXT_MAX = 60 * 1024;

function fileAt(dataDir: string, projectId: string, id: string): string {
  if (!FILE_ID.test(id)) throw new Error('not a chat file');
  return path.join(projectDir(dataDir, projectId), 'chat-files', id);
}

export function keepChatFile(
  dataDir: string,
  projectId: string,
  file: { name: string; mimetype: string; data: Buffer },
): ChatFile {
  const id = newChatId('f');
  const at = fileAt(dataDir, projectId, id);
  fs.mkdirSync(path.dirname(at), { recursive: true, mode: 0o700 });
  fs.writeFileSync(at, file.data, { flag: 'wx', mode: 0o600 });
  return { id, name: file.name, mimetype: file.mimetype, size: file.data.length };
}

export function readChatFile(dataDir: string, projectId: string, file: ChatFile): ChatFileData {
  return { ...file, data: fs.readFileSync(fileAt(dataDir, projectId, file.id)) };
}

/** What the chat's model sees of a file: a picture, a short text, or its name. */
export function fileBlock(file: ChatFileData): HostTurnBlock {
  if (PICTURES.has(file.mimetype) && file.data.length <= PICTURE_MAX) {
    return { type: 'image', source: { type: 'base64', media_type: file.mimetype, data: file.data.toString('base64') } };
  }
  const isText =
    /^text\/|json|xml|yaml|csv/.test(file.mimetype) && file.data.length <= TEXT_MAX && !file.data.includes(0);
  return {
    type: 'text',
    text: isText
      ? `<file name=${JSON.stringify(file.name)}>\n${file.data.toString('utf8')}\n</file>`
      : `(attached: ${file.name}, ${file.mimetype}; you cannot open it, the tasks you give work to get it)`,
  };
}
