import { generateKeyPairSync } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitHubApiClient } from '../api-client';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const client = () => new GitHubApiClient({ appId: '1', privateKey } as never);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('GitHubApiClient — the App login', () => {
  // GitHub's two limits, on its own clock: `iat` not in the future, `exp` at most 10 minutes ahead.
  it.each([-30, 0, 1, 30])("is within GitHub's limits when the clock here is %i s ahead", (ahead) => {
    const github = 1_800_000_000;
    vi.useFakeTimers({ now: (github + ahead) * 1000 });
    const { iat, exp } = jwt.decode(client().getAppJWT()) as { iat: number; exp: number };
    expect(iat).toBeLessThanOrEqual(github);
    expect(exp).toBeLessThanOrEqual(github + 10 * 60);
    expect(exp).toBeGreaterThan(github);
  });

  it.each([
    ["GitHub's reason", JSON.stringify({ message: 'the reason' }), 'GitHub API error: 401 the reason'],
    ['the status alone when the answer is no JSON', '<html>', 'GitHub API error: 401'],
  ])('a refused token request says %s', async (_name, body, expected) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 401 })),
    );
    await expect(client().getInstallationToken(1)).rejects.toThrow(expected);
  });
});
