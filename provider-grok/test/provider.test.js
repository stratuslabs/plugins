import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ContextOverflowError, ContributionRegistry, EventBus, ToolRegistry } from '@stratusagent/core';
import { createRuntimeProvider } from '@stratusagent/state';

import { createGrokProviderPlugin } from '../index.js';

/**
 * A finished response as xAI streams it (docs.grok.com, "Streaming"): each
 * event's data repeats its type, a reasoning item comes first, then the
 * answer or the calls, then the whole response.
 */
const grokStream = (model, items) => {
  const reasoning = { id: 'rs_1', type: 'reasoning', summary: [], encrypted_content: 'sealed' };
  const output = [reasoning, ...items];
  const events = [
    { type: 'response.created', response: { id: 'r1', model, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: reasoning },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, item_id: 'rs_1', delta: 'thinking it over' },
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    ...items.flatMap((item, index) => [
      { type: 'response.output_item.added', output_index: index + 1, item },
      ...(item.type === 'message'
        ? [{ type: 'response.output_text.delta', output_index: index + 1, item_id: item.id, delta: item.content[0].text }]
        : []),
      { type: 'response.output_item.done', output_index: index + 1, item },
    ]),
    {
      type: 'response.completed',
      response: { id: 'r1', model, status: 'completed', output, usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 60 }, output_tokens: 20 } },
    },
  ];
  const text = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

