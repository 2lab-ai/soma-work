#!/usr/bin/env node
/**
 * Build the node agent the main host hands out (#1529): `packages/soma-agent` — and `@soma/remote-node`, the process
 * sampler of `@soma/common` (RN-6, #1537), `ws` — as one ES module file, the thing `GET /agent/bundle/<sha256>.mjs`
 * serves and the install script checks.
 *
 *   node scripts/build/agent-bundle.cjs [outfile]      default dist/agent/soma-agent.mjs
 *
 * `npm run build` runs it (`build:agent`), after `tsc`. It bundles from the TypeScript sources (the workspace's own
 * `@soma/remote-node` and `@soma/common/process-sampler`, aliased to their `src/`), so it never ships a stale package
 * build — and of `@soma/common` only that folder (and the `logger.ts` it reads `redactSecrets` from) is reachable. Node 20 is the oldest Node
 * the installer accepts. `ws`'s optional native helpers stay out: it falls back to plain JS without them.
 *
 * An ES module has no `require`, which the bundled CommonJS (`ws`) calls for Node built-ins: the banner gives it one.
 * The banner's first line names the agent's version (`// soma-agent-version: <packages/soma-agent version>`, RN-10a
 * #1675): the main host reads it from the very bytes it serves (`src/remote-node/agent-bundle.ts`) and offers a node
 * whose agent is older an update to it.
 */
'use strict';

const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..', '..');
const outfile = path.resolve(repoRoot, process.argv[2] || 'dist/agent/soma-agent.mjs');
const agentVersion = require(path.join(repoRoot, 'packages', 'soma-agent', 'package.json')).version;
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(String(agentVersion))) {
  console.error(`agent-bundle: packages/soma-agent/package.json has no usable version (${agentVersion})`);
  process.exit(1);
}

let esbuild;
try {
  esbuild = require('esbuild');
} catch {
  console.error('agent-bundle: esbuild is not installed; run npm ci');
  process.exit(1);
}

esbuild
  .build({
    absWorkingDir: repoRoot,
    entryPoints: ['packages/soma-agent/src/cli.ts'],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    alias: {
      '@soma/remote-node': './packages/remote-node/src',
      '@soma/common/process-sampler': './packages/common/src/process-sampler',
    },
    external: ['bufferutil', 'utf-8-validate'],
    banner: {
      js: `// soma-agent-version: ${agentVersion}\nimport { createRequire as __somaAgentCreateRequire } from 'node:module';\nconst require = __somaAgentCreateRequire(import.meta.url);`,
    },
    logLevel: 'warning',
  })
  .then(() => {
    require('node:fs').chmodSync(outfile, 0o755);
  })
  .catch(() => {
    // esbuild already printed what failed.
    process.exit(1);
  });
