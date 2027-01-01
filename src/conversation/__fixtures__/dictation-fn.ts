/** One function of the dictation script, as the pages have it: it is written once, outside of the dashboard's template. */
import { DICTATION_JS } from '../dictation-client';

export function dictationFn(name: string): string {
  const found = new RegExp(`\\n((?:async )?function ${name}\\([\\s\\S]*?\\n}\\n)`).exec(DICTATION_JS);
  if (!found) throw new Error(`client function ${name} not found`);
  return found[1];
}
