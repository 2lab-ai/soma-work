/** What was said in a recording that somebody attached, by the same Whisper that writes dictations. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Logger } from '../logger';
import { getDictationA2tService } from './a2t-service';

const logger = new Logger('VoiceNote');

/** Whoever sent it waits: a longer one goes as the file alone. */
const WAIT_MS = 60_000;

/** Undefined: there is no Whisper here, or it did not come to an end in time. The recording itself goes on as it is. */
export async function saidInVoiceNote(
  file: { name: string; data: Buffer },
  service: Pick<
    NonNullable<ReturnType<typeof getDictationA2tService>>,
    'isReady' | 'transcribe'
  > | null = getDictationA2tService(),
): Promise<string | undefined> {
  if (!service?.isReady()) return undefined;
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voice-note-'));
  const at = path.join(folder, `note${/\.[A-Za-z0-9]{1,8}$/.exec(file.name)?.[0] ?? ''}`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await fs.promises.writeFile(at, file.data, { mode: 0o600 });
    const said = service.transcribe(at).finally(() => fs.promises.rm(folder, { recursive: true, force: true }));
    // It is still read when nobody waits any more: its folder goes only then.
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), WAIT_MS);
    });
    return (await Promise.race([said, late]))?.text.trim() || undefined;
  } catch (error) {
    logger.warn('A voice note was not written out', { error: (error as Error).message });
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
