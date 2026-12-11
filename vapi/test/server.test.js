import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createVapiAdapter } from '../lib/adapter.js';
import { parseVapiConfig } from '../lib/config.js';
import { TURN_FAILED } from '../lib/line.js';
import { MAX_MISSES } from '../lib/passcode.js';
import { baseConfig, CALL_ID, CALLER, fakeFetch, fakeGateway, fixture, get, post, postEvent, postLlm, SECRETS, signBody, spokenText, STRANGER } from './helpers.js';

const running = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((adapter) => adapter.stop()));
});

/** Starts an adapter on an ephemeral loopback port, with a gateway whose every turn says "Agent says hi." */
const start = async ({ agent = {}, secrets = {}, fetch = fakeFetch().fetch, gateway = fakeGateway(), callLimit } = {}) => {
  const parsed = parseVapiConfig(baseConfig(agent), { blair: { ...SECRETS, ...secrets } });
  const logs = [];
  const adapter = createVapiAdapter({
    ...parsed,
    log: (line) => logs.push(line),
    warn: (line) => logs.push(line),
    fetch,
    callLimit,
  });
  await adapter.start(gateway);
  running.push(adapter);
  return { adapter, port: adapter.address().port, gateway, turns: gateway.dispatched, logs };
};

const assistantRequest = (caller = CALLER) => {
  const body = fixture('assistant-request');
  body.message.customer.number = caller;
  body.message.call.customer.number = caller;
  return body;
};

const llmRequest = ({ caller = CALLER, messages } = {}) => {
  const body = fixture('llm-request');
  body.customer.number = caller;
  body.call.customer.number = caller;
  if (messages) body.messages = messages;
  return body;
};

const talk = (text) => [{ role: 'assistant', content: 'Hi.' }, { role: 'user', content: text }];

test('it listens on loopback only by default and serves nothing but the two POST paths', async () => {
  const { adapter, port } = await start();
  assert.equal(adapter.address().address, '127.0.0.1');
  assert.equal((await get(port, '/vapi/events')).status, 405);
  assert.equal((await post(port, '/', {})).status, 404);
  assert.equal((await post(port, '/vapi/llm', {})).status, 404);
});

test('an allowed caller gets the transient assistant', async () => {
  const { port, logs } = await start();
  const response = await postEvent(port, assistantRequest());
  assert.equal(response.status, 200);
  const answer = JSON.parse(response.text);
  assert.equal(answer.assistant.model.provider, 'custom-llm');
  assert.equal(answer.assistant.model.url, 'https://voice.example.com/vapi/llm');
  assert.equal(answer.error, undefined);
  assert.ok(logs.every((line) => !line.includes(CALLER)), 'the full caller number stays out of the log');
});

test("the assistant-request answer carries the turn-taking plans when set, and leaves them to Vapi when not", async () => {
  const startSpeakingPlan = { waitSeconds: 0.6, smartEndpointingPlan: { provider: 'livekit' } };
  const stopSpeakingPlan = { numWords: 2, voiceSeconds: 0.3 };
  const tuned = await start({ agent: { startSpeakingPlan, stopSpeakingPlan } });
  const answer = JSON.parse((await postEvent(tuned.port, assistantRequest())).text);
  assert.deepEqual(answer.assistant.startSpeakingPlan, startSpeakingPlan);
  assert.deepEqual(answer.assistant.stopSpeakingPlan, stopSpeakingPlan);
  const plain = await start();
  const untouched = JSON.parse((await postEvent(plain.port, assistantRequest())).text);
  assert.equal('startSpeakingPlan' in untouched.assistant, false);
  assert.equal('stopSpeakingPlan' in untouched.assistant, false);
});

test('a caller not on the allowlist is refused with a spoken error and nothing else', async () => {
  const { port, gateway, logs } = await start();
  const response = await postEvent(port, assistantRequest(STRANGER));
  assert.equal(response.status, 200);
  const answer = JSON.parse(response.text);
  assert.equal(typeof answer.error, 'string');
  assert.equal(answer.assistant, undefined);
  assert.equal(gateway.dispatched.length, 0);
  assert.ok(logs.some((line) => /refused/.test(line) && line.includes('0199') && !line.includes(STRANGER)));
});

