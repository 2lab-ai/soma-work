/**
 * RN-9 (#1540, review K7) — the places on a node that no allowed root and no chosen checkout may be, hold or lie inside:
 * what the node (or its user) runs or trusts outside any sandbox — the home's startup and trust files and folders and
 * its credential places (the same the main host keeps every session off: `src/sandbox/admin-sandbox-profile.ts` — a
 * test holds this list to that one) — and the system's launch folders. A turn writes its checkout; a checkout that is
 * one of these, or holds one, would let it plant what runs outside the sandbox (a LaunchAgent, a shell rc file, a git
 * config) or reach a login.
 *
 * One list for both sides (rules/packaging.md): the main side's judgment at choose time (`src/remote-node/node-checkouts.ts`)
 * and the node's own check at every spawn (`packages/soma-agent/src/checkout.ts`), each resolving it against the
 * node's home as the node spells it.
 */

/** Under the home: files and folders that run, or are trusted, outside the sandbox. */
const HOME_STARTUP = [
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.zlogin',
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.profile',
  '.gitconfig',
  '.soma-work-git-credential',
  '.claude/settings.json',
  '.claude/settings.local.json',
  'Library/LaunchAgents',
  '.ssh',
  '.config/git',
  '.config/fish',
  // Linux: the user's units and autostart entries run at login.
  '.config/systemd',
  '.config/autostart',
] as const;

/** Under the home: credential files and folders (ssh keys, the gh login, cloud and registry logins). */
const HOME_CREDENTIALS = [
  '.ssh',
  '.config/gh',
  '.config/gcloud',
  '.aws',
  '.azure',
  '.kube',
  '.docker/config.json',
  '.netrc',
  '.git-credentials',
  '.gnupg',
] as const;

/** The system's launch folders (whoever can write them runs code at the next boot or login). */
const SYSTEM_LAUNCH = ['/Library/LaunchAgents', '/Library/LaunchDaemons', '/etc', '/private/etc'] as const;

function join(home: string, rel: string): string {
  return `${home.replace(/\/+$/, '')}/${rel}`;
}

/** Every protected place for a node whose home is spelled `homes` (as configured, and its real path). */
export function protectedPlacesOf(homes: readonly string[]): string[] {
  const places = new Set<string>(SYSTEM_LAUNCH);
  for (const home of homes) {
    if (!home.startsWith('/')) continue;
    for (const rel of [...HOME_STARTUP, ...HOME_CREDENTIALS]) places.add(join(home, rel));
  }
  return [...places];
}

function within(outer: string, inner: string): boolean {
  if (outer === '/') return true;
  return inner === outer || inner.startsWith(`${outer}/`);
}

/** The protected place `p` is, holds or lies inside — or undefined. */
export function protectedPlaceOf(p: string, places: readonly string[]): string | undefined {
  return places.find((place) => within(place, p) || within(p, place));
}

/**
 * RN-9 (#1540, review K7') — the target among `targets` (where the protected places lead through links, as the node
 * resolves them) that makes `p` refused: an allowed root that is or lies in one (a root may hold one — its checkouts
 * holding it are refused); a checkout that is, holds or lies in one (an rc file linked into a dotfiles checkout).
 */
export function protectedTargetOf(
  p: string,
  targets: readonly string[],
  kind: 'root' | 'checkout',
): string | undefined {
  return targets.find((target) => within(target, p) || (kind === 'checkout' && within(p, target)));
}

/**
 * RN-9 (#1540, review R6 N2) — the folder among `left` (folders a `..` leaves on the way of a protected place's links, as
 * the node resolves them) that makes `p` — an allowed root or a checkout — refused: one strictly inside it, whose entry a
 * turn there can swap for a link (the `..` then leads elsewhere). A root or checkout that is such a folder or lies below
 * one cannot replace it.
 */
export function protectedLeftOf(p: string, left: readonly string[]): string | undefined {
  return left.find((folder) => folder !== p && within(p, folder));
}
