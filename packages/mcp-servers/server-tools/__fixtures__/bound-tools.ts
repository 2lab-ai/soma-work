import type { RunChild } from '@soma/process-shared/mcp/run-child.js';
import * as tools from '../server-tools-mcp-server.js';

/**
 * The handlers of one server instance, called without naming it each time. `env` is that instance's settings: it is
 * read on every call, so a test may change it between calls.
 */
export function serverToolsFor(env: Record<string, string | undefined>, run?: RunChild) {
  const ctx = tools.createServerToolsContext(env, run);
  const bind =
    <A extends unknown[], R>(handler: (ctx: tools.ServerToolsContext, ...args: A) => R) =>
    (...args: A) =>
      handler(ctx, ...args);
  return {
    loadConfig: () => tools.loadConfig(ctx),
    resetConfigCache: () => ctx.config.reset(),
    handleList: () => tools.handleList(ctx),
    handleListService: bind(tools.handleListService),
    handleListStack: bind(tools.handleListStack),
    handleLogs: bind(tools.handleLogs),
    handleSshExec: bind(tools.handleSshExec),
    handleLogin: bind(tools.handleLogin),
    handleCfApi: bind(tools.handleCfApi),
    handleGhRead: bind(tools.handleGhRead),
    handleGhPr: bind(tools.handleGhPr),
    handleDbQuery: bind(tools.handleDbQuery),
    handleRedisQuery: bind(tools.handleRedisQuery),
    handleMongoDBQuery: bind(tools.handleMongoDBQuery),
    handleClickHouseQuery: bind(tools.handleClickHouseQuery),
  };
}
