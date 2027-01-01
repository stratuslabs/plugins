import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { ContributionRegistry, EventBus, ToolRegistry } from '@stratusagent/core';
import { loadPlugins } from '@stratusagent/plugins';

// The loader the daemon uses, over this package by name: its manifest, the
// config check, and only the contributions the manifest declares.
const require = createRequire(import.meta.url);
const href = (specifier) => pathToFileURL(require.resolve(specifier)).href;
const host = { resolve: href, import: (specifier) => import(href(specifier)) };

const load = async (config) => {
  const providers = new ContributionRegistry();
  const tools = new ToolRegistry();
  const result = await loadPlugins({
    config: { '@stratusagent/provider-grok': { enabled: true, ...config } },
    host,
    tools,
    bus: new EventBus(),
    providers,
  });
  return { ...result, providers, tools };
};

it('the daemon\'s loader loads it with no settings, and setup registers only what the manifest declares', async () => {
  const { loaded, failures, providers, tools } = await load({});
  assert.deepEqual(failures, []);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].trusted, true);
  assert.deepEqual(loaded[0].contributions.providers, ['grok']);
  assert.deepEqual(loaded[0].manifest.credentials, ['grok.apiKey']);
  assert.ok(providers.get('grok'));
  assert.deepEqual(tools.list(), []);
});

it('the loader refuses a key written into the config block, and a blank baseUrl', async () => {
  for (const [config, reason] of [[{ apiKey: 'literal-key' }, /apiKey/], [{ baseUrl: ' ' }, /baseUrl is blank/]]) {
    const { loaded, failures } = await load(config);
    assert.equal(loaded.length, 0);
    assert.equal(failures.length, 1);
    assert.match(failures[0].reason, reason);
  }
});
