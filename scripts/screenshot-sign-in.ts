/**
 * The dashboard asks everyone to sign in, a dev server too. Importing this gives the script's own server a viewer token,
 * and `signedIn(browser)` makes every context of that browser carry it.
 */
import type { Browser } from 'playwright';

export const VIEWER_TOKEN = 'shot-token';
process.env.CONVERSATION_VIEWER_TOKEN = VIEWER_TOKEN;

export function signedIn(browser: Browser): Browser {
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (options) => {
    const context = await newContext(options);
    const value = encodeURIComponent(`bearer:${VIEWER_TOKEN}`);
    await context.addCookies([{ name: 'soma_dash_token', value, domain: '127.0.0.1', path: '/' }]);
    return context;
  };
  return browser;
}
