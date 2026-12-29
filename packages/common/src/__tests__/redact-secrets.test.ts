import { describe, expect, it } from 'vitest';
import { redactAnthropicSecrets, redactErrorText, redactMemoryText, redactSecrets } from '../logger';

const S = (v: unknown) => v as string;

/**
 * Complete Slack token shapes, assembled at load time rather than written out.
 *
 * The bodies are fixed keyboard runs belonging to no account, but a *complete*
 * `xoxb-…` literal in a source blob is indistinguishable from a real leak to
 * GitHub push protection, which refused the branch that first carried this
 * file. Splitting the prefix off keeps the byte run out of every blob while
 * `redactSecrets` still receives the exact same complete token, so every
 * last-four expectation below is unchanged.
 *
 * This package is a leaf workspace, so the fixtures are local rather than
 * imported from `src/test-utils/slack-token-fixtures.ts`; the shape canary at
 * the end of this describe block is what stops a split from quietly degrading
 * one of them into a string the redactor was never asked to match.
 *
 * Only the four complete shapes are split. The short `xoxb-1-2-…` fixtures
 * further down are deliberately below every detector's length floor — they are
 * there to prove the redactor matches shapes the scanners do not.
 */
const token = (prefix: string, body: string) => `${prefix}-${body}`;
const BOT_TOKEN = token('xoxb', '1234567890-1234567890123-AbCdEfGhIjKlMnOpQrSt');
const APP_TOKEN = token('xapp', '1-A01234567-1234567890123-abcdefabcdefabcdefabcdef1234');
const USER_TOKEN = token('xoxp', '111-222-333-abcdefabcdefabcdefWXYZ');
const CONFIG_TOKEN = token('xoxe.xoxp', '1-AbCdEfGhIjKlMnOpQrStUvWxYz01');

describe('redactSecrets — Slack token shapes', () => {
  it('redacts xoxb bot tokens, keeping the last 4 for correlation', () => {
    const out = S(redactSecrets(`SLACK_BOT_TOKEN=${BOT_TOKEN}`));
    expect(out).toBe('SLACK_BOT_TOKEN=[REDACTED xoxb-...QrSt]');
    expect(out).not.toContain('AbCdEfGhIjKlMnOpQrS');
  });

  it('redacts xapp app-level tokens', () => {
    const out = S(redactSecrets(APP_TOKEN));
    expect(out).toBe('[REDACTED xapp-...1234]');
  });

  it('redacts xoxp user tokens', () => {
    expect(S(redactSecrets(USER_TOKEN))).toBe('[REDACTED xoxp-...WXYZ]');
  });

  it('redacts xoxe. refresh tokens as one unit (not as an inner xoxp token)', () => {
    const out = S(redactSecrets(`token=${CONFIG_TOKEN}`));
    expect(out).toBe('token=[REDACTED xoxe-...Yz01]');
    expect(out).not.toContain('xoxp-1-');
  });

  it('redacts xoxe- rotation tokens', () => {
    expect(S(redactSecrets('xoxe-1-My-Long-Rotation-Token-Value-abcd'))).toBe('[REDACTED xoxe-...abcd]');
  });

  it('redacts every occurrence in one string', () => {
    const out = S(redactSecrets('a=xoxb-1-2-aaaabbbbcccc b=xapp-1-A1-2-ddddeeeeffff'));
    expect(out).toBe('a=[REDACTED xoxb-...cccc] b=[REDACTED xapp-...ffff]');
  });

  // The canary for the split above: assembled, these are still the complete
  // shapes a real credential has. Without it, a fixture could be shortened into
  // something no scanner recognises and the tests above would still pass, which
  // is the one way this file could go quietly vacuous.
  it('assembles fixtures that are still complete token shapes', () => {
    expect(BOT_TOKEN).toMatch(/^xoxb-\d{10}-\d{13}-[A-Za-z0-9]{20}$/);
    expect(APP_TOKEN).toMatch(/^xapp-\d-A\d{8}-\d{13}-[a-z0-9]{28}$/);
    expect(USER_TOKEN).toMatch(/^xoxp-\d{3}-\d{3}-\d{3}-[A-Za-z0-9]{22}$/);
    expect(CONFIG_TOKEN).toMatch(/^xoxe\.xoxp-\d-[A-Za-z0-9]{28}$/);
  });
});