test('a call whose two caller numbers disagree is refused', async () => {
  const { port } = await start();
  const body = assistantRequest();
  body.message.call.customer.number = STRANGER;
  const answer = JSON.parse((await postEvent(port, body)).text);
  assert.equal(answer.assistant, undefined);
  assert.equal(typeof answer.error, 'string');
});

test('an event with a bad, missing or stale signature gets 401 before its body is read as JSON', async () => {
  const { port, gateway } = await start();
  assert.equal((await postEvent(port, assistantRequest(), { secret: 'not-the-secret' })).status, 401);
  assert.equal((await post(port, '/vapi/events', assistantRequest())).status, 401);
  const stale = Math.floor(Date.now() / 1000) - 3600;
  assert.equal((await postEvent(port, assistantRequest(), { timestamp: stale })).status, 401);
  const raw = 'not json {';
  const ts = Math.floor(Date.now() / 1000);
  assert.equal((await post(port, '/vapi/events', raw, { 'x-timestamp': String(ts), 'x-signature': 'bad' })).status, 401);
  assert.equal((await post(port, '/vapi/events', raw, { 'x-timestamp': String(ts), 'x-signature': signBody(SECRETS.webhookSecret, ts, raw) })).status, 400);
  assert.equal(gateway.dispatched.length, 0);
});

test('an assistant request for a number no agent here owns is refused', async () => {
  const { port } = await start();
  const body = assistantRequest();
  body.message.call.phoneNumberId = 'another-number';
  body.message.phoneNumber.id = 'another-number';
  const response = await postEvent(port, body);
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.text).assistant, undefined);
});

test('another agent\'s secret cannot ask for this agent\'s number', async () => {
  const parsed = parseVapiConfig({
    ...baseConfig(),
    agents: {
      blair: baseConfig().agents.blair,
      atlas: { phoneNumberId: 'atlas-number', allowFrom: [STRANGER] },
    },
  }, { blair: { ...SECRETS }, atlas: { webhookSecret: 'atlas-hook', llmKey: 'atlas-llm', publicKey: 'atlas-public' } });
  const adapter = createVapiAdapter({ ...parsed, log: () => {}, warn: () => {}, fetch: fakeFetch().fetch });
  await adapter.start(fakeGateway());
  running.push(adapter);
  const { port } = adapter.address();
  assert.equal((await postEvent(port, assistantRequest(), { secret: 'atlas-hook' })).status, 401);
  assert.equal((await postLlm(port, llmRequest({ messages: talk('hello') }), { key: 'atlas-llm' })).status, 401);
});

test('other events are acknowledged and do nothing', async () => {
  const { port, gateway } = await start();
  const response = await postEvent(port, { message: { type: 'status-update', status: 'in-progress', call: fixture('llm-request').call } });
  assert.equal(response.status, 200);
  assert.equal(gateway.dispatched.length, 0);
});

test('a model request without the LLM key gets 401', async () => {
  const { port, turns } = await start();
  assert.equal((await postLlm(port, llmRequest({ messages: talk('hello') }), { key: undefined })).status, 401);
  assert.equal((await postLlm(port, llmRequest({ messages: talk('hello') }), { key: 'wrong' })).status, 401);
  assert.equal(turns.length, 0);
});

test('a model request from a caller not on the allowlist is refused even with the key', async () => {
  const { port, turns } = await start();
  const response = await postLlm(port, llmRequest({ caller: STRANGER, messages: talk('hello') }));
  assert.equal(response.status, 403);
  assert.equal(turns.length, 0);
});

test('a model request with no call id is refused', async () => {
  const { port, turns } = await start();
  const body = llmRequest({ messages: talk('hello') });
  delete body.call.id;
  assert.equal((await postLlm(port, body)).status, 400);
  assert.equal(turns.length, 0);
});

test('without a passcode an allowed caller\'s turn reaches the agent and streams back as SSE', async () => {
  const { port, turns } = await start();
  const response = await postLlm(port, llmRequest({ messages: talk('What is on the board?') }));
  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /text\/event-stream/);
  assert.equal(spokenText(response.text), 'Agent says hi.');
  assert.match(response.text, /data: \[DONE\]\n\n$/);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].agentId, 'blair');
  assert.equal(turns[0].sessionId, `vapi:blair:${CALL_ID}`);
  assert.match(turns[0].userMessage, /What is on the board\?$/);
});

