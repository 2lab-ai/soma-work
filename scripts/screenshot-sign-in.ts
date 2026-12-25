/**
 * The dashboard asks everyone to sign in, a dev server too. Importing this gives the script's own server a viewer token
 * of this run and keeps it on this machine; `signedIn(browser)` makes every context of that browser carry the token.
 */
import { randomUUID } from 'node:crypto';
import type { Browser } from 'playwright';

const HOST = '127.0.0.1';
export const VIEWER_TOKEN = randomUUID();
process.env.CONVERSATION_VIEWER_TOKEN = VIEWER_TOKEN;
process.env.CONVERSATION_VIEWER_HOST = HOST;
process.env.CONVERSATION_VIEWER_URL = '';

export function signedIn(browser: Browser): Browser {
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (options) => {
    const context = await newContext(options);
    const value = encodeURIComponent(`bearer:${VIEWER_TOKEN}`);
    await context.addCookies([{ name: 'soma_dash_token', value, domain: HOST, path: '/' }]);
    return context;
  };
  return browser;
}