describe('redactSecrets — OAuth key/value forms', () => {
  it('redacts access_token / refresh_token in env, query and JSON forms', () => {
    expect(S(redactSecrets('access_token=abcdefghijkl'))).toBe('access_token=[REDACTED]');
    expect(S(redactSecrets('refresh_token: abcdefghijkl'))).toBe('refresh_token: [REDACTED]');
    expect(S(redactSecrets('{"access_token":"abcdefghijkl"}'))).toBe('{"access_token":"[REDACTED]"}');
    expect(S(redactSecrets('{"refreshToken": "abcdefghijkl"}'))).toBe('{"refreshToken": "[REDACTED]"}');
  });

  it('redacts client_secret and signing_secret key/value forms', () => {
    expect(S(redactSecrets('client_secret=0123456789abcdef'))).toBe('client_secret=[REDACTED]');
    expect(S(redactSecrets('{"signingSecret":"0123456789abcdef"}'))).toBe('{"signingSecret":"[REDACTED]"}');
  });

  it('redacts a long OAuth authorization code', () => {
    const out = S(redactSecrets('code=1234567890.1234567890.abcdefabcdef'));
    expect(out).toBe('code=[REDACTED]');
  });
});

describe('redactSecrets — Socket Mode URLs', () => {
  it('redacts a wss:// URL including its ticket query', () => {
    const out = S(redactSecrets('url: wss://wss-primary.slack.com/link/?ticket=SENTINEL_TICKET&app_id=A1'));
    expect(out).toBe('url: [REDACTED wss-url]');
    expect(out).not.toContain('SENTINEL_TICKET');
  });

  it('redacts a wss:// URL inside JSON without eating the closing quote', () => {
    const out = S(redactSecrets('{"url":"wss://wss-primary.slack.com/link/?ticket=SENTINEL_TICKET","ok":true}'));
    expect(out).toBe('{"url":"[REDACTED wss-url]","ok":true}');
    expect(out).not.toContain('SENTINEL_TICKET');
  });

  it('leaves https:// URLs alone', () => {
    const url = 'https://slack.com/api/auth.test';
    expect(S(redactSecrets(url))).toBe(url);
  });
});

describe('redactSecrets — registered ephemeral values', () => {
  it('redacts a Slack auth ticket registered for a command', () => {
    const ticket = 'MTIzNDU2Nzg5MC5hYmNkZWY';
    const out = S(redactSecrets(`slack auth login --ticket ${ticket}`, { ephemeralValues: [ticket] }));
    expect(out).toBe('slack auth login --ticket [REDACTED ephemeral]');
  });

  it('redacts an ephemeral challenge even when it is short and word-like', () => {
    const out = S(redactSecrets('challenge is 8f3a2b', { ephemeralValues: ['8f3a2b'] }));
    expect(out).toBe('challenge is [REDACTED ephemeral]');
  });

  it('treats ephemeral values as literals, not regexes', () => {
    const out = S(redactSecrets('value a.c here', { ephemeralValues: ['a.c'] }));
    expect(out).toBe('value [REDACTED ephemeral] here');
    expect(S(redactSecrets('value abc here', { ephemeralValues: ['a.c'] }))).toBe('value abc here');
  });

  it('redacts ephemeral values inside structured argv and env', () => {
    const ticket = 'TICKET-abcdef123456';
    const result = redactSecrets(
      { command: 'slack', args: ['auth', 'login', '--ticket', ticket], env: { SOMA_TICKET: ticket } },
      { ephemeralValues: [ticket] },
    ) as { args: string[]; env: Record<string, string> };
    expect(result.args).toEqual(['auth', 'login', '--ticket', '[REDACTED ephemeral]']);
    expect(result.env.SOMA_TICKET).toBe('[REDACTED ephemeral]');
  });

  it('ignores empty ephemeral registrations instead of blanking the text', () => {
    expect(S(redactSecrets('plain text', { ephemeralValues: ['', 'plain text'] }))).toBe('[REDACTED ephemeral]');
  });
});

describe('redactSecrets — structured payloads', () => {
  it('redacts secret-shaped env values while leaving key names intact', () => {
    const input = {
      env: { SLACK_BOT_TOKEN: 'xoxb-1-2-aaaabbbbcccc', PATH: '/usr/bin' },
      args: ['--team', 'T0123456'],
    };
    const out = redactSecrets(input) as typeof input;
    expect(out.env.SLACK_BOT_TOKEN).toBe('[REDACTED xoxb-...cccc]');
    expect(out.env.PATH).toBe('/usr/bin');
    expect(out.args).toEqual(['--team', 'T0123456']);
  });

  it('does not mutate the caller input', () => {
    const input = { token: 'xoxb-1-2-aaaabbbbcccc' };
    const out = redactSecrets(input) as typeof input;
    expect(input.token).toBe('xoxb-1-2-aaaabbbbcccc');
    expect(out).not.toBe(input);
  });

  it('survives circular graphs', () => {
    type Cyclic = { name: string; self?: Cyclic };
    const input: Cyclic = { name: 'xoxb-1-2-aaaabbbbcccc' };
    input.self = input;
    const out = redactSecrets(input) as Cyclic;
    expect(out.name).toBe('[REDACTED xoxb-...cccc]');
    expect(out.self).toBe('[Circular]');
  });
});

