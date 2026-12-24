/**
 * A query's answer is cut while it arrives: server-tools runs in the bot, so a whole table read into memory first would
 * take every session down with it. Real clients against small servers of ours, through an `ssh` that only forwards.
 */
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { endServerChildren } from '@soma/process-shared/mcp/server-children.js';
import mysql from 'mysql2';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectInProcess } from '../__fixtures__/in-process-client.js';
import { ServerToolsMcpServer } from './server-tools-mcp-server.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'server-tools-limits-'));
const ENV = {
  SOMA_CONFIG_FILE: path.join(ROOT, 'config.json'),
};

/** Told each time a tunnel is asked to end. */
const tunnelKilled = vi.hoisted(() => vi.fn());
/** An `ssh -L` of this process: it forwards at once, whatever the load of the machine, and ends when it is killed. */
vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const forward = (args: string[]) => {
    const [local, host, port] = args[args.indexOf('-L') + 1].split(':');
    const sockets = new Set<net.Socket>();
    const listener = net.createServer((from) => {
      const to = net.connect(Number(port), host);
      for (const socket of [from, to]) sockets.add(socket.on('error', () => {}));
      from.pipe(to);
      to.pipe(from);
    });
    listener.listen(Number(local), '127.0.0.1');
    const pipes = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
    const child = new EventEmitter();
    let ended = false;
    const kill = () => {
      tunnelKilled();
      if (ended) return false;
      ended = true;
      listener.close();
      for (const socket of sockets) socket.destroy();
      setImmediate(() => child.emit('exit', null, 'SIGTERM'));
      return true;
    };
    return Object.assign(child, pipes, { kill });
  };
  return {
    ...real,
    spawn: (command: string, args: string[]) => (command === 'ssh' ? forward(args) : real.spawn(command, args)),
  };
});

const MB = 1024 * 1024;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Rows and width of the tables the server knows; `events` is the one nobody should read whole. */
const TABLES: Record<string, { rows: number; width: number }> = {
  few: { rows: 3, width: 5 },
  events: { rows: 200_000, width: 100 },
  wide: { rows: 500, width: MB },
};
/** A query on `stuck`, and Redis `GET`, are never answered; told when one came. */
let stuckAsked = () => {};
/** What the last answer had sent before its connection went. */
let rowsSent = 0;
let membersSent = 0;
const MEMBERS = 400;

const servers: Array<{ close(): unknown }> = [];

