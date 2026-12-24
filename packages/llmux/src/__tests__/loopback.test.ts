import { describe, expect, it } from 'vitest';
import { isLoopbackHost } from '../loopback';

const hostOf = (url: string) => new URL(url).hostname;

describe('isLoopbackHost', () => {
  it.each([
    'http://localhost:3456',
    'http://LOCALHOST:3456',
    'http://localhost.:3456',
    'http://127.0.0.1:3456',
    'http://127.0.0.1.:3456',
    'http://127.5.5.5:3456',
    'http://127.255.255.254:3456',
    'http://127.1:3456',
    'http://2130706433:3456',
    'http://0x7f.0.0.1:3456',
    'http://[::1]:3456',
    'http://[0:0:0:0:0:0:0:1]:3456',
    'http://[::ffff:127.0.0.1]:3456',
    'http://[::ffff:7f05:505]:3456',
  ])('%s is this machine', (url) => {
    expect(isLoopbackHost(hostOf(url))).toBe(true);
  });

  it.each([
    // Names anyone can register or point elsewhere: only the address block is loopback, not the text.
    'http://127.example.com:3456',
    'http://127.0.0.1.example.com:3456',
    'http://localhost.example.com:3456',
    'http://notlocalhost:3456',
    'http://10.0.0.5:3456',
    'http://128.0.0.1:3456',
    'http://0.0.0.0:3456',
    'http://[::]:3456',
    'http://[::2]:3456',
    'http://[::ffff:10.0.0.5]:3456',
    'http://[7f00::1]:3456',
    'http://[fe80::7f00:1]:3456',
  ])('%s is not', (url) => {
    expect(isLoopbackHost(hostOf(url))).toBe(false);
  });
});