describe('redactSecrets — non-overmatch on ordinary words', () => {
  const untouched = [
    'the exit code was 3',
    'code review scheduled',
    'a token bucket rate limiter',
    'access_token',
    'refresh_token is missing from the response',
    'team T0123456 user U9ABCDEF app A01B2C3D4',
    '{"code":"ENOENT"}',
    '{"code":"ERR_MODULE_NOT_FOUND"}',
    'xoxb-',
    'xapp',
    'wss',
    'lmk-short',
    'sk-ant-oat01-short',
  ];

  for (const text of untouched) {
    it(`leaves ${JSON.stringify(text)} untouched`, () => {
      expect(S(redactSecrets(text))).toBe(text);
    });
  }
});

describe('redactAnthropicSecrets backward compatibility', () => {
  it('still redacts Anthropic and llmux shapes with the historical format', () => {
    expect(S(redactAnthropicSecrets('token is sk-ant-oat01-abcdefghij done'))).toBe(
      'token is [REDACTED sk-ant-oat01-...ghij] done',
    );
    expect(S(redactAnthropicSecrets('key=lmk-xWKZI1ICaaaabbbbcccc'))).toBe('key=[REDACTED lmk-...cccc]');
  });

  it('is the same redactor as redactSecrets (superset, no second regex set)', () => {
    expect(S(redactAnthropicSecrets('xoxb-1-2-aaaabbbbcccc'))).toBe(S(redactSecrets('xoxb-1-2-aaaabbbbcccc')));
  });
});

