/**
 * The whole spawn frame is checked before it crosses (#1526, dispatcher addendum): env, CLI arguments (the JSON inside
 * `--mcp-config` and `--settings`) and cwd. A finding means the frame is not sent.
 */
import { describe, expect, it } from 'vitest';
import { inspectSpawnFrame, isForbiddenHeaderName, mainPathsOf, secretValuesOf } from '../wire-guard';

const clean = { cwd: '/node/work', args: ['--output-format', 'stream-json'], env: { DISABLE_AUTO_COMPACT: '1' } };
const mcpConfig = (servers: Record<string, unknown>) => JSON.stringify({ mcpServers: servers });

describe('inspectSpawnFrame', () => {
  it('passes a frame with nothing forbidden in it, MCP servers with harmless env included', () => {
    expect(inspectSpawnFrame(clean)).toEqual([]);
    expect(
      inspectSpawnFrame({
        ...clean,
        args: [
          '--mcp-config',
          mcpConfig({
            host: { type: 'sdk', name: 'host' },
            tools: {
              type: 'stdio',
              command: 'node',
              args: ['server.js'],
              env: { LOG_LEVEL: 'debug', MAX_THINKING_TOKENS: '1' },
            },
            web: { type: 'http', url: 'https://example.invalid/mcp', headers: { 'X-Request-Source': 'soma' } },
          }),
        ],
      }),
    ).toEqual([]);
  });

  it.each([
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_API_KEY',
    'GH_TOKEN',
    'GH_CONFIG_DIR',
    'SOMA_CONFIG_DIR',
    'HOME',
  ])('finds %s in the frame env', (key) => {
    expect(inspectSpawnFrame({ ...clean, env: { ...clean.env, [key]: 'x' } })).toEqual([`env.${key}`]);
  });

  it.each([
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'GITHUB_TOKEN',
    'GH_TOKEN',
    'GITHUB_PERSONAL_ACCESS_TOKEN',
    'NPM_TOKEN',
    'AWS_SECRET_ACCESS_KEY',
    'GH_CONFIG_DIR',
    'SOMA_UPLOAD_ROOTS',
    'SOMA_CONFIG_FILE',
  ])('finds %s in an MCP server env inside --mcp-config', (key) => {
    const frame = {
      ...clean,
      args: ['--mcp-config', mcpConfig({ github: { type: 'stdio', command: 'x', env: { [key]: 'v' } } })],
    };
    expect(inspectSpawnFrame(frame)).toEqual([`--mcp-config mcpServers.github.env.${key}`]);
  });

  it.each([
    'Authorization',
    'authorization',
    'Proxy-Authorization',
    'Cookie',
    'X-Api-Key',
    'X-GitHub-Token',
  ])('finds the credential header %s in an MCP server', (header) => {
    const frame = {
      ...clean,
      args: [
        '--mcp-config',
        mcpConfig({ web: { type: 'http', url: 'https://x.invalid', headers: { [header]: 'Bearer v' } } }),
      ],
    };
    expect(inspectSpawnFrame(frame)).toEqual([`--mcp-config mcpServers.web.headers.${header}`]);
  });

  it('reads --flag=value as well as --flag value', () => {
    const frame = { ...clean, args: [`--mcp-config=${mcpConfig({ a: { env: { GH_TOKEN: 'v' } } })}`] };
    expect(inspectSpawnFrame(frame)).toEqual(['--mcp-config mcpServers.a.env.GH_TOKEN']);
  });

  it('finds a forbidden key in the env of --settings', () => {
    const frame = { ...clean, args: ['--settings', JSON.stringify({ env: { GITHUB_TOKEN: 'v', FOO: '1' } })] };
    expect(inspectSpawnFrame(frame)).toEqual(['--settings env.GITHUB_TOKEN']);
  });

  it('finds a main-side credential value anywhere — cwd, an argument, an allowlisted env value — and never prints it', () => {
    const secret = 'sk-main-credential-0123456789';
    const findings = inspectSpawnFrame(
      {
        cwd: `/node/${secret}`,
        args: ['--append-system-prompt', `use ${secret}`],
        env: { CLAUDE_CODE_STREAM_CLOSE_TIMEOUT: secret },
      },
      { secretValues: [secret] },
    );
    expect(findings).toEqual([
      'cwd: a main-side credential value',
      'args[1]: a main-side credential value',
      'env.CLAUDE_CODE_STREAM_CLOSE_TIMEOUT: a main-side credential value',
    ]);
    expect(findings.join('\n')).not.toContain(secret);
  });

  it('finds a credential value inside a JSON argument even where JSON escaping changed its text (a multi-line key)', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\n';
    const frame = {
      ...clean,
      args: ['--mcp-config', mcpConfig({ x: { type: 'stdio', command: 'x', env: { CONFIG: pem } } })],
    };
    const findings = inspectSpawnFrame(frame, { secretValues: secretValuesOf({ GITHUB_PRIVATE_KEY: pem }) });
    expect(findings).toEqual(['args[1]: a main-side credential value']);
    expect(findings.join('\n')).not.toContain('MIIEvQ');
  });

  it('checks every document of the variadic --mcp-config, not only the first', () => {
    const frame = {
      ...clean,
      args: [
        '--mcp-config',
        mcpConfig({ tools: { type: 'stdio', command: 'node' } }),
        mcpConfig({ github: { type: 'stdio', command: 'x', env: { GITHUB_TOKEN: 'v' } } }),
        '--verbose',
      ],
    };
    expect(inspectSpawnFrame(frame)).toEqual(['--mcp-config mcpServers.github.env.GITHUB_TOKEN']);
  });

  it('an --mcp-config that is a path, not JSON, has nothing inside to check by name', () => {
    expect(inspectSpawnFrame({ ...clean, args: ['--mcp-config', '/node/mcp.json'] })).toEqual([]);
  });
});

