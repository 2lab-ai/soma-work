import { createSocket } from 'node:dgram';
import * as os from 'node:os';
import { isLoopbackHost } from './loopback';

/**
 * The llmux address to give a person for their own machine ({@link advertisedLlmuxBaseUrl}). The only I/O is
 * {@link defaultRouteIpv4}'s local routing-table lookup: nothing is sent, and no key is seen.
 */

/** The listen-everywhere addresses: as a destination they mean this machine, like loopback. */
const UNSPECIFIED_HOSTS: ReadonlySet<string> = new Set(['0.0.0.0', '[::]']);

/**
 * The names container engines give a container for the machine it runs on (Docker, Podman, Lima, OrbStack, …). Only
 * containers resolve them. Not every `.internal` name: companies use that ending for their own hosts.
 */
const CONTAINER_HOST_RE =
  /(^|\.)docker\.internal\.?$|^docker\.for\.|^host\.(containers|lima|orb|rancher-desktop|minikube|k3d)\.internal\.?$/i;

const LINK_LOCAL_RE = /^169\.254\./;
/** Carrier-grade NAT 100.64.0.0/10 — what Tailscale assigns. */
const CGNAT_RE = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
const RFC1918_RE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/**
 * Whether `address` is worth advertising to a coworker's machine. Rejects
 * loopback, link-local, and Tailscale CGNAT — a tailnet-only address is
 * exactly what the DM must NOT advertise (only tailscale-connected users can
 * reach it; 2026-08-21 user directive: advertise the IP, hostname-like
 * tailnet handles don't resolve for everyone).
 */
function isAdvertisableIpv4(address: string): boolean {
  return !address.startsWith('127.') && !LINK_LOCAL_RE.test(address) && !CGNAT_RE.test(address);
}

/**
 * The IPv4 the default route egresses from — the routing table's own answer
 * to "which of my addresses do peers reach me at". A UDP `connect()` performs
 * the route lookup locally and binds the local address WITHOUT sending any
 * packet, so this works offline-config-free and never touches the network.
 * `null` on failure/timeout or when the selected address is not advertisable
 * (e.g. the default route egresses over the tailnet).
 */
export function defaultRouteIpv4(): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = createSocket('udp4');
    let settled = false;
    const done = (value: string | null): void => {
      if (settled) return;
      settled = true;
      try {
        socket.close();
      } catch {
        /* already closed */
      }
      resolve(value);
    };
    const timer = setTimeout(() => done(null), 300);
    timer.unref?.();
    socket.on('error', () => done(null));
    try {
      socket.connect(53, '1.1.1.1', () => {
        clearTimeout(timer);
        try {
          const address = socket.address().address;
          done(address && isAdvertisableIpv4(address) ? address : null);
        } catch {
          done(null);
        }
      });
    } catch {
      done(null);
    }
  });
}

/**
 * Deterministic interface-enumeration fallback: every advertisable IPv4,
 * RFC1918 preferred over the rest, ties broken by sorted address — same
 * interface set in any enumeration order yields the
 * same answer. This is a POLICY fallback, not a routing decision; when a host
 * has several private NICs (VM bridges, secondary LANs) the route-aware
 * {@link defaultRouteIpv4} is authoritative and operators with exotic
 * topologies should pin `LLMUX_ADVERTISED_BASE_URL`.
 */
export function primaryLanIpv4(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string | null {
  const rfc1918: string[] = [];
  const other: string[] = [];
  for (const name of Object.keys(interfaces)) {
    for (const info of interfaces[name] ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (!isAdvertisableIpv4(info.address)) continue;
      (RFC1918_RE.test(info.address) ? rfc1918 : other).push(info.address);
    }
  }
  rfc1918.sort();
  other.sort();
  return rfc1918[0] ?? other[0] ?? null;
}

/** The address alone: a login, a query or a fragment in it is the operator's, not for whoever gets the address. */
const plainAddress = (url: URL): string => `${url.protocol}//${url.host}${url.pathname}`.replace(/\/+$/, '');

/** Test seam for {@link advertisedLlmuxBaseUrl}'s two IP sources. */
export interface AdvertiseProbes {
  routeProbe?: () => Promise<string | null>;
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
}

/**
 * The llmux address to ADVERTISE to a user's own machine — always an IP for
 * loopback deployments, or `null` when none can be determined.
 *
 * A bot usually reaches llmux at loopback (`http://localhost:3456`) — an address that means
 * "this bot host", not "the llmux server", when pasted into someone else's
 * terminal. Resolution order:
 *   1. `LLMUX_ADVERTISED_BASE_URL` env — operator override per deployment,
 *      normalized (trailing slashes stripped).
 *   2. A name only the bot's container knows ({@link CONTAINER_HOST_RE}) — `null`: a container cannot tell the
 *      address of the machine it runs on, so the operator has to set (1).
 *   3. Non-loopback `baseUrl` — already externally meaningful; passed through.
 *   4. Loopback `baseUrl` — host swapped for the default-route IPv4
 *      ({@link defaultRouteIpv4}), else the deterministic enumeration pick
 *      ({@link primaryLanIpv4}). Hostnames are NEVER substituted: tailnet/mDNS
 *      host names only resolve for tailscale/mDNS-capable clients, and sending
 *      one would ship instructions that fail on a plain office network. No IP →
 *      `null`; the caller reports a configuration error instead of a card.
 * Unparseable input is returned unchanged — the DM degrades to showing what
 * the operator configured instead of throwing away the whole card.
 */
export async function advertisedLlmuxBaseUrl(
  baseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  probes?: AdvertiseProbes,
): Promise<string | null> {
  const override = env.LLMUX_ADVERTISED_BASE_URL?.trim();
  try {
    if (override) return plainAddress(new URL(override));
    const url = new URL(baseUrl);
    if (CONTAINER_HOST_RE.test(url.hostname)) return null;
    if (!isLoopbackHost(url.hostname) && !UNSPECIFIED_HOSTS.has(url.hostname)) return plainAddress(url);
    const ip = (await (probes?.routeProbe ?? defaultRouteIpv4)()) ?? primaryLanIpv4(probes?.interfaces);
    if (!ip) return null;
    url.hostname = ip;
    return plainAddress(url);
  } catch {
    return override?.replace(/\/+$/, '') || baseUrl;
  }
}
