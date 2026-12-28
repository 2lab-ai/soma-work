/**
 * Files between a disk and Slack. This runs in the bot, and a file may be a gigabyte: its bytes go through, they never
 * stand in memory whole (the Slack client's own `filesUploadV2` reads them into one buffer).
 */
import type { WebClient } from '@slack/web-api';
import { once } from 'events';
import { type FileHandle, open, stat, unlink } from 'fs/promises';
import * as http from 'http';
import * as https from 'https';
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

/** How long an upload may stand still: while Slack has it to take, and once Slack has said yes to it. */
const STILL_MS = 5 * 60_000;
const STILL_AFTER_YES_MS = 3_000;

/**
 * POST the first `size` bytes of `source` to `url`; resolves once all of them are sent and Slack has said yes. Not
 * `fetch`: Node 20's reads a body to its end ahead of the network, a stream too, and none says when the body is sent.
 */
async function sendBytes(url: string, source: FileHandle, size: number, signal?: AbortSignal): Promise<void> {
  const request = (url.startsWith('http:') ? http : https).request(url, {
    method: 'POST',
    headers: { 'content-length': size },
    timeout: STILL_MS, // Here, not by `setTimeout`: until it is connected Node's own 5 s would hold.
    signal,
  });
  request.on('timeout', () => request.destroy(new Error('File upload failed: Slack stopped taking the file')));
  const answered = once(request, 'response') as Promise<[http.IncomingMessage]>;
  const bytes = size > 0 ? source.createReadStream({ end: size - 1, autoClose: false }) : Readable.from([]);
  const allOf = async function* (parts: AsyncIterable<Buffer>) {
    let left = size;
    for await (const part of parts) {
      left -= part.length;
      yield part;
    }
    if (left > 0) request.destroy(new Error('File upload failed: the file became shorter while it was read'));
  };
  const sent = pipeline(bytes, allOf, request);
  sent.catch(() => {}); // Awaited below; a refusal comes first.
  try {
    const [{ statusCode = 0, statusMessage }] = await answered;
    if (statusCode < 200 || statusCode > 299) throw new Error(`File upload failed: ${statusCode} ${statusMessage}`);
    // A yes to half a file is none.
    request.setTimeout(STILL_AFTER_YES_MS);
    await sent;
  } finally {
    // Nothing may read the file after this.
    request.destroy();
    await sent.catch(() => {});
  }
}

/** Upload `file` into a thread; resolves with what Slack says of it (undefined when it says nothing). */
export async function uploadFile(
  slack: UploadClient,
  file: string,
  { filename, title, alt_text, ...where }: Upload,
  signal?: AbortSignal,
  /** Runs the one call that puts the file in the thread: its bytes are with Slack by then, however long they took. */
  share: <T>(post: () => Promise<T>) => Promise<T> = (post) => post(),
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
    await sendBytes(upload_url, source, size, signal);
    const done = await share(() =>
      slack.files.completeUploadExternal({ files: [{ id: file_id, title: title ?? filename }], ...where }),
    );
    return (done.files as Array<Record<string, any>> | undefined)?.[0];
  } finally {
    await source.close();
  }
}

/** Save what `response` carries as `file`; resolves with its size. A download that breaks off leaves nothing. */
export async function saveBody(response: Response, file: string, signal?: AbortSignal): Promise<number> {
  // Opened before the bytes are asked for: a stream that opens its file itself can still be opening it when `pipeline`
  // gives up (Node 20), and then creates it after the `unlink` below.
  const saved = await open(file, 'w', 0o600);
  try {
    const body = response.body ? Readable.fromWeb(response.body as any) : Readable.from([]);
    await pipeline(body, saved.createWriteStream(), { signal });
    return (await stat(file)).size;
  } catch (error) {
    await unlink(file).catch(() => {});
    throw error;
  } finally {
    // The stream closes it when it ends. This is for the call that fails before there is one, and a no-op otherwise.
    await saved.close().catch(() => {});
  }
}
