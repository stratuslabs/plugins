import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createPlugin } from '../index.js';
import { baseConfig, fakeContext, fakeFetch, fakeGateway, fixture, postEvent, SECRETS } from './helpers.js';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('the manifest declares one channel, vapi, and no tools', () => {
  assert.equal(manifest.name, '@stratusagent/plugin-vapi');
  assert.deepEqual(manifest.stratus.contributes, { channels: [{ name: 'vapi' }] });
  assert.equal(manifest.stratus.pluginVersion, 1);
});

test('the config schema follows the host\'s block shape: per-agent settings at the top, agents left to the host', () => {
  const { properties, additionalProperties } = manifest.stratus.config;
  assert.equal(additionalProperties, false);
  assert.equal(properties.agents, undefined, 'the host takes agents out and checks each entry against the top-level schema');
  for (const key of ['listen', 'publicUrl', 'phoneNumberId', 'allowFrom', 'passcode', 'firstMessage', 'voice', 'transcriber', 'maxDurationSeconds', 'timeoutSeconds', 'vapiLogs']) {
    assert.ok(properties[key], key);
  }
});

test('setup registers the vapi channel for the agents that have a number and their secrets', async () => {
  const context = fakeContext();
  await createPlugin(baseConfig(), { fetch: fakeFetch().fetch }).setup(context);
  assert.equal(context.registered.length, 1);
  assert.equal(context.registered[0].adapter.name, 'vapi');
  assert.deepEqual(context.registered[0].agents, ['blair']);
});

test('an agent without its secrets is not registered, and the warning says how to store them', async () => {
  const context = fakeContext({});
  await createPlugin(baseConfig(), { fetch: fakeFetch().fetch }).setup(context);
  assert.deepEqual(context.registered[0].agents, []);
  assert.ok(context.warnings.some((line) => line.includes('stratus channel set vapi --agent blair')));
});

test('enabled with no config, it registers no agent and says the line has none', async () => {
  const context = fakeContext({});
  await createPlugin({}).setup(context);
  assert.deepEqual(context.registered[0].agents, []);
  await context.registered[0].adapter.start(fakeGateway());
  assert.equal(context.registered[0].adapter.address(), undefined);
  assert.ok(context.logs.some((line) => /not listening/.test(line)));
});

test('a host with no channel handle is refused by name', async () => {
  await assert.rejects(createPlugin(baseConfig()).setup({}), /PluginContext\.channels/);
});

test('a config mistake fails setup', async () => {
  await assert.rejects(createPlugin(baseConfig({ allowFrom: [] })).setup(fakeContext()), /allowFrom/);
});

test('until the agent is wired in, an allowed call is answered without dispatching anything', async () => {
  const context = fakeContext();
  const plugin = createPlugin(baseConfig(), { fetch: fakeFetch().fetch });
  await plugin.setup(context);
  const { adapter } = context.registered[0];
  const gateway = fakeGateway();
  await adapter.start(gateway);
  try {
    const { port } = adapter.address();
    const request = fixture('llm-request');
    request.messages = [{ role: 'assistant', content: 'Hi.' }, { role: 'user', content: 'hello' }];
    const response = await fetch(`http://127.0.0.1:${port}/vapi/llm/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRETS.llmKey}` },
      body: JSON.stringify(request),
    });
    assert.equal(response.status, 200);
    assert.equal(gateway.dispatched.length, 0);
    const event = await postEvent(port, fixture('assistant-request'));
    assert.equal(event.status, 200);
  } finally {
    await plugin.dispose();
  }
});

test('start runs the phone-number check for an agent with the private key and logs its lines', async () => {
  const context = fakeContext({ blair: { ...SECRETS, apiKey: 'private-api-key' } });
  const { fetch, calls } = fakeFetch(() => ({ body: fixture('phone-number') }));
  const plugin = createPlugin(baseConfig(), { fetch });
  await plugin.setup(context);
  const { adapter } = context.registered[0];
  await adapter.start(fakeGateway());
  try {
    await adapter.checked;
    assert.equal(calls.length, 1);
    assert.ok(context.logs.some((line) => line.includes('/vapi/events')));
  } finally {
    await plugin.dispose();
  }
});

test('dispose is safe before start and twice', async () => {
  const plugin = createPlugin(baseConfig(), { fetch: fakeFetch().fetch });
  await plugin.setup(fakeContext());
  await plugin.dispose();
  await plugin.dispose();
});
