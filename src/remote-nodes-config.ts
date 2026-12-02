/**
 * The remote-node registration switch (#1529, .prd/42 §7): `config.json`
 *
 *   "remoteNodes": { "registration": true, "publicUrl": "https://soma.example.com" }
 *
 * `registration` (default false) opens what lets a user register their own machine as a node: the `agent install`
 * Slack command, `GET /agent/install.sh`, `POST /api/agent/register`, the control and data endpoints
 * (`/agent/connect`, `/agent/channel/<id>`) and the settings page's 노드 tab. Off, none of them exists — the routes
 * answer 404 and the words `agent install` are not a command. Registering is not running: no card runs on a node
 * until `dispatch` (RN-5), which does not exist yet.
 *
 * `publicUrl` is the main origin a node dials — https, or plain http on this machine only — and is baked into the
 * install line and the install script. Registration without a usable one stays off (with a warning): a half-on switch
 * would hand out an install line that cannot work.
 *
 * Read once at boot (`src/index.ts`); a change needs a restart. Pure: this module loads nothing of the remote code,
 * which is loaded lazily only when the switch is on — save the start's sweep of node turns' git tokens, which runs
 * whatever the switch says and loads only the ledger's code, only when a ledger is on disk (`remote-node-git-sweep.ts`).
 */

export interface RemoteNodesConfig {
  readonly registration: boolean;
  /** Set exactly when `registration` is on: the origin, no trailing slash. */
  readonly publicUrl?: string;
}

const OFF: RemoteNodesConfig = { registration: false };
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

let current: RemoteNodesConfig = OFF;

/** `text` as a main origin a node can dial (`https://host[:port]`, or `http://` on this machine), or undefined. */
export function normalizePublicUrl(text: unknown): string | undefined {
  if (typeof text !== 'string' || text.trim() === '') return undefined;
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) return undefined;
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash || url.username || url.password) {
    return undefined;
  }
  return url.origin;
}

/** The `remoteNodes` section as it takes effect; `warn` hears why a present section is off or partly ignored. */
export function parseRemoteNodesConfig(raw: unknown, warn: (message: string) => void = () => {}): RemoteNodesConfig {
  if (raw === undefined || raw === null) return OFF;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    warn('config.json#remoteNodes must be a JSON object — remote node registration is off');
    return OFF;
  }
  const section = raw as Record<string, unknown>;
  if (section.dispatch !== undefined && section.dispatch !== false) {
    warn('config.json#remoteNodes.dispatch is not available yet (RN-5) — ignored; no card runs on a node');
  }
  const registration = section.registration;
  if (registration === undefined || registration === false) return OFF;
  if (registration !== true) {
    warn('config.json#remoteNodes.registration must be true or false — remote node registration is off');
    return OFF;
  }
  const publicUrl = normalizePublicUrl(section.publicUrl);
  if (!publicUrl) {
    warn(
      'config.json#remoteNodes.publicUrl must be the main host origin nodes dial (https://…, or http:// on this machine only) — remote node registration is off',
    );
    return OFF;
  }
  return { registration: true, publicUrl };
}

/** Install the switch (boot, once). */
export function setRemoteNodesConfig(config: RemoteNodesConfig): void {
  current = config.registration && config.publicUrl ? { registration: true, publicUrl: config.publicUrl } : OFF;
}

export function getRemoteNodesConfig(): RemoteNodesConfig {
  return current;
}

export function isNodeRegistrationOn(): boolean {
  return current.registration;
}