async function mysqlServer(): Promise<number> {
  const server = (mysql as any).createServer();
  server.on('connection', (conn: any) => {
    conn.on('error', () => {});
    conn.serverHandshake({
      protocolVersion: 10,
      serverVersion: '8.0.0',
      connectionId: 1,
      statusFlags: 2,
      characterSet: 33,
      capabilityFlags: 0xffffff,
      authCallback: (_params: unknown, done: (err: null, result: null) => void) => done(null, null),
    });
    conn.on('query', async (sql: string) => {
      rowsSent = 0;
      const table = sql.split(' ').pop() as string;
      if (table === 'stuck') return stuckAsked();
      const { rows, width } = TABLES[table];
      const names = { catalog: 'def', schema: '', table: '', orgTable: '', name: 'v', orgName: '' };
      conn.writeColumns([{ ...names, characterSet: 33, columnLength: 255, columnType: 253, flags: 0, decimals: 0 }]);
      const value = 'x'.repeat(width);
      while (rowsSent < rows && !conn.stream.destroyed) {
        conn.writeTextRow([value]);
        rowsSent += 1;
        if (rowsSent % 50 === 0 || width === MB) await pause(conn.stream.writableLength > MB ? 5 : 0);
      }
      if (!conn.stream.destroyed) conn.writeEof();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server._server.address().port;
}

/** Answers `INFO` with nothing, a list with two values, a set with one large value after another, the rest with OK. */
async function redisServer(): Promise<number> {
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.on('data', async (data) => {
      for (const [, word] of data.toString().matchAll(/\*\d+\r\n\$\d+\r\n(\w+)\r\n/g)) {
        const command = word.toUpperCase();
        if (command === 'GET') stuckAsked();
        else if (command === 'INFO') socket.write('$0\r\n\r\n');
        else if (command === 'LRANGE') socket.write('*2\r\n$1\r\na\r\n$1\r\nb\r\n');
        else if (command === 'SMEMBERS') {
          membersSent = 0;
          socket.write(`*${MEMBERS}\r\n`);
          while (membersSent < MEMBERS && !socket.destroyed) {
            if (!socket.write(`$${MB}\r\n${'x'.repeat(MB)}\r\n`)) await pause(2);
            membersSent += 1;
          }
        } else socket.write('+OK\r\n');
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as net.AddressInfo).port;
}

let call: (name: string, args: Record<string, unknown>) => Promise<{ isError?: boolean; text: string }>;

beforeAll(async () => {
  const account = { host: '127.0.0.1', user: 'u', password: '' };
  fs.writeFileSync(
    ENV.SOMA_CONFIG_FILE,
    JSON.stringify({
      'server-tools': {
        dev: {
          ssh: { host: 'dev.example.test' },
          databases: {
            app: { type: 'mysql', port: await mysqlServer(), ...account },
            cache: { type: 'redis', port: await redisServer(), ...account },
          },
        },
      },
    }),
  );
  const client = await connectInProcess(new ServerToolsMcpServer(ENV));
  call = async (name, args) => {
    const params = { name, arguments: { server: 'dev', ...args } };
    const result = (await client.callTool(params, undefined, { timeout: 60_000 })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    return { isError: result.isError, text: result.content[0].text };
  };
});
afterAll(() => {
  for (const server of servers) server.close();
});

describe('what a query may bring into the bot', () => {
  const query = (sql: string) => call('db_query', { database: 'app', query: sql });

  it('a small answer comes whole', async () => {
    const { text } = await query('SELECT v FROM few');
    expect(JSON.parse(text)).toMatchObject({
      rowCount: 3,
      truncated: false,
      data: { columns: ['v'], rows: [{ v: 'xxxxx' }, { v: 'xxxxx' }, { v: 'xxxxx' }] },
    });
  });

  it('a call that is over leaves no tunnel for the bot to end', async () => {
    tunnelKilled.mockClear();
    await query('SELECT v FROM few');
    await pause(0);
    expect(tunnelKilled).toHaveBeenCalledTimes(1);
    endServerChildren();
    expect(tunnelKilled).toHaveBeenCalledTimes(1);
  });

  it('a table without a LIMIT stops coming after the rows that are shown', async () => {
    const { text, isError } = await query('SELECT v FROM events');
    expect(isError).not.toBe(true);
    expect(JSON.parse(text)).toMatchObject({ rowCount: 1000, truncated: true });
    expect(rowsSent).toBeLessThan(TABLES.events.rows);
  });

  it('few rows of great width stop coming too', async () => {
    const { isError } = await query('SELECT v FROM wide');
    expect(isError).not.toBe(true);
    expect(rowsSent).toBeLessThan(200);
  });

  it('a Redis key too large to show is refused while it arrives, with what to ask instead', async () => {
    const list = await call('redis_query', { database: 'cache', command: 'LRANGE', args: ['k', '0', '1'] });
    expect(JSON.parse(list.text)).toMatchObject({ rowCount: 2, data: ['a', 'b'] });
    const { text, isError } = await call('redis_query', { database: 'cache', command: 'SMEMBERS', args: ['k'] });
    expect(isError).toBe(true);
    expect(text).toMatch(/too large.*SCAN/);
    expect(membersSent).toBeLessThan(MEMBERS);
  });

  it.each([
    ['db_query', { database: 'app', query: 'SELECT v FROM stuck' }],
    ['redis_query', { database: 'cache', command: 'GET', args: ['k'] }],
  ])("%s still running when the bot exits: the bot's own exit hook ends its tunnel, and the call with it", async (tool, args) => {
    const listeners = process.listenerCount('exit');
    const asked = new Promise<void>((resolve) => {
      stuckAsked = resolve;
    });
    const answer = call(tool, args);
    await asked;
    expect(process.listenerCount('exit')).toBe(listeners);
    endServerChildren();
    expect(await answer).toMatchObject({ isError: true, text: expect.stringMatching(/Connection (lost|is closed)/) });
  });
});
