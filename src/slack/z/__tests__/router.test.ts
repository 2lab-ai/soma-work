import { SlashZRespond } from '@soma/slack/z/respond';
import type { CommandRouterPort } from '@soma/slack/z/router';
import { parseTopic, translateToCommand, ZRouter } from '@soma/slack/z/router';
import { describe, expect, it, vi } from 'vitest';
import type { ZInvocation, ZRespond } from '../types';

function makeRespond(overrides: Partial<ZRespond> = {}): ZRespond {
  return {
    source: 'slash',
    send: vi.fn().mockResolvedValue({}),
    replace: vi.fn().mockResolvedValue(undefined),
    dismiss: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as ZRespond;
}

function makeInv(overrides: Partial<ZInvocation> = {}): ZInvocation {
  return {
    source: 'slash',
    remainder: '',
    rawText: '',
    userId: 'U1',
    channelId: 'C1',
    teamId: 'T1',
    respond: makeRespond(),
    ...overrides,
  } as ZInvocation;
}

function makeDeps(legacyOverride: Partial<CommandRouterPort> = {}) {
  const commandRouter: CommandRouterPort = {
    route: vi.fn().mockResolvedValue({ handled: true }),
    ...legacyOverride,
  };
  return { commandRouter };
}

describe('#1584: who said it', () => {
  it('a send nobody signed is a command nobody signed', async () => {
    const { commandRouter } = makeDeps();
    const router = new ZRouter({ commandRouter });
    await router.dispatch(makeInv({ source: 'dm', remainder: 'cron output report C1', unsigned: true }));
    await router.dispatch(makeInv({ source: 'dm', remainder: 'cron output report C1' }));
    const [[nobodys], [signed]] = vi.mocked(commandRouter.route).mock.calls;
    expect(nobodys).toHaveProperty('unsigned', true);
    expect(signed).not.toHaveProperty('unsigned');
  });
});

describe('parseTopic', () => {
  const CASES: { input: string; expected: { topic: string; verb?: string; arg?: string } }[] = [
    { input: 'help', expected: { topic: 'help', verb: undefined, arg: undefined } },
    { input: 'persona set linus', expected: { topic: 'persona', verb: 'set', arg: 'linus' } },
    { input: 'PERSONA  SET   linus', expected: { topic: 'persona', verb: 'set', arg: 'linus' } },
    { input: 'plugins add foo', expected: { topic: 'plugin', verb: 'add', arg: 'foo' } }, // alias
    { input: 'skills list', expected: { topic: 'skill', verb: 'list', arg: undefined } },
    { input: 'sessions public', expected: { topic: 'session', verb: 'public', arg: undefined } },
    { input: '', expected: { topic: '' } },
  ];
  CASES.forEach(({ input, expected }) => {
    it(`parses "${input}"`, () => {
      expect(parseTopic(input)).toEqual(expected);
    });
  });
});

describe('translateToCommand', () => {
  const CASES: { input: string; expected: string }[] = [
    { input: 'help', expected: 'help' },
    { input: 'prompt', expected: 'show prompt' },
    { input: 'instructions', expected: 'show instructions' },
    { input: 'instruction', expected: 'show instructions' },
    { input: 'email', expected: 'show email' },
    { input: 'email set me@x.com', expected: 'set email me@x.com' },
    { input: 'verbosity set 3', expected: 'verbosity 3' },
    { input: 'bypass set on', expected: 'bypass on' },
    { input: 'sandbox set off', expected: 'sandbox off' },
    { input: 'sandbox network set on', expected: 'sandbox network on' },
    { input: 'notify set on', expected: 'notify on' },
    { input: 'notify telegram set abc123', expected: 'notify telegram abc123' },
    { input: 'webhook add https://x/y', expected: 'webhook register https://x/y' },
    { input: 'mcp', expected: 'mcp' },
    { input: 'mcp list', expected: 'mcp list' },
    { input: 'mcp info', expected: 'mcp list' },
    { input: 'plugin', expected: 'plugins' },
    { input: 'plugins update', expected: 'plugins update' },
    { input: 'skill list', expected: 'skills list' },
    { input: 'goal set ship it', expected: 'goal set ship it' },
    { input: 'cwd set /tmp', expected: 'cwd /tmp' },
    { input: 'cct', expected: 'cct' },
    { input: 'cct next', expected: 'cct next' },
    { input: 'cct set cct2', expected: 'cct set cct2' },
    { input: 'admin accept <@U1>', expected: 'accept <@U1>' },
    { input: 'admin deny <@U1>', expected: 'deny <@U1>' },
    { input: 'admin users', expected: 'users' },
    { input: 'admin session list', expected: 'all_sessions' },
    { input: 'admin sessions list', expected: 'all_sessions' },
    { input: 'admin config', expected: 'config show' },
    { input: 'admin config set KEY VALUE', expected: 'config KEY=VALUE' },
    { input: 'session set model sonnet', expected: '$model sonnet' },
    { input: 'session set verbosity 3', expected: '$verbosity 3' },
    // pass-through for unknown
    { input: 'unknown topic foo', expected: 'unknown topic foo' },
    { input: '', expected: '' },
  ];

  CASES.forEach(({ input, expected }) => {
    it(`translates "${input}" → "${expected}"`, () => {
      expect(translateToCommand(input)).toBe(expected);
    });
  });
});

describe('ZRouter.dispatch', () => {
  it('/z topic → routes the translated text to legacy with the caller identity', async () => {
    const { commandRouter } = makeDeps();
    const router = new ZRouter({ commandRouter });
    const inv = makeInv({ source: 'dm', remainder: 'session', rawText: '/z session' });

    const r = await router.dispatch(inv);
    expect(r.handled).toBe(true);
    expect(commandRouter.route).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'session', user: 'U1', channel: 'C1' }),
    );
  });

  it('carries a legacy crash and a parked permission out of routeToCommand', async () => {
    // A crashed legacy handler comes back `handled: true` + `error`, and a
    // cross-user `$skill` parks with `awaitingPermission` — both must survive
    // the rebuild, or the DM caller reports the message as fully answered.
    const { commandRouter } = makeDeps();
    (commandRouter.route as any).mockResolvedValueOnce({ handled: true, error: 'invalid_blocks' });
    (commandRouter.route as any).mockResolvedValueOnce({ handled: true, awaitingPermission: true });
    const router = new ZRouter({ commandRouter });

    const crashed = await router.dispatch(makeInv({ source: 'dm', remainder: 'session', rawText: '/z session' }));
    expect(crashed).toMatchObject({ handled: true, error: 'invalid_blocks' });
    const parked = await router.dispatch(makeInv({ source: 'dm', remainder: 'session', rawText: '/z session' }));
    expect(parked).toMatchObject({ handled: true, awaitingPermission: true });
  });

  it('carries verbatimPrompt out of routeToCommand so `/z goal` objectives are never re-parsed', async () => {
    const { commandRouter } = makeDeps();
    (commandRouter.route as any).mockResolvedValueOnce({
      handled: true,
      continueWithPrompt: 'new dashboard',
      verbatimPrompt: true,
    });
    const router = new ZRouter({ commandRouter });

    const result = await router.dispatch(
      makeInv({ source: 'dm', remainder: 'goal new dashboard', rawText: '/z goal new dashboard' }),
    );
    expect(result).toMatchObject({ handled: true, continueWithPrompt: 'new dashboard', verbatimPrompt: true });
  });

  it('empty remainder → shows help card', async () => {
    const { commandRouter } = makeDeps();
    const router = new ZRouter({ commandRouter });
    const send = vi.fn().mockResolvedValue({});
    const inv = makeInv({ remainder: '', respond: makeRespond({ send }) });

    const r = await router.dispatch(inv);
    expect(r.handled).toBe(true);
    expect(r.consumed).toBe(true);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        blocks: expect.any(Array),
        ephemeral: true,
      }),
    );
  });

  it('slash + forbidden topic → rejects with SLASH_FORBIDDEN_MESSAGE', async () => {
    const { commandRouter } = makeDeps();
    const router = new ZRouter({ commandRouter });
    const send = vi.fn().mockResolvedValue({});
    const inv = makeInv({ source: 'slash', remainder: 'new hello', respond: makeRespond({ send }) });

    await router.dispatch(inv);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('스레드 컨텍스트') }));
    expect(commandRouter.route).not.toHaveBeenCalled();
  });

  it('slash + goal topic → rejects because goal needs thread context', async () => {
    const { commandRouter } = makeDeps();
    const router = new ZRouter({ commandRouter });
    const send = vi.fn().mockResolvedValue({});
    const inv = makeInv({ source: 'slash', remainder: 'goal set ship it', respond: makeRespond({ send }) });

    await router.dispatch(inv);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('스레드 컨텍스트') }));
    expect(commandRouter.route).not.toHaveBeenCalled();
  });

  it('dm + forbidden topic → allowed (not slash)', async () => {
    const { commandRouter } = makeDeps();
    const router = new ZRouter({ commandRouter });
    const inv = makeInv({ source: 'dm', remainder: 'new hello', rawText: '/z new hello' });

    await router.dispatch(inv);
    expect(commandRouter.route).toHaveBeenCalledWith(expect.objectContaining({ text: 'new hello' }));
  });

  it('session set model → translates to $model', async () => {
    const { commandRouter } = makeDeps();
    const router = new ZRouter({ commandRouter });
    const inv = makeInv({ source: 'dm', remainder: 'session set persona linus' });

    await router.dispatch(inv);
    expect(commandRouter.route).toHaveBeenCalledWith(expect.objectContaining({ text: '$persona linus' }));
  });

  it('admin accept <@U> → translates to accept', async () => {
    const { commandRouter } = makeDeps();
    const router = new ZRouter({ commandRouter });
    const inv = makeInv({ source: 'slash', remainder: 'admin accept <@U999>' });

    await router.dispatch(inv);
    expect(commandRouter.route).toHaveBeenCalledWith(expect.objectContaining({ text: 'accept <@U999>' }));
  });

  it('legacy router error → dispatch returns error', async () => {
    const routeFn = vi.fn().mockRejectedValue(new Error('boom'));
    const { commandRouter } = makeDeps({ route: routeFn });
    const router = new ZRouter({ commandRouter });
    const inv = makeInv({ source: 'dm', remainder: 'persona set linus' });

    const r = await router.dispatch(inv);
    expect(r.handled).toBe(false);
    expect(r.error).toBe('boom');
  });
});