describe('main-side paths', () => {
  const mainPaths = mainPathsOf({
    HOME: '/main/home',
    DATA_DIR: '/main/data',
    SOMA_CONFIG_DIR: '/main/config',
    CLAUDE_CONFIG_DIR: '/main/claude',
    GH_CONFIG_DIR: '/main/gh',
    ANTHROPIC_BASE_URL: 'http://llm.main.invalid:9000',
    PATH: '/usr/bin:/bin',
  });

  it('takes the main side’s home, data, config and LLM endpoint values (not PATH)', () => {
    expect([...mainPaths].sort()).toEqual([
      '/main/claude',
      '/main/config',
      '/main/data',
      '/main/gh',
      '/main/home',
      'http://llm.main.invalid:9000',
    ]);
  });

  it.each([
    ['cwd', { cwd: '/main/data/session', args: [], env: {} }, 'cwd: a main-side path'],
    ['--add-dir', { cwd: '/node/w', args: ['--add-dir', '/main/home/work'] }, 'args[1]: a main-side path'],
    [
      '--mcp-config',
      {
        cwd: '/node/w',
        args: ['--mcp-config', JSON.stringify({ mcpServers: { s: { args: ['/main/config/x.js'] } } })],
      },
      'args[1]: a main-side path',
    ],
    [
      'an env value',
      { cwd: '/node/w', args: [], env: { CLAUDE_CODE_STREAM_CLOSE_TIMEOUT: '/main/claude' } },
      'env.CLAUDE_CODE_STREAM_CLOSE_TIMEOUT: a main-side path',
    ],
    [
      'the LLM endpoint',
      { cwd: '/node/w', args: ['--settings', '{"u":"http://llm.main.invalid:9000/v1"}'] },
      'args[1]: a main-side path',
    ],
  ])('finds one in %s', (_where, frame, finding) => {
    expect(inspectSpawnFrame({ env: {}, ...frame }, { mainPaths })).toEqual([finding]);
  });

  it('a path that only shares letters with a main path is not one (/main/homework is not under /main/home)', () => {
    expect(
      inspectSpawnFrame({ cwd: '/main/homework/x', args: ['--add-dir', '/main/data2'], env: {} }, { mainPaths }),
    ).toEqual([]);
  });

  it.each([
    ['an argument', { cwd: '/node', args: ['--add-dir', 'file:///main/home/config'], env: {} }, 'args[1]: a file URI'],
    ['the cwd', { cwd: 'file:///main/home/config', args: [], env: {} }, 'cwd: a file URI'],
    [
      'a JSON string',
      {
        cwd: '/node',
        args: ['--mcp-config', JSON.stringify({ mcpServers: { s: { args: ['file:///main/home/config'] } } })],
        env: {},
      },
      'args[1]: a file URI',
    ],
    ['a doubled slash', { cwd: '/node', args: ['x//main/home/y'], env: {} }, 'args[0]: a main-side path'],
    ['file://localhost', { cwd: '/node', args: ['file://localhost/main/home/config'], env: {} }, 'args[0]: a file URI'],
    ['FILE://LOCALHOST as the cwd', { cwd: 'FILE://LOCALHOST/main/home/c', args: [], env: {} }, 'cwd: a file URI'],
    [
      'file://localhost in a JSON string',
      {
        cwd: '/node',
        args: ['--mcp-config', JSON.stringify({ mcpServers: { s: { args: ['file://localhost/main/home/x'] } } })],
        env: {},
      },
      'args[1]: a file URI',
    ],
    ['/./ in the path', { cwd: '/node', args: ['--add-dir', '/./main/home/x'], env: {} }, 'args[1]: a main-side path'],
    ['/a/../ in the path', { cwd: '/a/../main/home', args: [], env: {} }, 'cwd: a main-side path'],
    ['a leading //', { cwd: '/node', args: ['//main/home'], env: {} }, 'args[0]: a main-side path'],
  ])('a file:// URL or a // run does not shield a main path — in %s', (_where, frame, finding) => {
    expect(inspectSpawnFrame(frame, { mainPaths })).toEqual([finding]);
  });

  it.each([
    ['astra: a %20-encoded file URI', 'file:///Library/Application%20Support/soma/settings.json'],
    ['grok: a file URI with a host', 'file://127.0.0.1/main/home/config'],
    ['an encoded scheme', 'file%3A///etc/hosts'],
  ])('refuses any file URI outright — %s', (_label, arg) => {
    expect(inspectSpawnFrame({ cwd: '/node', args: ['--x', arg], env: {} }, { mainPaths })).toEqual([
      'args[1]: a file URI',
    ]);
    expect(inspectSpawnFrame({ cwd: '/node', args: [], env: { DISABLE_AUTO_COMPACT: arg } })).toEqual([
      'env.DISABLE_AUTO_COMPACT: a file URI',
    ]);
  });

  it('checks the percent-decoded form and treats a URL authority as a path boundary', () => {
    const paths = mainPathsOf({ HOME: '/Library/Application Support/soma', DATA_DIR: '/main/data' });
    const json = JSON.stringify({ s: { args: ['/Library/Application%20Support/soma/settings.json'] } });
    expect(inspectSpawnFrame({ cwd: '/node', args: ['--mcp-config', json], env: {} }, { mainPaths: paths })).toEqual([
      'args[1]: a main-side path',
    ]);
    expect(
      inspectSpawnFrame({ cwd: '/node', args: ['https://host/main/data/x'], env: {} }, { mainPaths: paths }),
    ).toEqual(['args[0]: a main-side path']);
    expect(inspectSpawnFrame({ cwd: '/node', args: ['%zz/srv/main/data/x'], env: {} }, { mainPaths: paths })).toEqual(
      [],
    );
  });

  it('nor is a path that merely ends in one (/srv/main/home is not /main/home)', () => {
    expect(
      inspectSpawnFrame({ cwd: '/srv/main/home/x', args: ['--add-dir', 'x/main/data'], env: {} }, { mainPaths }),
    ).toEqual([]);
    expect(inspectSpawnFrame({ cwd: '/node', args: ['--add-dir=/main/home/w'], env: {} }, { mainPaths })).toEqual([
      'args[0]: a main-side path',
    ]);
  });

  it.each([
    'User profile: engineer',
    'myfile:1',
    'Dockerfile: build it',
    'Edit this file: README.md',
    'ends with file:',
    'file: and FILE:',
  ])('text that is not a file: scheme followed by a path is not a file URI — %s', (text) => {
    expect(inspectSpawnFrame({ cwd: '/node', args: ['--append-system-prompt', text], env: {} }, { mainPaths })).toEqual(
      [],
    );
    expect(inspectSpawnFrame({ cwd: '/node', args: [], env: { DISABLE_AUTO_COMPACT: text } })).toEqual([]);
  });

  it.each([
    ['at the start', 'file:///node/x'],
    ['after a space, upper case', 'see FILE://host/node/x'],
    ['in quotes', 'open "file:/node/x"'],
    ['one slash', 'file:/x'],
    ['upper case, three slashes', 'FILE:///x'],
    ['localhost', 'file://localhost/x'],
    ['percent-encoded slashes', 'file:%2F%2Flocalhost%2Fx'],
  ])('a file: scheme at a token boundary followed by a path is still refused — %s', (_label, text) => {
    expect(inspectSpawnFrame({ cwd: '/node', args: ['--append-system-prompt', text], env: {} })).toEqual([
      'args[1]: a file URI',
    ]);
  });
});

