/**
 * #1552 (carried, "RN-5 전 필수"): which MCP servers of a node card stay on the main side (relayed). Before, only a
 * server with `env` or `headers` was relayed — one whose credential sat in its arguments (`--api-key …`) or its URL
 * (`?token=…`, `user:pass@`) went to the node as it was, credential and all. Now a credential-looking argument or URL
 * keeps the server on the main side, and those values join the relayed secrets the wire guard refuses in a spawn frame.
 */
import { describe, expect, it } from 'vitest';
import { splitNodeMcpServers } from '../../mcp-config-builder';
import { relayedValues } from '../node-turns';

let n = 0;
const ids = () => `relay_${String(++n).padStart(8, '0')}`;

function split(config: Record<string, unknown>) {
  const out = splitNodeMcpServers({ ext: config }, ids);
  return { relayed: out.relays.length === 1, values: out.relays[0] ? relayedValues(out.relays[0].config) : [] };
}

describe('a server whose credential is in its arguments or its URL stays on the main side (#1552)', () => {
  it.each([
    [
      'a flag and its value',
      { command: 'npx', args: ['-y', 'some-mcp', '--api-key', 'sk-live-1234567890'] },
      'sk-live-1234567890',
    ],
    ['flag=value', { command: 'npx', args: ['some-mcp', '--token=abcdef1234567890'] }, 'abcdef1234567890'],
    ['a password flag', { command: 'db-mcp', args: ['--password', 'hunter2hunter2'] }, 'hunter2hunter2'],
    [
      'a known token shape',
      { command: 'gh-mcp', args: ['ghp_abcdefghijklmnopqrstuvwxyz0123456789'] },
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    ],
    [
      'a URL query credential',
      { type: 'http', url: 'https://api.example.com/mcp?access_token=XYZsecret12345' },
      'XYZsecret12345',
    ],
    ['URL user info', { type: 'sse', url: 'https://user:pass1234567@mcp.example.com/sse' }, 'pass1234567'],
    [
      'a URL in an argument',
      { command: 'proxy-mcp', args: ['--upstream', 'https://x.example.com/?key=k-0123456789ab'] },
      'k-0123456789ab',
    ],
    // Review of #1564 (bot P1): a URL whose user part alone is the credential.
    [
      'URL user info without a password',
      { type: 'http', url: 'https://opaque-api-token-1534@mcp.example/rpc' },
      'opaque-api-token-1534',
    ],
    // Review of #1564 at 8a723aa8 (bot P1): a URL as the value of a flag whose name says nothing.
    [
      'a URL as a flag value (query credential)',
      { command: 'x-mcp', args: ['--endpoint=https://api.example/mcp?api_key=MAIN_SECRET_1534'] },
      'MAIN_SECRET_1534',
    ],
    [
      'a URL as a flag value (user info)',
      { command: 'x-mcp', args: ['--url=https://alice:opaque-password-1534@service.example/mcp'] },
      'opaque-password-1534',
    ],
    [
      'a token shape as a flag value',
      { command: 'x-mcp', args: ['--auth-header-value=ghp_abcdefghijklmnopqrstuvwxyz0123'] },
      'ghp_abcdefghijklmnopqrstuvwxyz0123',
    ],
    [
      'a URL in a name=value argument',
      { command: 'x-mcp', args: ['upstream=https://u:pw-0123456789@h.example/'] },
      'pw-0123456789',
    ],
    // Bot P2: user info with a malformed percent escape is kept as written — never an exception that ends the turn.
    [
      'URL user info that does not decode',
      { command: 'x-mcp', args: ['https://user:50%off-secret@example.com/mcp'] },
      '50%off-secret',
    ],
    // Review round 1 of #1564 (astra P1): a credential flag's value is its value whatever it starts with — `-` too.
    [
      'a credential flag=value whose value starts with -',
      { command: 'x-mcp', args: ['--token=-abcSECRET1534xyz'] },
      '-abcSECRET1534xyz',
    ],
    [
      'a credential flag whose next argument starts with -',
      { command: 'x-mcp', args: ['--api-key', '-k3yS3CRET-1534', '--port', '8080'] },
      '-k3yS3CRET-1534',
    ],
  ])('%s', (_label, config, secret) => {
    const { relayed, values } = split(config);
    expect(relayed).toBe(true);
    expect(values).toContain(secret);
  });

  it('a credential flag keeps its server on the main side whatever its value looks like — even none', () => {
    for (const args of [['--token='], ['--password'], ['--client-secret', '--verbose'], ['--auth-token=-']]) {
      expect(split({ command: 'x-mcp', args }).relayed, JSON.stringify(args)).toBe(true);
    }
    // The next argument that is itself a long option is not taken for the value (nothing of it is a secret).
    expect(split({ command: 'x-mcp', args: ['--client-secret', '--verbose'] }).values).not.toContain('--verbose');
  });

  it.each([
    [
      'a plain stdio server',
      { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp/U0X/work'] },
    ],
    ['a URL with nothing secret', { type: 'http', url: 'https://mcp.example.com/mcp?region=eu' }],
    ['a flag that only names a key file path', { command: 'x-mcp', args: ['--config', '/etc/x.json', '--verbose'] }],
  ])('%s still goes to the node as it is', (_label, config) => {
    expect(split(config).relayed).toBe(false);
  });
});