describe('ZRouter — a slash reply in a DM stays ephemeral (W13)', () => {
  // The `auth` card shows a person's own llmux pools only in a `D…` channel. A slash command can be
  // run in a DM between two people too; what keeps the pools to the invoker there is that every slash
  // reply is ephemeral. Answering `in_channel` here would show one person's pools to the other.
  it('`/z auth` in a `D…` channel answers with response_type ephemeral', async () => {
    const respondFn = vi.fn().mockResolvedValue(undefined);
    const route = vi.fn(async (ctx: { say: (m: { text: string; blocks?: unknown[] }) => Promise<unknown> }) => {
      await ctx.say({ text: 'auth card', blocks: [{ type: 'section' }] });
      return { handled: true };
    });
    const router = new ZRouter({ commandRouter: { route } as unknown as CommandRouterPort });
    await router.dispatch(
      makeInv({
        source: 'slash',
        remainder: 'auth',
        rawText: 'auth',
        channelId: 'D0TWOPEOPLE',
        respond: new SlashZRespond(respondFn),
      }),
    );
    expect(route).toHaveBeenCalledWith(expect.objectContaining({ channel: 'D0TWOPEOPLE', text: 'auth' }));
    expect(respondFn).toHaveBeenCalledTimes(1);
    expect(respondFn).toHaveBeenCalledWith(expect.objectContaining({ response_type: 'ephemeral', text: 'auth card' }));
  });
});
