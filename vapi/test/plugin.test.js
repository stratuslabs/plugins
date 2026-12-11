import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createPlugin } from '../index.js';
import { baseConfig, fakeContext, fakeFetch, fakeGateway, fixture, openLlm, postLlm, scriptedGateway, SECRETS, spokenText, tick } from './helpers.js';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('the manifest declares one channel, vapi, and one safe tool, call.hangup', () => {
  assert.equal(manifest.name, '@stratusagent/plugin-vapi');
  assert.deepEqual(manifest.stratus.contributes, { channels: [{ name: 'vapi' }], tools: [{ name: 'call.hangup', risk: 'safe' }] });
  assert.equal(manifest.stratus.pluginVersion, 1);
});

test('the config schema follows the host\'s block shape: per-agent settings at the top, agents left to the host', () => {
  const { properties, additionalProperties } = manifest.stratus.config;
  assert.equal(additionalProperties, false);
  assert.equal(properties.agents, undefined, 'the host takes agents out and checks each entry against the top-level schema');
  for (const key of ['listen', 'publicUrl', 'phoneNumberId', 'allowFrom', 'passcode', 'firstMessage', 'voice', 'transcriber', 'maxDurationSeconds', 'timeoutSeconds', 'vapiLogs', 'fillerAfterSeconds', 'handOffAfterSeconds', 'summaryTo', 'startSpeakingPlan', 'stopSpeakingPlan', 'voiceLayer']) {
    assert.ok(properties[key], key);
  }
});

test('setup says when an agent has a voice layer but no voiceKey, and still registers it', async () => {
  const context = fakeContext();
  await createPlugin(baseConfig({ voiceLayer: { url: 'https://llm.example.com/v1/chat/completions', model: 'fast-1' } }), { fetch: fakeFetch().fetch }).setup(context);
  assert.deepEqual(context.registered[0].agents, ['blair']);
  assert.ok(context.warnings.some((line) => line.includes('stratus channel set vapi --agent blair voiceKey')), context.warnings.join('\n'));
});

test('setup registers the vapi channel for the agents that have a number and their secrets', async () => {
  const context = fakeContext();
  await createPlugin(baseConfig(), { fetch: fakeFetch().fetch }).setup(context);
  assert.equal(context.registered.length, 1);
  assert.equal(context.registered[0].adapter.name, 'vapi');
  assert.deepEqual(context.registered[0].agents, ['blair']);
});

test('setup registers call.hangup, which ends a live call through the line the channel started', async () => {
  const context = fakeContext();
  const { fetch, calls } = fakeFetch();
  const plugin = createPlugin(baseConfig(), { fetch });
  await plugin.setup(context);
  assert.deepEqual(context.registeredTools.map((tool) => tool.name), ['call.hangup']);
  const [tool] = context.registeredTools;
  const sessionId = `vapi:blair:${fixture('llm-request').call.id}`;
  await assert.rejects(tool.execute({}, { id: sessionId }), /isn't running/, 'before the line starts');
  const { adapter } = context.registered[0];
  const gateway = scriptedGateway();
  await adapter.start(gateway);
  try {
    const { port } = adapter.address();
    const request = fixture('llm-request');
    request.messages = [{ role: 'assistant', content: 'Hi.' }, { role: 'user', content: 'You can hang up.' }];
    const call = openLlm(port, request);
    for (let waited = 0; gateway.started.length === 0 && waited < 1000; waited += 5) await tick(5);
    assert.deepEqual(await tool.execute({ goodbye: 'Bye.' }, { id: sessionId }), { hungUp: true, said: 'Bye.' });
    await call.done;
    const control = calls.filter((sent) => sent.url === request.call.monitor.controlUrl).map((sent) => JSON.parse(sent.init.body));
    assert.deepEqual(control, [{ type: 'say', content: 'Bye.', endCallAfterSpoken: true }]);
  } finally {
    await plugin.dispose();
  }
});

test('a host with no tool registry is refused by name', async () => {
  const context = fakeContext();
  delete context.tools;
  await assert.rejects(createPlugin(baseConfig()).setup(context), /PluginContext\.tools/);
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

test('through the plugin, an allowed turn reaches the agent through the host\'s gateway', async () => {
  const context = fakeContext();
  const plugin = createPlugin(baseConfig(), { fetch: fakeFetch().fetch });
  await plugin.setup(context);
  const { adapter } = context.registered[0];
  const gateway = fakeGateway('Hello from the agent.');
  await adapter.start(gateway);
  try {
    const { port } = adapter.address();
    const request = fixture('llm-request');
    request.messages = [{ role: 'assistant', content: 'Hi.' }, { role: 'user', content: 'hello' }];
    const response = await postLlm(port, request);
    assert.equal(response.status, 200);
    assert.equal(spokenText(response.text), 'Hello from the agent.');
    assert.equal(gateway.dispatched.length, 1);
    assert.equal(gateway.dispatched[0].agentId, 'blair');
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
