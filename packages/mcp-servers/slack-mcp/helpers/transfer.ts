/**
 * Files between a disk and Slack. This runs in the bot, and a file may be a gigabyte: its bytes go through, they never
 * stand in memory whole (the Slack client's own `filesUploadV2` reads them into one buffer).
 */
import type { WebClient } from '@slack/web-api';
import { createWriteStream } from 'fs';
import { open, stat, unlink } from 'fs/promises';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';

export type UploadClient = { files: Pick<WebClient['files'], 'getUploadURLExternal' | 'completeUploadExternal'> };

export interface Upload {
  filename: string;
  title?: string;
  alt_text?: string;
  channel_id: string;
  thread_ts: string;
  initial_comment?: string;
}

/** Upload `file` into a thread; resolves with what Slack says of it (undefined when it says nothing). */
export async function uploadFile(
  slack: UploadClient,
  file: string,
  { filename, title, alt_text, ...where }: Upload,
  signal?: AbortSignal,
): Promise<Record<string, any> | undefined> {
  const source = await open(file);
  try {
    const { size } = await source.stat();
    const { upload_url, file_id } = await slack.files.getUploadURLExternal({
      filename,
      length: size,
      ...(alt_text ? { alt_text } : {}),
    });
    if (!upload_url || !file_id) throw new Error('File upload failed: Slack gave no address to send the file to');
    const sent = await fetch(upload_url, {
      method: 'POST',
      // A stream, not a Blob of the file: `fetch` holds all it has read of a Blob until the request is over.
      body: size > 0 ? Readable.toWeb(source.createReadStream({ end: size - 1, autoClose: false })) : '',
      duplex: 'half',
      headers: { 'content-length': String(size) },
      signal,
    } as RequestInit);
    await sent.body?.cancel();
    if (!sent.ok) throw new Error(`File upload failed: ${sent.status} ${sent.statusText}`);
    const done = await slack.files.completeUploadExternal({
      files: [{ id: file_id, title: title ?? filename }],
      ...where,
    });
    return (done.files as Array<Record<string, any>> | undefined)?.[0];
  } finally {
    await source.close();
  }
}

/** Save what `response` carries as `file`; resolves with its size. A download that breaks off leaves nothing. */
export async function saveBody(response: Response, file: string, signal?: AbortSignal): Promise<number> {
  try {
    const body = response.body ? Readable.fromWeb(response.body as any) : Readable.from([]);
    await pipeline(body, createWriteStream(file, { mode: 0o600 }), { signal });
    return (await stat(file)).size;
  } catch (error) {
    await unlink(file).catch(() => {});
    throw error;
  }
}
