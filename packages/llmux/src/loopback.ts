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
