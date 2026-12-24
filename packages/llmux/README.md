# @soma/llmux

The client side of [llmux](https://github.com/2lab-ai/llmux), the local proxy that owns the model provider accounts. A
bot sends every model call to llmux and holds no provider login of its own.

Depends on `@soma/common` only. File paths, defaults and the logger are passed in.

| Import | What it does |
|---|---|
| `@soma/llmux/settings` | The live address and client key: defaults, then a JSON file an admin's change is kept in. Also finds the admin key of an llmux on the same machine. |
| `@soma/llmux/client` | llmux's admin API: status, models, accounts, save mode, and one person's own pools. |
| `@soma/llmux/tenant-keys` | One llmux key per person, so usage is metered per person: issue, look up, rotate. |
| `@soma/llmux/tiers` | Plan tier of an account, for weighing accounts against each other. |
| `@soma/llmux/advertised-address` | The address to give a person for their own machine when the bot uses loopback. |

```ts
const settings = createLlmuxSettings({
  file: () => '/var/lib/my-bot/llmux.json',
  defaults: () => ({ baseUrl: 'http://localhost:3456', apiKey: LLMUX_PLACEHOLDER_API_KEY }),
  logger,
});
const llmux = createLlmuxClient({ connection: settings, logger });
const keys = createTenantKeys({ connection: settings, file: () => '/var/lib/my-bot/llmux-keys.json', logger });

await llmux.fetchLlmuxStatus();
const key = await keys.ensureTenantKey('U123'); // null: llmux issued none, use the shared key
// ANTHROPIC_BASE_URL = key.baseUrl, ANTHROPIC_API_KEY = key.secret — always as a pair
```

This bot's wiring: `src/auth/{auth-runtime,llmux-client,llmux-tenant-keys}.ts`.