test('a request that does not ask to stream gets one chat completion', async () => {
  const { port } = await start();
  const body = llmRequest({ messages: talk('hello') });
  body.stream = false;
  const response = await postLlm(port, body);
  assert.match(response.headers['content-type'], /application\/json/);
  assert.equal(JSON.parse(response.text).choices[0].message.content, 'Agent says hi.');
});

test('with a passcode, nothing reaches the agent until the keypad entry is right', async () => {
  const { port, turns } = await start({ agent: { passcode: true }, secrets: { passcode: '2468' } });
  const spoken = await postLlm(port, llmRequest({ messages: talk('let me in') }));
  assert.equal(spoken.status, 200);
  assert.match(spokenText(spoken.text), /keypad/);
  const wrong = await postLlm(port, llmRequest({ messages: [{ role: 'assistant', content: 'code?' }, { role: 'user', content: "User's Keypad Entry: 1111" }] }));
  assert.match(spokenText(wrong.text), /isn't right/);
  assert.equal(turns.length, 0);
  const right = fixture('llm-request');
  const accepted = await postLlm(port, right);
  assert.equal(accepted.status, 200);
  assert.equal(turns.length, 0, 'the turn that carried the code is the plugin\'s to answer');
  const next = await postLlm(port, { ...right, messages: [...right.messages, { role: 'assistant', content: 'Thanks.' }, { role: 'user', content: 'What is on the board?' }] });
  assert.equal(spokenText(next.text), 'Agent says hi.');
  assert.equal(turns.length, 1);
  assert.equal(turns[0].userMessage.includes('Keypad'), false);
});

test('after a daemon restart mid-call, a caller who entered the right code is not asked for it again', async () => {
  const before = await start({ agent: { passcode: true }, secrets: { passcode: '2468' } });
  const right = fixture('llm-request');
  await postLlm(before.port, right);
  await before.adapter.stop();
  const after = await start({ agent: { passcode: true }, secrets: { passcode: '2468' } });
  const next = await postLlm(after.port, { ...right, messages: [...right.messages, { role: 'assistant', content: 'Thanks.' }, { role: 'user', content: 'What is on the board?' }] });
  assert.equal(spokenText(next.text), 'Agent says hi.');
  assert.equal(after.turns.length, 1);
  assert.equal(after.turns[0].userMessage.includes('Keypad'), false);
  assert.equal(after.turns[0].userMessage.includes('2468'), false);
});

test('after a daemon restart mid-call, a caller who never entered the right code is still asked for it', async () => {
  const { port, turns } = await start({ agent: { passcode: true }, secrets: { passcode: '2468' } });
  const messages = [{ role: 'assistant', content: 'code?' }, { role: 'user', content: "User's Keypad Entry: 1111" }, { role: 'assistant', content: 'again' }, { role: 'user', content: 'What is on the board?' }];
  const asked = await postLlm(port, llmRequest({ messages }));
  assert.match(spokenText(asked.text), /keypad/);
  assert.equal(turns.length, 0);
});

test(`${MAX_MISSES} wrong codes end the call through the control URL with the public key, and never reach the agent`, async () => {
  const fetch = fakeFetch();
  const { port, turns } = await start({ agent: { passcode: true }, secrets: { passcode: '2468' }, fetch: fetch.fetch });
  const messages = [{ role: 'assistant', content: 'code?' }];
  let last;
  for (let miss = 1; miss <= MAX_MISSES; miss += 1) {
    messages.push({ role: 'user', content: `User's Keypad Entry: ${1000 + miss}` });
    last = await postLlm(port, llmRequest({ messages: [...messages] }));
    messages.push({ role: 'assistant', content: 'again' });
  }
  assert.equal(last.status, 200);
  assert.equal(spokenText(last.text), '');
  const control = fetch.calls.filter((call) => call.url.endsWith('/control'));
  assert.equal(control.length, 1);
  assert.equal(control[0].init.method, 'POST');
  assert.equal(control[0].init.headers.authorization, `Bearer ${SECRETS.publicKey}`);
  const command = JSON.parse(control[0].init.body);
  assert.equal(command.type, 'say');
  assert.equal(command.endCallAfterSpoken, true);
  assert.equal(turns.length, 0);
});

test('the ended-call record forgets the oldest call with the passcode record, so a forgotten call is gated and ended afresh', async () => {
  const fetch = fakeFetch();
  const { port } = await start({ agent: { passcode: true }, secrets: { passcode: '2468' }, fetch: fetch.fetch, callLimit: 1 });
  const missAll = async (callId, first) => {
    const messages = [{ role: 'assistant', content: 'code?' }];
    let last;
    for (let miss = 1; miss <= MAX_MISSES; miss += 1) {
      messages.push({ role: 'user', content: `User's Keypad Entry: ${first + miss}` });
      const body = llmRequest({ messages: [...messages] });
      body.call.id = callId;
      last = await postLlm(port, body);
      messages.push({ role: 'assistant', content: 'again' });
    }
    return last;
  };
  await missAll('call-a', 1000);
  await missAll('call-b', 2000);
  const control = () => fetch.calls.filter((call) => call.url.endsWith('/control')).length;
  assert.equal(control(), 2);
  const again = await missAll('call-a', 3000);
  assert.equal(control(), 3, 'call-a fell out of both records, so its next three misses end it again');
  assert.equal(spokenText(again.text), '');
});

test('the public key is never sent to a control URL that is not Vapi\'s', async () => {
  const fetch = fakeFetch();
  const { port, turns } = await start({ agent: { passcode: true }, secrets: { passcode: '2468' }, fetch: fetch.fetch });
  for (const controlUrl of ['https://attacker.example.com/control', 'http://phone.vapi.ai/control', 'https://vapi.ai.example.com/control']) {
    const messages = [{ role: 'assistant', content: 'code?' }];
    let last;
    for (let miss = 1; miss <= MAX_MISSES; miss += 1) {
      messages.push({ role: 'user', content: `User's Keypad Entry: ${1000 + miss}` });
      const body = llmRequest({ messages: [...messages] });
      body.call.id = `call-${controlUrl}`;
      body.call.monitor.controlUrl = controlUrl;
      last = await postLlm(port, body);
      messages.push({ role: 'assistant', content: 'again' });
    }
    assert.match(spokenText(last.text), /Goodbye/, 'without a control URL it says goodbye itself');
  }
  assert.equal(fetch.calls.length, 0);
  assert.equal(turns.length, 0);
});

test('a body over the limit is refused without being read whole', async () => {
  const { port } = await start();
  const huge = JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(5 * 1024 * 1024) }] });
  const response = await post(port, '/vapi/llm/chat/completions', huge, { authorization: `Bearer ${SECRETS.llmKey}` }).catch((error) => ({ status: 'reset', error }));
  assert.ok(response.status === 413 || response.status === 'reset');
});

test('a dispatch that throws is spoken as a short apology, with no detail', async () => {
  const gateway = fakeGateway();
  gateway.dispatch = async () => {
    throw new Error('secret detail');
  };
  const { port, logs } = await start({ gateway });
  const response = await postLlm(port, llmRequest({ messages: talk('hello') }));
  assert.equal(response.status, 200);
  assert.equal(spokenText(response.text), TURN_FAILED);
  assert.doesNotMatch(response.text, /secret detail/);
  assert.ok(logs.some((line) => line.includes('secret detail')), 'the operator still sees why');
});

test('stop closes the listener', async () => {
  const { adapter, port } = await start();
  await adapter.stop();
  running.splice(running.indexOf(adapter), 1);
  await assert.rejects(post(port, '/vapi/events', {}));
});

test('with no agent to carry it does not listen at all', async () => {
  const parsed = parseVapiConfig(baseConfig(), {});
  const logs = [];
  const adapter = createVapiAdapter({ ...parsed, log: (line) => logs.push(line), warn: (line) => logs.push(line), fetch: fakeFetch().fetch });
  await adapter.start(fakeGateway());
  assert.equal(adapter.address(), undefined);
  assert.ok(logs.some((line) => /not listening/.test(line)));
  await adapter.stop();
});
