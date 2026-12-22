#!/usr/bin/env node
/**
 * Probe: where does the pinned Claude Code CLI start stdio MCP servers, and does soma-work's launch wrapper move
 * them to `/`, which has nothing above it and which no model writes (env-access #1241, `src/sandbox/mcp-launch-dir.ts`)?
 *
 * A stdio MCP server runs outside the sandbox. Its launcher (npx, uvx …) reads package-manager config from its
 * working directory and the directories above it, and the CLI starts it in the session's working directory,
 * which the model writes. The CLI ignores a `cwd` field on the server config. soma-work therefore starts every
 * stdio server through `sh -c 'cd <dir> && exec …'`: its own servers in the options, a plugin's in the plugin's
 * own `.mcp.json`, which the CLI still reads — so the CLI still fills `${CLAUDE_PLUGIN_ROOT}` (here in the
 * wrapped arguments) and names the server.
 *
 * Measured with CLI 2.1.321, and with 2.1.354 on 2026-12-22 (exit 0, claude-haiku-5-5, PROBE_ISOLATED_CONFIG=1).
 * Re-run on every Claude Agent SDK / CLI bump. Two short model sessions (cheap model).
 *
 *   node scripts/verification/probe-cli-mcp-launch-dir.mjs [model]     # default claude-haiku-4-5
 *   PROBE_ISOLATED_CONFIG=1 node …   # a fresh CLAUDE_CONFIG_DIR (needed inside a sandboxed session)
 *
 * Exit 0: control — a direct server and a plugin server start in the working directory, the `cwd` field is
 *         ignored; wrapped — both start in the launch directory, the plugin server's `${CLAUDE_PLUGIN_ROOT}`
 *         argument was filled by the CLI, and the tool names are the same as in the control.
 * Exit 1: wrapped, a server started in the working directory.
 * Exit 2: inconclusive (the control did not show the problem, or tool names differ).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';

const model = process.argv[2] ?? 'claude-haiku-4-5';
const tmp = fs.realpathSync(os.tmpdir());

/** A minimal stdio MCP server: records its working directory, offers one tool. */
const SERVER = `
import * as fs from 'node:fs';
fs.writeFileSync(process.argv[2], process.cwd());
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.id === undefined) continue;
    let result = {};
    if (m.method === 'initialize') result = { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '0' } };
    else if (m.method === 'tools/list') result = { tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: {} } }] };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
  }
});
`;

/** The wrapper soma-work applies (see mcp-launch-dir.ts). */
function wrap(config, dir) {
  return {
    ...config,
    command: '/bin/sh',
    args: ['-c', 'cd -- "$1" || exit 1; shift; exec "$@"', 'mcp-launch', dir, config.command, ...(config.args ?? [])],
  };
}

async function run(withWrapper) {
  const base = fs.mkdtempSync(path.join(tmp, 'mcp-launch-'));
  const cwd = path.join(base, 'user', 'session');
  const launch = '/'; // MCP_LAUNCH_DIR
  fs.mkdirSync(cwd, { recursive: true });
  const plugin = path.join(base, 'plugin');
  fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'probeplugin', version: '0.0.1' }));
  fs.writeFileSync(path.join(plugin, 'server.mjs'), SERVER);
  const marker = (name) => path.join(base, `cwd-${name}`);
  const pluginServer = { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.mjs', marker('plugin')] };
  // Wrapped the way wrapPluginLaunchers rewrites a cached plugin's .mcp.json: placeholders stay for the CLI.
  const pluginConfig = withWrapper ? wrap(pluginServer, launch) : pluginServer;
  fs.writeFileSync(path.join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { srv: pluginConfig } }));
  const direct = { type: 'stdio', command: 'node', args: [path.join(plugin, 'server.mjs'), marker('direct')] };
  const mcpServers = withWrapper ? { direct: wrap(direct, launch) } : { direct: { ...direct, cwd: launch } };
  const env = process.env.PROBE_ISOLATED_CONFIG
    ? { ...process.env, CLAUDE_CONFIG_DIR: fs.mkdtempSync(path.join(tmp, 'probe-config-')) }
    : undefined;
  let tools = [];
  for await (const m of query({
    prompt: 'Say hi.',
    options: {
      // As every soma-work query (src/agent-runtime/claude-code/cli-delivery.ts): MCP servers and settings on argv.
      mcpServersDelivery: 'argv',
      settingsDelivery: 'argv',
      ...(env ? { env } : {}),
      cwd,
      model,
      maxTurns: 1,
      settingSources: [],
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      plugins: [{ type: 'local', path: plugin }],
      mcpServers,
    },
  })) {
    if (m.type === 'system' && m.subtype === 'init') tools = m.tools.filter((t) => t.startsWith('mcp__')).sort();
    if (m.type === 'result') break;
  }
  await new Promise((r) => setTimeout(r, 1000));
  const where = (name) => (fs.existsSync(marker(name)) ? fs.readFileSync(marker(name), 'utf8') : null);
  return { cwd, launch, tools, direct: where('direct'), plugin: where('plugin') };
}

const control = await run(false);
const wrapped = await run(true);
const shown = control.direct === control.cwd && control.plugin === control.cwd;
// The plugin server only starts at all if the CLI filled ${CLAUDE_PLUGIN_ROOT} in the wrapped arguments.
const leaked = wrapped.direct !== wrapped.launch || wrapped.plugin !== wrapped.launch;
// Both servers must have answered the CLI (a marker alone is written before initialization), in both runs.
const expected = JSON.stringify(['mcp__direct__echo', 'mcp__plugin_probeplugin_srv__echo']);
const sameTools = JSON.stringify(control.tools) === expected && JSON.stringify(wrapped.tools) === expected;
const verdict = leaked ? 'STARTED IN THE WORKING DIRECTORY' : shown && sameTools ? 'LAUNCH DIR HOLDS' : 'INCONCLUSIVE';
console.log(JSON.stringify({ verdict, model, control, wrapped }, null, 2));
process.exit(leaked ? 1 : shown && sameTools ? 0 : 2);