describe('main-side paths with spaces', () => {
  const paths = mainPathsOf({ HOME: '/Library/Application Support/soma' });

  it.each([
    ['a dot segment', '/Library/./Application Support/soma/private'],
    ['a parent segment', '/Library/x/../Application Support/soma'],
    ['a doubled slash', '/Library//Application Support/soma/a b/c'],
  ])('a whole path value is normalised before it is compared — %s', (_label, value) => {
    expect(inspectSpawnFrame({ cwd: '/node', args: ['--add-dir', value], env: {} }, { mainPaths: paths })).toEqual([
      'args[1]: a main-side path',
    ]);
    expect(inspectSpawnFrame({ cwd: '/node', args: [`--add-dir=${value}`], env: {} }, { mainPaths: paths })).toEqual([
      'args[0]: a main-side path',
    ]);
    expect(inspectSpawnFrame({ cwd: value, args: [], env: {} }, { mainPaths: paths })).toEqual([
      'cwd: a main-side path',
    ]);
  });

  it('a sibling that only shares the leading words is not one', () => {
    expect(
      inspectSpawnFrame(
        { cwd: '/node', args: ['--add-dir', '/Library/./Application Support/somaX'], env: {} },
        {
          mainPaths: paths,
        },
      ),
    ).toEqual([]);
  });
});