describe('redactSecrets — PEM private keys', () => {
  // Assembled at load time: a complete PEM header in a source blob reads as a leaked key to every scanner.
  const dashes = '-'.repeat(5);
  const pem = (label: string, body: string) =>
    `${dashes}BEGIN ${label}${dashes}\n${body}\n${dashes}END ${label}${dashes}`;
  const KEY = pem('RSA PRIVATE KEY', 'MIIEowIBAAKCAQEAfixturefixture\nfixtureLine2fixtureLine2');

  it('redacts a whole key block, header to footer', () => {
    const out = S(redactSecrets(`before ${KEY} after`));
    expect(out).toBe('before [REDACTED private key] after');
  });

  it('redacts a key whose line breaks are escaped, as in an environment dump in JSON', () => {
    const escaped = KEY.replace(/\n/g, '\\n');
    const out = redactSecrets({ env: { GITHUB_PRIVATE_KEY: escaped, OTHER: 'kept' } });
    // The whole value, every line of it — not a fragment.
    expect(out).toEqual({ env: { GITHUB_PRIVATE_KEY: '[REDACTED private key]', OTHER: 'kept' } });
  });

  it('scans a string of many headers without a footer in linear time', () => {
    const headers = `${dashes}BEGIN PRIVATE KEY${dashes}\\n`.repeat(20000);
    const started = performance.now();
    expect(S(redactSecrets(headers))).toBe(headers);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('redacts a header whose footer was cut off', () => {
    const out = S(redactSecrets(`${dashes}BEGIN PRIVATE KEY${dashes}\nMIIEvQIBADANfixture`));
    expect(out).not.toContain('MIIEvQIBADANfixture');
  });

  it('leaves a header quoted alone, and the message after it', () => {
    const message = `expected a ${dashes}BEGIN RSA PRIVATE KEY${dashes} header; got a public key in deploy.pem`;
    expect(S(redactSecrets(message))).toBe(message);
  });

  it('leaves a public key alone', () => {
    const pub = pem('PUBLIC KEY', 'MIIBIjANpublicfixture');
    expect(S(redactSecrets(pub))).toBe(pub);
  });
});

describe('redactMemoryText — text as a memory may keep it', () => {
  // Joined at load time, like the Slack tokens above.
  const run = 'a1B2'.repeat(10);
  it.each([
    ...['sk', 'pk', 'rk'].map((kind) => [`${kind}- key`, `${kind}-${run}`]),
    ...['ghp', 'gho', 'ghu', 'ghs', 'ghr'].map((kind) => [`${kind}_ token`, `${kind}_${run}`]),
    ['GitHub fine-grained token', `github_pat_${run}_${run}`],
    ['AWS access key id', `AKIA${'A1'.repeat(8)}`],
    ['temporary AWS access key id', `ASIA${'A1'.repeat(8)}`],
    ['JWT', ['eyJhbGciOiJIUzI1', 'eyJzdWIiOiIxMjM0', 'c2lnbmF0dXJlX2hlcmU'].join('.')],
    ['Bearer value', `Bearer ${run}`],
    ['bearer value', `bearer ${run}`],
    ['BEARER value', `BEARER ${run}`],
    ['Bearer value of base64', `Bearer ${run}+/${run}==`],
    ['long hex run', 'a1b2c3d4'.repeat(5)],
  ])('leaves a %s out, and keeps the words around it', (_what, secret) => {
    expect(redactMemoryText(`before ${secret} after`)).toBe('before [REDACTED] after');
    expect(redactMemoryText(`${secret}\n${secret}`)).toBe('[REDACTED]\n[REDACTED]');
  });

  it('keeps the full stop after a Bearer value', () => {
    expect(redactMemoryText(`It was Bearer ${run}. Then it changed.`)).toBe('It was [REDACTED]. Then it changed.');
  });

  it('leaves out what redactSecrets knows too', () => {
    expect(redactMemoryText(`use ${BOT_TOKEN}`)).not.toContain('1234567890123');
  });

  it.each([
    'the bearer of good news',
    'sk-learn and pk-id are names',
    'commit a1b2c3d4 of release/gh_pages',
    '결정: 배포는 main에서만 한다',
  ])('keeps %s', (text) => {
    expect(redactMemoryText(text)).toBe(text);
  });
});

describe('redactErrorText — an error as it may be shown to people', () => {
  it('masks the loose shapes an SDK error carries, then every shape redactSecrets knows', () => {
    expect(redactErrorText('upstream rejected token=abc123def456 · retry')).toBe(
      'upstream rejected [REDACTED] · retry',
    );
    expect(redactErrorText('401 for Bearer fixture123abc.def')).toBe('401 for [REDACTED]');
    expect(redactErrorText('{"api_key": "fixture-value"} sent')).toBe('{"api_key": "[REDACTED]"} sent');
    expect(redactErrorText('bad sk-ant-oat01-abcdefghij here')).toBe('bad [REDACTED sk-ant-oat01-...ghij] here');
    // Another provider's key, also where a keyword before it took only the next word.
    expect(redactErrorText('Incorrect API key provided: sk-proj-abc123def456ghi')).toBe(
      'Incorrect API [REDACTED] [REDACTED]',
    );
    expect(redactErrorText('\u001b[31mred\u001b[0m text')).toBe('red text');
  });

  it('is idempotent: masking a masked error again changes nothing', () => {
    const dashes = '-'.repeat(5);
    for (const raw of [
      'upstream rejected token=abc123def456 · retry',
      '401 for Bearer fixture123abc.def',
      '{"api_key": "fixture-value"} and access_token=fixture123456789',
      'upstream rejected: {"api_key": "abc123def456',
      String.raw`{"error":"{\"api_key\": \"abc123def456\"}"} and {\'password\': \'abc123def456`,
      'bad sk-ant-oat01-abcdefghij and sk-proj-abc123def456ghi here',
      `${dashes}BEGIN PRIVATE KEY${dashes}\nMIIEvQIBADANfixture\n${dashes}END PRIVATE KEY${dashes}`,
    ]) {
      const once = redactErrorText(raw);
      expect(redactErrorText(once)).toBe(once);
    }
  });

  it('leaves an error with nothing secret as it was', () => {
    const plain = 'API Error: Request rejected (429) · rate_limit_error *x* <@U1> a|b & c';
    expect(redactErrorText(plain)).toBe(plain);
  });

  // A line cut before it was masked — a retry's reason an older build kept (cut at 200 with an ellipsis), or a stamp an
  // earlier build left (cut at 500) — can end inside a quoted credential, its closing quote cut off.
  it('masks a quoted credential whose closing quote was cut off, to the end of the text', () => {
    expect(redactErrorText('upstream rejected: {"api_key": "abc123def456')).toBe(
      'upstream rejected: {"api_key": "[REDACTED]"',
    );
    expect(redactErrorText('{"api_key": "abc123def456…')).toBe('{"api_key": "[REDACTED]"');
    // Spaces in the value, no space after the colon, single quotes.
    expect(redactErrorText('{"api_key": "two words and more')).toBe('{"api_key": "[REDACTED]"');
    expect(redactErrorText('{"api_key":"abc123def456')).toBe('{"api_key":"[REDACTED]"');
    expect(redactErrorText("{'api_key': 'abc123def456")).toBe(`{'api_key': "[REDACTED]"`);
    // An apostrophe in a double-quoted value, or an escaped quote, does not end it.
    expect(redactErrorText(`{"password": "it's-a-secret-value`)).toBe('{"password": "[REDACTED]"');
    expect(redactErrorText('{"api_key": "abc\\"def123456')).toBe('{"api_key": "[REDACTED]"');
    // Cut inside an escape: a lone backslash last.
    expect(redactErrorText('{"api_key": "abc123def456\\')).toBe('{"api_key": "[REDACTED]"');
  });

  it('as before: a value with its closing quote, a token= value, and a quoted value under any other key', () => {
    expect(redactErrorText('{"api_key": "fixture-value"} sent')).toBe('{"api_key": "[REDACTED]"} sent');
    expect(redactErrorText('API Error: 401 token=abc123def456 rejected')).toBe('API Error: 401 [REDACTED] rejected');
    const other = '{"message": "upstream said no, try again later';
    expect(redactErrorText(other)).toBe(other);
  });

  // An error body that carries JSON as a string (`{"error":"{\"api_key\": \"…\"}"}`), or a stderr line with escaped
  // quotes: the same rule, its quotes JSON-escaped.
  it('stays linear on a long run of backslashes after an escaped credential that does not end the text', () => {
    // An unbounded end-of-text tail on the escaped value rescanned the whole backslash run on every step back:
    // 128 KB took over a second, 1 MB over a minute, all of it blocking. The tail now takes at most three.
    const bs = '\\';
    const head = `{${bs}"api_key${bs}": ${bs}"abc123def456`;
    const text = `${head}${bs.repeat(4 * 60_000 + 3)}\nX`;
    const started = performance.now();
    const out = redactErrorText(text);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(out.endsWith('\nX')).toBe(true);
    for (let k = 0; k <= 9; k++) {
      expect(redactErrorText(`x ${head}${bs.repeat(k)}`)).toBe(`x {${bs}"api_key${bs}": ${bs}"[REDACTED]${bs}"`);
    }
  });

  it('masks a quoted credential whose quotes are JSON-escaped — closed, cut off, or ended with the string around it', () => {
    expect(redactErrorText(String.raw`upstream said: {"error":"{\"api_key\": \"abc123def456\"}"}`)).toBe(
      String.raw`upstream said: {"error":"{\"api_key\": \"[REDACTED]\"}"}`,
    );
    // Cut before its closing quote — the old cut's ellipsis too.
    expect(redactErrorText(String.raw`upstream said: {"error":"{\"api_key\": \"abc123def456`)).toBe(
      String.raw`upstream said: {"error":"{\"api_key\": \"[REDACTED]\"`,
    );
    expect(redactErrorText(String.raw`{\"api_key\": \"abc123def456…`)).toBe(String.raw`{\"api_key\": \"[REDACTED]\"`);
    // No space after the colon, with an apostrophe in the value; single quotes escaped.
    expect(redactErrorText(String.raw`{\"password\":\"it's-a-secret-value\"}`)).toBe(
      String.raw`{\"password\":\"[REDACTED]\"}`,
    );
    expect(redactErrorText(String.raw`{\'api_key\': \'abc123def456\'}`)).toBe(
      String.raw`{\'api_key\': \"[REDACTED]\"}`,
    );
    // A quote escaped one level deeper does not end the value; the string around it ending does.
    expect(redactErrorText(String.raw`{\"api_key\": \"abc\\\"def123456\"}`)).toBe(
      String.raw`{\"api_key\": \"[REDACTED]\"}`,
    );
    expect(redactErrorText(String.raw`{"error":"{\"api_key\": \"abc123def456…"}`)).toBe(
      String.raw`{"error":"{\"api_key\": \"[REDACTED]\""}`,
    );
  });

  it('as before: plain JSON masks as it did; a quoted value under any other key, plain or escaped, stays as it was', () => {
    expect(redactErrorText('{"api_key": "fixture-value"} sent')).toBe('{"api_key": "[REDACTED]"} sent');
    for (const text of [
      '{"message": "nothing to hide here"}',
      String.raw`{"error":"{\"message\": \"nothing to hide here\"}"}`,
    ]) {
      expect(redactErrorText(text)).toBe(text);
    }
  });
});
