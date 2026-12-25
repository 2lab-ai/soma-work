import { isIPv4 } from 'node:net';

/**
 * Whether `hostname`, as a parsed `URL` gives it, is this machine: `localhost`, 127.0.0.0/8 or `::1`, in any spelling
 * (`URL` turns `127.1`, `0x7f.0.0.1` or `[0:0:0:0:0:0:0:1]` into the plain address). `127.example.com` is a name
 * anyone can register, not an address.
 */
export function isLoopbackHost(hostname: string): boolean {
  // `URL` keeps the brackets of an IPv6 address and the final dot of a name.
  const host = hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
  if (host === 'localhost' || host === '::1') return true;
  if (isIPv4(host)) return host.startsWith('127.');
  // `[::ffff:127.0.0.1]`, which `URL` writes in hex.
  return /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host);
}

/** Whether a connection to `hostname` stays on this machine: loopback, or the listen-everywhere address of it. */
export function isThisMachine(hostname: string): boolean {
  return isLoopbackHost(hostname) || hostname === '0.0.0.0' || hostname === '[::]';
}

/**
 * The address alone, for people and logs: a login, a query or a fragment in it is the operator's. What is no URL comes
 * back as it is, less a login and the slashes at its end.
 */
export function plainAddress(address: string): string {
  let plain = address;
  try {
    // `llmux-box:3456` is an address without a scheme; `URL` alone would take `llmux-box:` for one.
    const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(address);
    const url = new URL(scheme ? address : `http://${address}`);
    plain = `${scheme ? `${url.protocol}//` : ''}${url.host}${url.pathname}`;
  } catch {
    // Shown as the operator wrote it: that is how they see what is wrong.
    plain = address.replace(/^([a-z][a-z0-9+.-]*:(?=\/))?(\/*).*@/i, '$1$2');
  }
  return plain.replace(/\/+$/, '');
}