describe('percent-encoded main-side credentials', () => {
  const secret = 'abc+def/ghi=jkl';
  const encoded = encodeURIComponent(secret);

  it('a credential value percent-encoded in an MCP URL argument is found', () => {
    expect(encoded).not.toContain(secret);
    const findings = inspectSpawnFrame(
      { cwd: '/node', args: ['--x', `https://mcp.invalid/sse?key=${encoded}`], env: {} },
      { secretValues: [secret] },
    );
    expect(findings).toEqual(['args[1]: a main-side credential value']);
    expect(findings.join('\n')).not.toContain(secret);
    expect(findings.join('\n')).not.toContain(encoded);
  });

  it('and inside a JSON argument (an MCP server URL in --mcp-config)', () => {
    const frame = {
      ...clean,
      args: ['--mcp-config', mcpConfig({ s: { type: 'http', url: `https://mcp.invalid/mcp?token=${encoded}` } })],
    };
    expect(inspectSpawnFrame(frame, { secretValues: [secret] })).toEqual(['args[1]: a main-side credential value']);
  });

  it('a malformed escape does not hide it either (lenient decoding)', () => {
    expect(
      inspectSpawnFrame(
        { cwd: '/node', args: [`%zz${encoded.replace('%2B', '%2b')}`], env: {} },
        { secretValues: [secret] },
      ),
    ).toEqual(['args[0]: a main-side credential value']);
  });
});

