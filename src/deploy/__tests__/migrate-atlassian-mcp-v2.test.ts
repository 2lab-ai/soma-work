/**
 * Boot-time config.json rewrite: an MCP server whose endpoint is one of
 * Atlassian's v1 addresses moves to https://mcp.atlassian.com/v2/mcp.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ATLASSIAN_MCP_V2_URL, migrateAtlassianMcpV2 } from '../migrate-atlassian-mcp-v2';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function configFileWith(config: unknown): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlassian-mcp-v2-'));
  roots.push(root);
  const configFile = path.join(root, 'config.json');
  if (config !== undefined) fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return configFile;
}

function read(configFile: string): any {
  return JSON.parse(fs.readFileSync(configFile, 'utf8'));
}

describe('migrateAtlassianMcpV2', () => {
  it('moves an sse entry on /v1/sse to http on /v2/mcp and leaves every other server as it was', () => {
    const other = { type: 'http', url: 'https://example.com/mcp', headers: { 'X-Key': 'k' } };
    const local = { command: 'npx', args: ['server'], env: { A: '1' } };
    const configFile = configFileWith({
      mcpServers: { other, jira: { type: 'sse', url: 'https://mcp.atlassian.com/v1/sse' }, local },
    });

    expect(migrateAtlassianMcpV2({ configFile, env: {} })).toEqual({
      outcome: 'migrated',
      servers: ['jira'],
      skipped: [],
    });
    const servers = read(configFile).mcpServers;
    expect(servers).toEqual({ other, jira: { type: 'http', url: ATLASSIAN_MCP_V2_URL }, local });
    expect(Object.keys(servers)).toEqual(['other', 'jira', 'local']);
  });

  it('accepts the explicit :443 port and any host case', () => {
    const configFile = configFileWith({
      mcpServers: { jira: { type: 'sse', url: 'https://MCP.Atlassian.com:443/v1/sse' } },
    });

    expect(migrateAtlassianMcpV2({ configFile, env: {} }).outcome).toBe('migrated');
    expect(read(configFile).mcpServers.jira).toEqual({ type: 'http', url: ATLASSIAN_MCP_V2_URL });
  });

  it('leaves a literal v1 URL whose transport is a ${VAR} placeholder, and reports it', () => {
    const entry = { type: '${MCP_TRANSPORT:-sse}', url: 'https://mcp.atlassian.com/v1/sse' };
    const configFile = configFileWith({ mcpServers: { jira: entry } });

    expect(migrateAtlassianMcpV2({ configFile, env: {} })).toEqual({
      outcome: 'up-to-date',
      servers: [],
      skipped: ['jira'],
    });
    expect(read(configFile).mcpServers.jira).toEqual(entry);
  });

  it('moves an http entry on /v1/mcp and keeps its token header', () => {
    const configFile = configFileWith({
      mcpServers: {
        jira: {
          type: 'http',
          url: 'https://mcp.atlassian.com/v1/mcp',
          headers: { Authorization: 'Basic ZGV2QGV4YW1wbGUuY29tOnRva2Vu' },
        },
      },
    });

    expect(migrateAtlassianMcpV2({ configFile }).outcome).toBe('migrated');
    expect(read(configFile).mcpServers.jira).toEqual({
      type: 'http',
      url: 'https://mcp.atlassian.com/v2/mcp',
      headers: { Authorization: 'Basic ZGV2QGV4YW1wbGUuY29tOnRva2Vu' },
    });
  });

  it('moves /v1/mcp/authv2, keeps a query string and a trailing slash form', () => {
    const configFile = configFileWith({
      mcpServers: {
        a: { type: 'http', url: 'https://mcp.atlassian.com/v1/mcp/authv2' },
        b: { type: 'http', url: 'https://mcp.atlassian.com/v1/mcp?tools=all' },
        c: { type: 'http', url: 'https://mcp.atlassian.com/v1/mcp/' },
      },
    });

    expect(migrateAtlassianMcpV2({ configFile })).toEqual({
      outcome: 'migrated',
      servers: ['a', 'b', 'c'],
      skipped: [],
    });
    const servers = read(configFile).mcpServers;
    expect(servers.a.url).toBe('https://mcp.atlassian.com/v2/mcp');
    expect(servers.b.url).toBe('https://mcp.atlassian.com/v2/mcp?tools=all');
    expect(servers.c.url).toBe('https://mcp.atlassian.com/v2/mcp');
  });

  it('keeps ${VAR} placeholders verbatim and rewrites the default inside one', () => {
    const configFile = configFileWith({
      mcpServers: {
        atlassian: {
          type: 'http',
          url: '${ATLASSIAN_MCP_URL:-https://mcp.atlassian.com/v1/mcp}',
          headers: { Authorization: 'Basic ${JIRA_PAT_TOKEN}' },
        },
      },
    });

    expect(migrateAtlassianMcpV2({ configFile, env: {} })).toEqual({
      outcome: 'migrated',
      servers: ['atlassian'],
      skipped: [],
    });
    expect(read(configFile).mcpServers.atlassian).toEqual({
      type: 'http',
      url: '${ATLASSIAN_MCP_URL:-https://mcp.atlassian.com/v2/mcp}',
      headers: { Authorization: 'Basic ${JIRA_PAT_TOKEN}' },
    });
  });

  it('leaves the file untouched when every entry is already on v2 or is not Atlassian', () => {
    const config = {
      mcpServers: {
        jira: { type: 'http', url: 'https://mcp.atlassian.com/v2/mcp' },
        other: { type: 'sse', url: 'https://example.com/v1/sse' },
        local: { command: 'npx', args: ['server'] },
      },
      ui: { keep: true },
    };
    const configFile = configFileWith(config);
    // A past mtime, so even a same-bytes rewrite in the same tick is caught.
    fs.utimesSync(configFile, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
    const before = fs.readFileSync(configFile, 'utf8');
    const mtime = fs.statSync(configFile).mtimeMs;

    expect(migrateAtlassianMcpV2({ configFile })).toEqual({ outcome: 'up-to-date', servers: [], skipped: [] });
    expect(fs.readFileSync(configFile, 'utf8')).toBe(before);
    expect(fs.statSync(configFile).mtimeMs).toBe(mtime);
  });

  it("matches the endpoint only: a v1 address inside another server's query is not touched", () => {
    const proxy = { type: 'sse', url: 'https://proxy.example.com/events?upstream=https://mcp.atlassian.com/v1/sse' };
    const configFile = configFileWith({ mcpServers: { proxy } });

    expect(migrateAtlassianMcpV2({ configFile })).toEqual({ outcome: 'up-to-date', servers: [], skipped: [] });
    expect(read(configFile).mcpServers.proxy).toEqual(proxy);
  });

  it('rewrites an Atlassian v1 endpoint but leaves its query as it is', () => {
    const configFile = configFileWith({
      mcpServers: {
        jira: { type: 'http', url: 'https://mcp.atlassian.com/v1/mcp?next=https://mcp.atlassian.com/v1/sse' },
      },
    });

    expect(migrateAtlassianMcpV2({ configFile }).outcome).toBe('migrated');
    expect(read(configFile).mcpServers.jira.url).toBe(
      'https://mcp.atlassian.com/v2/mcp?next=https://mcp.atlassian.com/v1/sse',
    );
  });

  it('moves a literal v1 endpoint whose query holds a ${VAR}: the variable cannot change the endpoint', () => {
    const configFile = configFileWith({
      mcpServers: { jira: { type: 'sse', url: 'https://mcp.atlassian.com/v1/sse?tools=${ATLASSIAN_TOOLS}' } },
    });

    expect(migrateAtlassianMcpV2({ configFile, env: {} })).toEqual({
      outcome: 'migrated',
      servers: ['jira'],
      skipped: [],
    });
    expect(read(configFile).mcpServers.jira).toEqual({
      type: 'http',
      url: 'https://mcp.atlassian.com/v2/mcp?tools=${ATLASSIAN_TOOLS}',
    });
  });

  it('does not report an env-backed server that only mentions a v1 address inside its query', () => {
    const entry = { type: 'sse', url: '${PROXY_URL}?upstream=https://mcp.atlassian.com/v1/sse' };
    const configFile = configFileWith({ mcpServers: { proxy: entry } });

    expect(migrateAtlassianMcpV2({ configFile, env: { PROXY_URL: 'https://proxy.example.com/sse' } })).toEqual({
      outcome: 'up-to-date',
      servers: [],
      skipped: [],
    });
    expect(read(configFile).mcpServers.proxy).toEqual(entry);
  });

  it('leaves an sse entry whose ${VAR:-…} default is a v1 address even when VAR is unset, and reports it', () => {
    // Moving it would persist `http` for a URL a later boot may point at an SSE server.
    const entry = { type: 'sse', url: '${MCP_URL:-https://mcp.atlassian.com/v1/sse}' };
    const configFile = configFileWith({ mcpServers: { jira: entry } });

    expect(migrateAtlassianMcpV2({ configFile, env: {} })).toEqual({
      outcome: 'up-to-date',
      servers: [],
      skipped: ['jira'],
    });
    expect(read(configFile).mcpServers.jira).toEqual(entry);
  });

  it('reports an http entry whose ${VAR} resolves to a v1 address today', () => {
    const entry = { type: 'http', url: '${ATLASSIAN_MCP_URL}' };
    const configFile = configFileWith({ mcpServers: { jira: entry } });

    expect(
      migrateAtlassianMcpV2({ configFile, env: { ATLASSIAN_MCP_URL: 'https://mcp.atlassian.com/v1/mcp' } }),
    ).toEqual({ outcome: 'up-to-date', servers: [], skipped: ['jira'] });
    expect(read(configFile).mcpServers.jira).toEqual(entry);
  });

  it('leaves that sse entry when VAR is set (it may name another SSE server) and reports it', () => {
    const entry = { type: 'sse', url: '${MCP_URL:-https://mcp.atlassian.com/v1/sse}' };
    const configFile = configFileWith({ mcpServers: { jira: entry } });

    expect(migrateAtlassianMcpV2({ configFile, env: { MCP_URL: 'https://sse.example.com/sse' } })).toEqual({
      outcome: 'up-to-date',
      servers: [],
      skipped: ['jira'],
    });
    expect(read(configFile).mcpServers.jira).toEqual(entry);
  });

  it('writes through a symlinked config.json and keeps the link', () => {
    const real = configFileWith({ mcpServers: { jira: { type: 'sse', url: 'https://mcp.atlassian.com/v1/sse' } } });
    const link = path.join(path.dirname(real), 'linked-config.json');
    fs.symlinkSync(real, link);

    expect(migrateAtlassianMcpV2({ configFile: link, env: {} }).outcome).toBe('migrated');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(read(real).mcpServers.jira).toEqual({ type: 'http', url: ATLASSIAN_MCP_V2_URL });
  });

  it('writes nothing when another writer changed config.json after it was read', () => {
    const configFile = configFileWith({
      mcpServers: { jira: { type: 'sse', url: 'https://mcp.atlassian.com/v1/sse' } },
    });
    const otherWriter = `${JSON.stringify({ mcpServers: {}, ui: { edited: true } }, null, 2)}\n`;
    const realRead = fs.readFileSync;
    const target = fs.realpathSync(configFile);
    let reads = 0;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
      const bytes = (realRead as (f: fs.PathOrFileDescriptor, o?: unknown) => string | Buffer)(file, options);
      if (file === target && ++reads === 1) fs.writeFileSync(target, otherWriter, 'utf8');
      return bytes;
    }) as typeof fs.readFileSync);

    expect(migrateAtlassianMcpV2({ configFile })).toEqual({ outcome: 'contended', servers: [], skipped: [] });
    vi.restoreAllMocks();
    expect(fs.readFileSync(configFile, 'utf8')).toBe(otherWriter);
  });

  it('reports invalid JSON without quoting the file (it holds credentials)', () => {
    const configFile = configFileWith(undefined);
    fs.writeFileSync(configFile, '{"mcpServers": {"jira": {"headers": {"Authorization": Basic SECRETVALUE}}}}', 'utf8');

    expect(() => migrateAtlassianMcpV2({ configFile })).toThrow(/not valid JSON/);
    try {
      migrateAtlassianMcpV2({ configFile });
    } catch (error) {
      expect((error as Error).message).not.toContain('SECRETVALUE');
      expect((error as Error).message).not.toContain('Basic');
    }
  });

  it('is idempotent: a second boot finds nothing to change', () => {
    const configFile = configFileWith({
      mcpServers: { jira: { type: 'sse', url: 'https://mcp.atlassian.com/v1/sse' } },
    });

    expect(migrateAtlassianMcpV2({ configFile }).outcome).toBe('migrated');
    expect(migrateAtlassianMcpV2({ configFile })).toEqual({ outcome: 'up-to-date', servers: [], skipped: [] });
  });

  it('keeps every other key and its order', () => {
    const configFile = configFileWith({
      first: 1,
      mcpServers: { jira: { type: 'sse', url: 'https://mcp.atlassian.com/v1/sse' } },
      last: { nested: ['a'] },
    });

    migrateAtlassianMcpV2({ configFile });
    const after = read(configFile);
    expect(Object.keys(after)).toEqual(['first', 'mcpServers', 'last']);
    expect(after.last).toEqual({ nested: ['a'] });
  });

  it('reports no-mcp-servers for a missing file or a config without mcpServers', () => {
    expect(migrateAtlassianMcpV2({ configFile: configFileWith(undefined) }).outcome).toBe('no-mcp-servers');
    expect(migrateAtlassianMcpV2({ configFile: configFileWith({ ui: {} }) }).outcome).toBe('no-mcp-servers');
  });

  it('throws on a config.json that is not a JSON object, writing nothing', () => {
    const configFile = configFileWith(undefined);
    fs.writeFileSync(configFile, '[1, 2]', 'utf8');

    expect(() => migrateAtlassianMcpV2({ configFile })).toThrow(/not an object/);
    expect(fs.readFileSync(configFile, 'utf8')).toBe('[1, 2]');
  });
});