const message = (text) => ({ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const refusal = (status, error) => new Response(JSON.stringify({ error }), { status, headers: { 'content-type': 'application/json' } });

/** A transport that records what it was sent; `answer` gives each response. */
const fakeFetch = (answer = (body) => grokStream(body.model, [message(`answered by ${body.model}`)])) => {
  const calls = [];
  const fetchImpl = async (input, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization'), body });
    return answer(body, calls.length);
  };
  return { calls, fetchImpl };
};

const agent = (id, credentials = ['grok.apiKey']) => ({ id, name: id, instructions: `You are ${id}.`, credentials });

const sessionFor = (definition, messages = [{ role: 'user', content: 'hello' }]) => ({
  id: `${definition.id}-1`,
  agent: definition,
  status: 'running',
  messages: messages.map((entry, index) => ({ id: `m${index}`, createdAt: new Date().toISOString(), ...entry })),
  metadata: {},
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

/** A resolver with one key per agent, and the kernel's allowlist rule. */
const fakeCredentials = (keys) => ({
  async resolve(definition, name) {
    if (!definition.credentials?.includes(name)) {
      throw new Error(`Agent ${definition.id} is not allowed to access credential: ${name}`);
    }
    return name === 'grok.apiKey' ? keys[definition.id] : undefined;
  },
});

const registered = async (config, fetchImpl, credentials = fakeCredentials({ ava: 'xai-ava', juno: 'xai-juno' })) => {
  let contribution;
  await createGrokProviderPlugin(config, { fetch: fetchImpl }).setup({
    bus: new EventBus(),
    tools: new ToolRegistry(),
    providers: { register: (entry) => { contribution = entry; } },
    ...(credentials ? { credentials } : {}),
  });
  assert.ok(contribution);
  return contribution;
};

test('a turn goes to xAI\'s Responses API on the calling agent\'s own key, with Grok 4.7 unless a model is named', async () => {
  const { calls, fetchImpl } = fakeFetch();
  const contribution = await registered({}, fetchImpl);
  assert.equal(contribution.name, 'grok');
  assert.equal(contribution.streams, true);

  const deltas = [];
  const reply = await contribution.create({ systemPrompt: 'Be brief.' }).generate({
    session: sessionFor(agent('ava')),
    onDelta: (delta) => { deltas.push(delta.type); },
  });
  await contribution.create({ model: 'grok-4.3' }).generate({ session: sessionFor(agent('juno')) });

  assert.deepEqual(reply.parts, [{ type: 'text', text: 'answered by grok-4.7' }]);
  assert.deepEqual(reply.usage, { provider: 'grok', model: 'grok-4.7', inputTokens: 40, outputTokens: 20, cacheReadTokens: 60 });
  assert.deepEqual([...new Set(deltas)], ['thinking', 'text']);

  assert.deepEqual(calls.map((call) => [call.url, call.authorization, call.body.model]), [
    ['https://api.grok.com/v1/responses', 'Bearer xai-ava', 'grok-4.7'],
    ['https://api.grok.com/v1/responses', 'Bearer xai-juno', 'grok-4.3'],
  ]);
  assert.equal(calls[0].body.store, false);
  assert.equal(calls[0].body.stream, true);
  assert.match(calls[0].body.instructions, /Be brief\.[\s\S]*You are ava\./);
});

test('a tool call comes back under the agent\'s own tool name, and its result is sent under the same call_id', async () => {
  const call = { id: 'fc_1', type: 'function_call', call_id: 'call-1', arguments: '{"path":"notes.md"}' };
  const { calls, fetchImpl } = fakeFetch((body, count) =>
    grokStream(body.model, [count === 1 ? { ...call, name: body.tools[0].name } : message('It says hi.')]));
  const provider = (await registered({}, fetchImpl)).create({});
  const tools = [{ name: 'fs.read', description: 'Read a file.', parameters: { type: 'object', properties: { path: { type: 'string' } } } }];

  const first = await provider.generate({ session: sessionFor(agent('ava')), tools });
  assert.deepEqual(first.parts, [{ type: 'tool-call', call: { id: 'call-1', toolName: 'fs.read', input: { path: 'notes.md' } } }]);
  assert.equal(calls[0].body.tools[0].type, 'function');

  const second = await provider.generate({
    tools,
    session: sessionFor(agent('ava'), [
      { role: 'user', content: 'read my notes' },
      { role: 'assistant', content: '', toolCalls: [first.parts[0].call] },
      { role: 'tool', content: '', toolResult: { callId: 'call-1', toolName: 'fs.read', ok: true, output: 'hi' } },
    ]),
  });
  assert.deepEqual(second.parts, [{ type: 'text', text: 'It says hi.' }]);
  const sent = calls[1].body.input.slice(1);
  assert.deepEqual(sent.map((item) => [item.type, item.call_id]), [['function_call', 'call-1'], ['function_call_output', 'call-1']]);
  assert.match(sent[1].output, /hi/);
});

test('a conversation too long for Grok is the overflow the runner recovers from, and no other 400 is', async () => {
  const errorOn = async (status, error) => {
    const { fetchImpl } = fakeFetch(() => refusal(status, error));
    const provider = (await registered({}, fetchImpl)).create({});
    return provider.generate({ session: sessionFor(agent('ava')) }).then(() => assert.fail('it was refused'), (caught) => caught);
  };
  const tooLong = 'This model\'s maximum prompt length is 500000 but the request contains 612000 tokens.';
  assert.ok(await errorOn(400, { message: tooLong }) instanceof ContextOverflowError);
  assert.ok(await errorOn(400, { code: 'context_length_exceeded', message: 'Too long.' }) instanceof ContextOverflowError);

  const invalid = await errorOn(400, { message: 'Invalid argument.' });
  assert.ok(!(invalid instanceof ContextOverflowError));
  assert.match(invalid.message, /Invalid argument/);
  assert.ok(!(await errorOn(500, { message: tooLong }) instanceof ContextOverflowError));
});

test('a refused key is never repeated in the error', async () => {
  const { fetchImpl } = fakeFetch(() => refusal(400, { message: 'Incorrect API key provided: xai-ava.' }));
  const provider = (await registered({}, fetchImpl)).create({});
  await assert.rejects(provider.generate({ session: sessionFor(agent('ava')) }), (error) => {
    assert.match(error.message, /Incorrect API key/);
    assert.doesNotMatch(error.message, /xai-ava/);
    return true;
  });
});

test('a rotated key takes effect on the next request, with no restart', async () => {
  const { calls, fetchImpl } = fakeFetch();
  const keys = { ava: 'xai-old' };
  const provider = (await registered({}, fetchImpl, fakeCredentials(keys))).create({});
  await provider.generate({ session: sessionFor(agent('ava')) });
  keys.ava = 'xai-new';
  await provider.generate({ session: sessionFor(agent('ava')) });
  assert.deepEqual(calls.map((call) => call.authorization), ['Bearer xai-old', 'Bearer xai-new']);
});

test('an agent with no key, or whose soul does not list it, is refused before anything is sent', async () => {
  const { calls, fetchImpl } = fakeFetch();
  const provider = (await registered({}, fetchImpl)).create({});
  await assert.rejects(
    provider.generate({ session: sessionFor(agent('bea')) }),
    /No grok\.apiKey credential resolves for agent bea.*stratus credential set grok\.apiKey/,
  );
  await assert.rejects(
    provider.generate({ session: sessionFor(agent('ava', [])) }),
    /Agent ava is not allowed to access credential: grok\.apiKey/,
  );
  const noResolver = (await registered({}, fetchImpl, null)).create({});
  await assert.rejects(noResolver.generate({ session: sessionFor(agent('ava')) }), /hands plugins no credential resolver/);
  assert.equal(calls.length, 0);
});

test('a configured model and endpoint are used, and a model in the soul wins over the configured one', async () => {
  const { calls, fetchImpl } = fakeFetch();
  const contribution = await registered({ model: 'grok-4.5', baseUrl: 'https://grok.example/v1/' }, fetchImpl);
  await contribution.create({}).generate({ session: sessionFor(agent('ava')) });
  await contribution.create({ model: 'grok-4.3' }).generate({ session: sessionFor(agent('ava')) });
  assert.deepEqual(calls.map((call) => call.body.model), ['grok-4.5', 'grok-4.3']);
  assert.ok(calls.every((call) => call.url === 'https://grok.example/v1/responses'));
});

test('it serves as a fallback behind a failing built-in primary', async () => {
  const { calls, fetchImpl } = fakeFetch();
  const contribution = await registered({}, fetchImpl);
  const registry = new ContributionRegistry();
  registry.register(contribution.name, contribution);
  const wrapped = createRuntimeProvider(
    {
      provider: 'openai',
      model: 'gpt-4.1-mini',
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'sk-primary',
      fetch: async () => { throw new Error('primary down'); },
      fallback: { provider: 'plugin:grok', model: 'grok-4.7' },
    },
    undefined,
    undefined,
    undefined,
    undefined,
    registry,
  );
  const response = await wrapped.generate({ session: sessionFor(agent('ava')) });
  assert.deepEqual(response.parts, [{ type: 'text', text: 'answered by grok-4.7' }]);
  assert.equal(calls.length, 1);
});