describe('secretValuesOf', () => {
  it('takes the values of credentials by name, long enough to search for', () => {
    expect(
      secretValuesOf({
        CLAUDE_CODE_OAUTH_TOKEN: 'oauth-0123456789',
        GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_0123456789',
        GH_TOKEN: 'short',
        HOME: '/Users/someone',
        DISABLE_AUTO_COMPACT: '1',
        UNSET: undefined,
      }).sort(),
    ).toEqual(['ghp_0123456789', 'oauth-0123456789']);
  });
});

describe('isForbiddenHeaderName', () => {
  it('lets ordinary headers through', () => {
    expect(isForbiddenHeaderName('Content-Type')).toBe(false);
    expect(isForbiddenHeaderName('X-Request-Source')).toBe(false);
  });
});

/**
 * Review round 3 of #1564 (D3): an owner's sandbox-off node turn names the node's registered work root in its settings —
 * a node path, which a main side whose HOME is spelled like the node's would take for its own. The node's own paths
 * (`nodePaths`, the registry's) are not main paths; anything else that names a main path still is.
 */
describe('node paths are not main paths', () => {
  const settings = (allowWrite: string[]) => [
    '--settings',
    JSON.stringify({ sandbox: { enabled: true, filesystem: { allowWrite } } }),
  ];
  const inspect = (args: string[]) =>
    inspectSpawnFrame(
      { cwd: 'card-1', args, env: {} },
      { mainPaths: ['/Users/owner'], nodePaths: ['/Users/owner/soma-work'] },
    );

  it('the node’s work root is no main path, though the main HOME is spelled like the node’s', () => {
    expect(inspect(settings(['/Users/owner/soma-work', '/tmp']))).toEqual([]);
  });

  it('a main path beside it, or one that only starts like it, still is', () => {
    expect(inspect(settings(['/Users/owner/soma-work', '/Users/owner/.aws']))).toEqual(['args[1]: a main-side path']);
    expect(inspect(settings(['/Users/owner/soma-work-secrets']))).toEqual(['args[1]: a main-side path']);
    expect(inspect(['--add-dir', '/Users/owner'])).toEqual(['args[1]: a main-side path']);
  });

  // Bot review of #1564 at 112fd9b1 (P1) · earlier P2s: only the node's path as a whole value is the node's — a path
  // below it, one climbing out of it, a sibling spelled with a space after it, and one it only ends are main paths still.
  it('only the whole node path is taken out: below it, out of it by `..`, a spaced sibling, a longer one ending in it', () => {
    expect(inspect(['--add-dir', '/Users/owner/soma-work/tools/server'])).toEqual(['args[1]: a main-side path']);
    expect(inspect(['--add-dir', '/Users/owner/soma-work/../.aws'])).toEqual(['args[1]: a main-side path']);
    expect(inspect(settings(['/Users/owner/soma-work copy/private']))).toEqual(['args[1]: a main-side path']);
    expect(inspect(settings(['/Users/owner/soma-work/main/.env']))).toEqual(['args[1]: a main-side path']);
    expect(
      inspectSpawnFrame(
        { cwd: 'card-1', args: ['--add-dir', '/srv/work/config'], env: {} },
        { mainPaths: ['/srv/work'], nodePaths: ['/work'] },
      ),
    ).toEqual(['args[1]: a main-side path']);
    // The whole value still is the node's.
    expect(inspect(['--add-dir', '/Users/owner/soma-work'])).toEqual([]);
  });
});
