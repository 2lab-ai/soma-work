import type * as os from 'node:os';
import { describe, expect, it } from 'vitest';
import { advertisedLlmuxBaseUrl, primaryLanIpv4 } from '../advertised-address';

/**
 * Fake os.networkInterfaces() output. Addresses are documentation/test values
 * only (RFC 5737 for public, arbitrary high RFC1918 for LAN) — never real
 * fleet addresses (the repo's sanitize scan forbids them).
 */
function fakeInterfaces(spec: Record<string, string[]>): NodeJS.Dict<os.NetworkInterfaceInfo[]> {
  return Object.fromEntries(
    Object.entries(spec).map(([name, addrs]) => [
      name,
      addrs.map((address) => ({
        address,
        family: address.includes(':') ? 'IPv6' : 'IPv4',
        internal: name === 'lo0',
      })),
    ]),
  ) as unknown as NodeJS.Dict<os.NetworkInterfaceInfo[]>;
}

const TYPICAL = fakeInterfaces({
  lo0: ['127.0.0.1'],
  utun3: ['100.100.7.7'], // tailscale CGNAT
  awdl0: ['169.254.10.20'], // link-local
  en0: ['fe80::1', '192.168.77.10'], // LAN
});

/** Probe that forces the enumeration fallback (as if the route lookup failed). */
const NO_ROUTE = { routeProbe: async () => null };

describe('primaryLanIpv4', () => {
  it('picks the RFC1918 LAN address, skipping loopback/link-local/tailscale CGNAT', () => {
    expect(primaryLanIpv4(TYPICAL)).toBe('192.168.77.10');
  });

  it('falls back to any other non-internal IPv4 when no RFC1918 address exists', () => {
    expect(primaryLanIpv4(fakeInterfaces({ en0: ['203.0.113.7'] }))).toBe('203.0.113.7');
  });

  it('returns null when only loopback/CGNAT/link-local exist', () => {
    expect(primaryLanIpv4(fakeInterfaces({ lo0: ['127.0.0.1'], utun3: ['100.100.7.7'] }))).toBeNull();
  });

  it('is deterministic across interface enumeration order (sorted addresses)', () => {
    const a = fakeInterfaces({ en0: ['192.168.77.10'], en5: ['10.9.8.7'] });
    const b = fakeInterfaces({ en5: ['10.9.8.7'], en0: ['192.168.77.10'] });
    expect(primaryLanIpv4(a)).toBe(primaryLanIpv4(b));
  });

  it('pins the CGNAT (100.64/10) boundaries exactly', () => {
    // inside the block → skipped entirely (only candidates below are outside)
    expect(primaryLanIpv4(fakeInterfaces({ x: ['100.64.0.1'] }))).toBeNull();
    expect(primaryLanIpv4(fakeInterfaces({ x: ['100.127.255.254'] }))).toBeNull();
    // outside the block → usable (lands in the non-RFC1918 bucket)
    expect(primaryLanIpv4(fakeInterfaces({ x: ['100.63.255.254'] }))).toBe('100.63.255.254');
    expect(primaryLanIpv4(fakeInterfaces({ x: ['100.128.0.1'] }))).toBe('100.128.0.1');
  });

  it('pins the 172.16/12 RFC1918 boundaries exactly', () => {
    // inside → preferred over a public candidate
    const inside = fakeInterfaces({ a: ['172.16.0.1'], b: ['203.0.113.7'] });
    expect(primaryLanIpv4(inside)).toBe('172.16.0.1');
    const insideHigh = fakeInterfaces({ a: ['172.31.255.254'], b: ['203.0.113.7'] });
    expect(primaryLanIpv4(insideHigh)).toBe('172.31.255.254');
    // outside → not treated as RFC1918 (public candidate sorts first here)
    const outside = fakeInterfaces({ a: ['172.15.0.1'], b: ['10.0.0.5'] });
    expect(primaryLanIpv4(outside)).toBe('10.0.0.5');
    const outsideHigh = fakeInterfaces({ a: ['172.32.0.1'], b: ['10.0.0.5'] });
    expect(primaryLanIpv4(outsideHigh)).toBe('10.0.0.5');
  });
});

