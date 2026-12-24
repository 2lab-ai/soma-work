/** A Slack that takes files: `slack.files` of a slack-mcp, and the address their bytes go to. */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface TakenFile {
  file: Buffer;
  filename: string;
  [arg: string]: unknown;
}

/** `taken` fills as uploads complete, each with its bytes and the arguments Slack got. */
export async function slackFiles(file: Record<string, unknown> = {}): Promise<{
  files: Record<string, unknown>;
  taken: TakenFile[];
}> {
  const bytes = new Map<string, Buffer>();
  const names = new Map<string, string>();
  const taken: TakenFile[] = [];
  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (part) => parts.push(part));
    req.on('end', () => {
      bytes.set((req.url ?? '').slice(1), Buffer.concat(parts));
      res.end('OK');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.unref();
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    taken,
    files: {
      getUploadURLExternal: async ({ filename }: { filename: string }) => {
        const id = `F${names.size + 1}`;
        names.set(id, filename);
        return { ok: true, upload_url: `${base}/${id}`, file_id: id };
      },
      completeUploadExternal: async (args: { files: Array<{ id: string }> }) => {
        const [{ id }] = args.files;
        taken.push({ ...args, file: bytes.get(id) as Buffer, filename: names.get(id) as string });
        return { ok: true, files: [{ id, name: names.get(id), permalink: `https://x.test/${id}`, ...file }] };
      },
    },
  };
}
