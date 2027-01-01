import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { EventBus, ToolRegistry } from '@stratusagent/core';
import { loadPlugins } from '@stratusagent/plugins';

// The loader the daemon uses, over this package by name: its manifest, the
// config check, the manifest-bound credential view and the first-party risk.
const require = createRequire(import.meta.url);
const href = (specifier) => pathToFileURL(require.resolve(specifier)).href;
const host = { resolve: href, import: (specifier) => import(href(specifier)) };

it('the daemon\'s loader loads it and registers openai.ask as safe', async () => {
  const tools = new ToolRegistry();
  const { loaded, failures } = await loadPlugins({
    config: {
      '@stratusagent/plugin-openai-ask': {
        enabled: true,
        reasoningEffort: 'medium',
        agents: { ben: { maxCallsPerDay: 0, model: 'gpt-6-astra' } },
      },
    },
    host,
    tools,
    bus: new EventBus(),
    credentials: { async resolve() { throw new Error('not reached'); } },
  });
  assert.deepEqual(failures, []);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].trusted, true);
  assert.equal(tools.get('openai.ask').risk, 'safe');
});

it('the loader refuses a key written into the config block, an effort OpenAI does not take, and an endpoint', async () => {
  for (const [block, named] of [
    [{ apiKey: 'literal-key' }, /apiKey/],
    [{ reasoningEffort: 'ultra' }, /reasoningEffort/],
    // The endpoint is not a setting: the key only ever goes to api.openai.com.
    [{ endpoint: 'https://example.com/v1/responses' }, /endpoint/],
    [{ agents: { ben: { baseUrl: 'https://example.com' } } }, /baseUrl/],
  ]) {
    const { loaded, failures } = await loadPlugins({
      config: { '@stratusagent/plugin-openai-ask': { enabled: true, ...block } },
      host,
      tools: new ToolRegistry(),
      bus: new EventBus(),
    });
    assert.equal(loaded.length, 0);
    assert.equal(failures.length, 1);
    assert.match(failures[0].reason, named);
  }
});