describe('advertisedLlmuxBaseUrl', () => {
  it('prefers the default-route IP for loopback hosts (keeping port + scheme)', async () => {
    const out = await advertisedLlmuxBaseUrl(
      'http://localhost:3456',
      {},
      {
        routeProbe: async () => '192.168.77.99',
        interfaces: TYPICAL,
      },
    );
    expect(out).toBe('http://192.168.77.99:3456');
  });

  it('falls back to interface enumeration when the route probe fails', async () => {
    const out = await advertisedLlmuxBaseUrl('http://127.0.0.1:3456', {}, { ...NO_ROUTE, interfaces: TYPICAL });
    expect(out).toBe('http://192.168.77.10:3456');
  });

  it('returns null (NOT a hostname) when no advertisable IP exists — IP-only contract', async () => {
    const out = await advertisedLlmuxBaseUrl(
      'http://localhost:3456',
      {},
      {
        ...NO_ROUTE,
        interfaces: fakeInterfaces({ lo0: ['127.0.0.1'], utun3: ['100.100.7.7'] }),
      },
    );
    expect(out).toBeNull();
  });

  it('passes non-loopback URLs through (trailing slash stripped)', async () => {
    expect(await advertisedLlmuxBaseUrl('http://llmux-box:3456/', {}, NO_ROUTE)).toBe('http://llmux-box:3456');
  });

  // Names a container engine gives its containers for the machine they run on: nobody else can resolve them, and the
  // container cannot tell that machine's own address.
  it.each([
    'http://host.docker.internal:3456',
    'http://HOST.docker.internal.:3456',
    'http://gateway.docker.internal:3456',
    'http://docker.for.mac.host.internal:3456',
    'http://host.containers.internal:3456',
    'http://host.lima.internal:3456',
    'http://host.orb.internal:3456',
  ])('never hands out %s: null, or the address the operator set', async (baseUrl) => {
    const probes = { routeProbe: async () => '172.17.0.2', interfaces: TYPICAL };
    expect(await advertisedLlmuxBaseUrl(baseUrl, {}, probes)).toBeNull();
    const env = { LLMUX_ADVERTISED_BASE_URL: 'http://192.168.77.10:3456' };
    expect(await advertisedLlmuxBaseUrl(baseUrl, env, probes)).toBe('http://192.168.77.10:3456');
  });

  it("passes a company's own .internal name through", async () => {
    expect(await advertisedLlmuxBaseUrl('http://llmux.corp.internal:3456', {}, NO_ROUTE)).toBe(
      'http://llmux.corp.internal:3456',
    );
  });

  it('a name that only starts like loopback is another machine', async () => {
    const probe = { routeProbe: async () => '10.9.8.7' };
    expect(await advertisedLlmuxBaseUrl('http://127.example.com:3456', {}, probe)).toBe('http://127.example.com:3456');
  });

  it('prefers the LLMUX_ADVERTISED_BASE_URL override, normalized', async () => {
    const env = { LLMUX_ADVERTISED_BASE_URL: 'http://llmux.example.test:3456/' };
    expect(await advertisedLlmuxBaseUrl('http://localhost:3456', env, NO_ROUTE)).toBe('http://llmux.example.test:3456');
  });

  it('never hands out a login that stands in the address', async () => {
    const env = { LLMUX_ADVERTISED_BASE_URL: 'https://bot:pass@llmux.example.com/base/?token=t#x' };
    expect(await advertisedLlmuxBaseUrl('http://localhost:3456', env)).toBe('https://llmux.example.com/base');
    // Without a scheme too, which `URL` reads as one: `llmux-box:3456`.
    for (const written of ['llmux-box:3456/', 'bot:pass@llmux-box:3456']) {
      expect(await advertisedLlmuxBaseUrl('http://localhost:3456', { LLMUX_ADVERTISED_BASE_URL: written })).toBe(
        'llmux-box:3456',
      );
    }
    expect(await advertisedLlmuxBaseUrl('https://bot:pass@llmux.example.com:8443/', {})).toBe(
      'https://llmux.example.com:8443',
    );
  });

  it('a probe that throws is one without an answer: the interfaces are asked, never the loopback address given', async () => {
    const routeProbe = async () => {
      throw new Error('out of sockets');
    };
    expect(await advertisedLlmuxBaseUrl('http://localhost:3456', {}, { routeProbe, interfaces: {} })).toBeNull();
  });

  it('returns unparseable input unchanged rather than throwing', async () => {
    expect(await advertisedLlmuxBaseUrl('not a url', {}, NO_ROUTE)).toBe('not a url');
  });

  it('recognizes loopback aliases (trailing-dot FQDN, IPv4-mapped IPv6) and the listen-everywhere addresses', async () => {
    const probe = { routeProbe: async () => '10.9.8.7' };
    expect(await advertisedLlmuxBaseUrl('http://0.0.0.0:3456', {}, probe)).toBe('http://10.9.8.7:3456');
    expect(await advertisedLlmuxBaseUrl('http://[::]:3456', {}, probe)).toBe('http://10.9.8.7:3456');
    expect(await advertisedLlmuxBaseUrl('http://localhost.:3456', {}, probe)).toBe('http://10.9.8.7:3456');
    expect(await advertisedLlmuxBaseUrl('http://[::ffff:127.0.0.1]:3456', {}, probe)).toBe('http://10.9.8.7:3456');
  });
});
