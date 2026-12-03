/**
 * One way to reach headless Chromium, shared by the html renderer (render.mjs) and the page gate of
 * using-human-readable (check-page.mjs): find Playwright, launch, open an offline context, take a screenshot.
 *
 * Playwright is required by absolute path from two explicit places, in this order:
 *   1. the plugin's own copy — `<plugin root>/node_modules/playwright` (the plugin root is three folders above
 *      this file: `…/skills/html/renderer`);
 *   2. the repository the plugin ships inside — `<repo>/package.json`, two folders above the plugin root, and
 *      only when that package.json names playwright as a dependency.
 * Nothing else is tried: no walk up from the working directory, no NODE_PATH, no download. When neither place has
 * it, or the browser cannot start, callers get a RenderUnavailable and exit with EXIT_UNAVAILABLE.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXIT_UNAVAILABLE = 2;

/** The page could not be rendered at all: no module, no browser, or the browser died. */
export class RenderUnavailable extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'RenderUnavailable';
  }
}

const HERE = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = resolve(HERE, '..', '..', '..');
const REPO_ROOT = resolve(PLUGIN_ROOT, '..', '..');

/**
 * The explicit folders Playwright may be loaded from, in order: `<root>/node_modules/playwright` and nothing else.
 * It is required by that absolute path, so Node's own search (parent folders, NODE_PATH, global folders) never runs.
 */
export function playwrightFolders() {
  const folders = [join(PLUGIN_ROOT, 'node_modules', 'playwright')];
  try {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    if (pkg.dependencies?.playwright || pkg.devDependencies?.playwright)
      folders.push(join(REPO_ROOT, 'node_modules', 'playwright'));
  } catch {
    // no package.json there, or not JSON: not a place to look
  }
  return folders;
}

/** Playwright's `chromium`, from the first anchor that has it. Throws RenderUnavailable when none does. */
export function loadChromium() {
  const tried = [];
  for (const folder of playwrightFolders()) {
    if (!existsSync(join(folder, 'package.json'))) continue;
    try {
      const { chromium } = createRequire(import.meta.url)(folder);
      if (chromium) return chromium;
    } catch (err) {
      tried.push(`${folder}: ${err?.code ?? err?.message ?? err}`);
    }
  }
  throw new RenderUnavailable(
    `playwright not found (looked in ${join(PLUGIN_ROOT, 'node_modules')} and ${REPO_ROOT})${tried.length ? ` — ${tried.join('; ')}` : ''}`,
  );
}

/**
 * Launch headless Chromium. Throws RenderUnavailable when the module or the browser is missing.
 * `args` are extra Chromium switches (the page gate turns off subpixel text colouring to count pixels).
 */
export async function launchChromium(chromium = loadChromium(), { args = [] } = {}) {
  try {
    return await chromium.launch({ headless: true, args });
  } catch (err) {
    throw new RenderUnavailable(`chromium did not start: ${String(err?.message ?? err).split('\n')[0]}`, { cause: err });
  }
}

/**
 * A fresh context that reaches nothing outside one document: the network is off, and every request other than
 * the load of `document` itself (a URL; a `#fragment` is ignored) is aborted and reported to
 * `onBlocked(url, resourceType)` unless `allow(url)` accepts it. A page that sends itself elsewhere is stopped too.
 */
export async function offlineContext(
  browser,
  { document, viewport, colorScheme = 'light', allow = () => false, onBlocked = () => {} },
) {
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    colorScheme,
    serviceWorkers: 'block',
    offline: true,
  });
  await context.route('**/*', (route) => {
    const request = route.request();
    const own = request.isNavigationRequest() && request.frame().parentFrame() === null;
    if (own && request.url().split('#')[0] === document) return route.continue();
    if (allow(request.url())) return route.continue();
    onBlocked(request.url(), request.resourceType());
    return route.abort('blockedbyclient');
  });
  return context;
}

/** A PNG of the page as composited, with nothing moving: animations ended and the text caret hidden. */
export function screenshotPng(page, { fullPage = false } = {}) {
  return page.screenshot({ type: 'png', fullPage, animations: 'disabled', caret: 'hide', scale: 'css' });
}
