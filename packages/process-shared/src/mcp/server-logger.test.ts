import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpServerLogger } from './server-logger.js';

/**
 * As a child process a server's stderr went to the CLI, which kept it out of the bot's log. In the bot's process the
 * same lines would land in that log, so: info and debug lines only with DEBUG set, a warning or an error by its
 * message alone (what it carries may quote a call), and by its error's class and code.
 */
describe('McpServerLogger', () => {
  let lines: string[];

  beforeEach(() => {
    lines = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    delete process.env.DEBUG;
  });

  afterEach(() => {
    delete process.env.DEBUG;
    vi.restoreAllMocks();
  });

  it('is quiet about ordinary work', () => {
    const logger = new McpServerLogger('Probe');
    logger.debug('a call', { path: '/tmp/U1/x' });
    logger.info('uploaded', { path: '/tmp/U1/x' });
    expect(lines).toEqual([]);
  });

  it('says a warning and an error without what they carry', () => {
    const logger = new McpServerLogger('Probe');
    logger.warn('could not do it', { query: 'SELECT secret' });
    logger.error('Tool x failed', Object.assign(new TypeError('SELECT secret'), { code: 'EFAIL', stderr: 'secret' }));
    const out = lines.join('');
    expect(out).toContain('[WARN] [Probe] could not do it');
    expect(out).toContain('[ERROR] [Probe] Tool x failed (TypeError EFAIL)');
    expect(out).not.toContain('secret');
  });

  it('notes a failed tool call as a warning, without its words', () => {
    new McpServerLogger('Probe').failure('db_query', new Error('Unknown server: secret'));
    expect(lines.join('')).toContain('[WARN] [Probe] Tool db_query failed (Error)');
    expect(lines.join('')).not.toContain('secret');
  });

  it('says everything when the operator turned DEBUG on', () => {
    process.env.DEBUG = '1';
    const logger = new McpServerLogger('Probe');
    logger.info('uploaded', { name: 'report' });
    logger.error('Tool x failed', new Error('why it failed'));
    expect(lines.join('')).toContain('report');
    expect(lines.join('')).toContain('why it failed');
  });
});
