/**
 * Boot-time config.json rewrite: an MCP server on one of Atlassian's v1
 * addresses moves to https://mcp.atlassian.com/v2/mcp.
 *
 * User request: "Atlassian 연결이 2027-03-01에 없어지는 옛 주소(/v1/mcp)를 씁니다 …
 * https://mcp.atlassian.com/v2/mcp로 바꿔 다시 연결해 주세요. 이거 확인하고 업데이트해줘".
 * Fixtures are the two shapes found on live hosts on 2026-12-18: an `sse`
 * entry on /v1/sse without auth, and an `http` entry on /v1/mcp with a Basic
 * API-token header.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ATLASSIAN_MCP_V2_URL, migrateAtlassianMcpV2 } from '../migrate-atlassian-mcp-v2';

const roots: string[] = [];
afterEach(() => {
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
  it('moves an sse entry on /v1/sse to http on /v2/mcp', () => {
    const configFile = configFileWith({
      mcpServers: { jira: { type: 'sse', url: 'https://mcp.atlassian.com/v1/sse' } },
    });

    expect(migrateAtlassianMcpV2({ configFile })).toEqual({ outcome: 'migrated', servers: ['jira'] });
    expect(read(configFile).mcpServers.jira).toEqual({ type: 'http', url: ATLASSIAN_MCP_V2_URL });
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

    expect(migrateAtlassianMcpV2({ configFile })).toEqual({ outcome: 'migrated', servers: ['a', 'b', 'c'] });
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

    expect(migrateAtlassianMcpV2({ configFile }).outcome).toBe('migrated');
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
    const before = fs.readFileSync(configFile, 'utf8');
    const mtime = fs.statSync(configFile).mtimeMs;

    expect(migrateAtlassianMcpV2({ configFile })).toEqual({ outcome: 'up-to-date', servers: [] });
    expect(fs.readFileSync(configFile, 'utf8')).toBe(before);
    expect(fs.statSync(configFile).mtimeMs).toBe(mtime);
  });

  it('is idempotent: a second boot finds nothing to change', () => {
    const configFile = configFileWith({
      mcpServers: { jira: { type: 'sse', url: 'https://mcp.atlassian.com/v1/sse' } },
    });

    expect(migrateAtlassianMcpV2({ configFile }).outcome).toBe('migrated');
    expect(migrateAtlassianMcpV2({ configFile })).toEqual({ outcome: 'up-to-date', servers: [] });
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
