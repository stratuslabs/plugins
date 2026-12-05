import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { REFUSAL } from '../lib/assistant.js';
import { createVapiAdapter } from '../lib/adapter.js';
import { parseVapiConfig } from '../lib/config.js';
import { baseConfig, CALL_ID, CALLER, fakeFetch, fixture, openLlm, postEvent, postLlm, scriptedGateway, SECRETS, STRANGER, tick } from './helpers.js';

const SESSION = `vapi:blair:${CALL_ID}`;
const SUMMARY_KEY = `vapi:${CALL_ID}:end`;
const SUMMARY_TO = { channel: 'slack', to: 'C0SUMMARY01', thread: '1700000000.000100' };
const CONTROL_URL = fixture('llm-request').call.monitor.controlUrl;

const running = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((adapter) => adapter.stop()));
});

const start = async ({ agent = { summaryTo: SUMMARY_TO }, timing = {}, gateway = scriptedGateway() } = {}) => {
  const parsed = parseVapiConfig(baseConfig(agent), { blair: { ...SECRETS } });
  Object.assign(parsed.agents.get('blair'), timing);
  const fetch = fakeFetch();
  const logs = [];
  const warnings = [];
  const adapter = createVapiAdapter({ ...parsed, log: (line) => logs.push(line), warn: (line) => warnings.push(line), fetch: fetch.fetch });
  await adapter.start(gateway);
  running.push(adapter);
  return { adapter, port: adapter.address().port, gateway, fetch, logs, warnings };
};

const llmRequest = (messages) => ({ ...fixture('llm-request'), messages });
const user = (content) => ({ role: 'user', content });
const said = (content) => ({ role: 'assistant', content });
const report = (changes = {}) => {
  const body = fixture('end-of-call-report');
  Object.assign(body.message, changes);
  return body;
};
const transcriptWords = () => {
  const { artifact } = fixture('end-of-call-report').message;
  return [artifact.transcript, ...artifact.messages.map((message) => message.message)];
};

const until = async (check, what = 'the condition') => {
  for (let waited = 0; waited < 1000; waited += 5) {
    if (check()) return;
    await tick(5);
  }
  assert.fail(`timed out waiting for ${what}`);
};

const summaries = (gateway) => gateway.dispatched.filter((input) => input.idempotencyKey === SUMMARY_KEY);
const endLines = (lines) => lines.filter((line) => line.includes(' ended '));

/** One caller turn that reaches the agent and is answered. */
const talk = async (port, gateway, words = 'Move the launch review to Thursday.') => {
  const before = gateway.started.length;
  const answer = postLlm(port, llmRequest([said('Hi.'), user(words)]));
  await until(() => gateway.started.length === before + 1, 'the turn');
  await gateway.finish(gateway.started.at(-1), "Done, it's on Thursday.");
  return answer;
};

test('when a call ends, the agent is asked once to post a summary to summaryTo, in the call\'s own session', async () => {
  const { port, gateway } = await start();
  await talk(port, gateway);
  const response = await postEvent(port, report());
  assert.equal(response.status, 200);
  await until(() => summaries(gateway).length === 1, 'the summary dispatch');
  const [input] = summaries(gateway);
  assert.equal(input.sessionId, SESSION);
  assert.equal(input.agentId, 'blair');
  assert.equal(input.replyOptional, true, 'nothing on the call is waiting for its answer');
  assert.equal(input.onAbsorbed, undefined, 'it waits for a running turn to end, so the summary covers that turn');
  assert.deepEqual(input.metadata, { channel: 'vapi', call: CALL_ID, senderTrust: 'user', conversation: { kind: 'direct' } });
  assert.match(input.userMessage, /call has ended/i);
  assert.match(input.userMessage, /customer-ended-call/);
  assert.match(input.userMessage, /message\.send/);
  assert.match(input.userMessage, /"channel":"slack"/);
  assert.match(input.userMessage, /"to":"C0SUMMARY01"/);
  assert.match(input.userMessage, /"thread":"1700000000\.000100"/);
});

test('Vapi hears back at once: the answer does not wait for the summary turn', async () => {
  const { port, gateway } = await start();
  await talk(port, gateway);
  const response = await postEvent(port, report());
  assert.equal(response.status, 200);
  await until(() => summaries(gateway).length === 1, 'the summary dispatch');
  const summary = gateway.started.at(-1);
  assert.equal(summary.settled, false, 'the summary turn is still running');
});

test('each ended call logs one line with its id, length, reason and turn count, and no word of what was said', async () => {
  const { port, gateway, logs, warnings } = await start();
  await talk(port, gateway);
  await talk(port, gateway, 'And the board review to Friday.');
  await postEvent(port, report());
  await until(() => summaries(gateway).length === 1, 'the summary dispatch');
  const lines = endLines(logs);
  assert.equal(lines.length, 1);
  assert.match(lines[0], new RegExp(CALL_ID));
  assert.match(lines[0], /blair/);
  assert.match(lines[0], /4m 13s/);
  assert.match(lines[0], /customer-ended-call/);
  assert.match(lines[0], /2 caller turns/);
  for (const line of [...logs, ...warnings]) {
    for (const words of transcriptWords()) {
      assert.ok(!line.includes(words), `a log line carries call words: ${line}`);
    }
    assert.ok(!line.includes(CALLER), 'no whole caller number');
  }
});

test('a report sent again logs nothing more and never runs a second summary turn', async () => {
  const { port, gateway, logs } = await start();
  await talk(port, gateway);
  await postEvent(port, report());
  await until(() => summaries(gateway).length === 1, 'the summary dispatch');
  await gateway.finish(gateway.started.at(-1), '');
  assert.equal((await postEvent(port, report())).status, 200);
  await tick(20);
  assert.equal(endLines(logs).length, 1);
  assert.equal(gateway.started.filter((turn) => turn.input.idempotencyKey === SUMMARY_KEY).length, 1, 'one summary turn ran');
});

test('without summaryTo the call is logged and nothing is dispatched', async () => {
  const { port, gateway, logs } = await start({ agent: {} });
  await talk(port, gateway);
  await postEvent(port, report());
  await tick(20);
  assert.equal(endLines(logs).length, 1);
  assert.equal(summaries(gateway).length, 0);
});

test('a call that never reached the agent gets no summary turn', async () => {
  const { port, gateway, logs } = await start();
  await postEvent(port, report());
  await tick(20);
  assert.equal(endLines(logs).length, 1);
  assert.match(endLines(logs)[0], /0 caller turns/);
  assert.equal(gateway.dispatched.length, 0);
});

test('after a restart the call is still summarized from its session, and the log says the turns were not counted here', async () => {
  const gateway = scriptedGateway();
  gateway.seed(SESSION);
  const { port, logs } = await start({ gateway });
  await postEvent(port, report());
  await until(() => summaries(gateway).length === 1, 'the summary dispatch');
  assert.match(endLines(logs)[0], /turns not counted/);
});

test('a caller not on the allowlist was already logged as refused: no end line and no summary', async () => {
  const gateway = scriptedGateway();
  gateway.seed(SESSION);
  const { port, logs } = await start({ gateway });
  const body = report();
  body.message.customer.number = STRANGER;
  body.message.call.customer.number = STRANGER;
  assert.equal((await postEvent(port, body)).status, 200);
  await tick(20);
  assert.equal(endLines(logs).length, 0);
  assert.equal(gateway.dispatched.length, 0);
});

test('a report not signed with this number\'s agent\'s secret gets 401 and does nothing', async () => {
  const { port, gateway, logs } = await start();
  await talk(port, gateway);
  assert.equal((await postEvent(port, report(), { secret: 'someone-else' })).status, 401);
  await tick(20);
  assert.equal(endLines(logs).length, 0);
  assert.equal(summaries(gateway).length, 0);
});

test('another agent\'s secret cannot end this agent\'s call', async () => {
  const gateway = scriptedGateway();
  gateway.seed(SESSION);
  const parsed = parseVapiConfig({
    ...baseConfig({ summaryTo: SUMMARY_TO }),
    agents: {
      blair: baseConfig({ summaryTo: SUMMARY_TO }).agents.blair,
      atlas: { phoneNumberId: 'atlas-number', allowFrom: [STRANGER] },
    },
  }, { blair: { ...SECRETS }, atlas: { webhookSecret: 'atlas-hook', llmKey: 'atlas-llm', publicKey: 'atlas-public' } });
  const logs = [];
  const adapter = createVapiAdapter({ ...parsed, log: (line) => logs.push(line), warn: (line) => logs.push(line), fetch: fakeFetch().fetch });
  await adapter.start(gateway);
  running.push(adapter);
  assert.equal((await postEvent(adapter.address().port, report(), { secret: 'atlas-hook' })).status, 401);
  await tick(20);
  assert.equal(endLines(logs).length, 0);
  assert.equal(gateway.dispatched.length, 0);
});

test('a report for a number no agent here answers is acknowledged and does nothing', async () => {
  const { port, gateway, logs } = await start();
  const body = report();
  body.message.phoneNumber.id = 'another-number';
  body.message.call.phoneNumberId = 'another-number';
  assert.equal((await postEvent(port, body)).status, 200);
  await tick(20);
  assert.equal(endLines(logs).length, 0);
  assert.equal(gateway.dispatched.length, 0);
});

test('once the call has ended, nothing more is said on it: not a handed-off turn\'s end, not the summary turn', async () => {
  const { port, gateway, fetch, warnings } = await start({ timing: { fillerAfterSeconds: 0, handOffAfterSeconds: 0.05 } });
  const call = openLlm(port, llmRequest([said('Hi.'), user('Check every open PR.')]));
  await until(() => gateway.started.length === 1, 'the turn');
  await call.done;
  const [turn] = gateway.started;
  await postEvent(port, report());
  await until(() => summaries(gateway).length === 1, 'the summary dispatch');
  await gateway.finish(turn, 'All four are green.');
  await gateway.finish(gateway.started.at(-1), 'Posted the summary.');
  await tick(20);
  assert.equal(fetch.calls.filter((request) => request.url === CONTROL_URL).length, 0, 'no say through the control URL');
  assert.deepEqual(warnings, []);
});

test('a handed-off turn that fails after the call ended is not apologized for on the call', async () => {
  const { port, gateway, fetch } = await start({ timing: { fillerAfterSeconds: 0, handOffAfterSeconds: 0.05 } });
  const call = openLlm(port, llmRequest([said('Hi.'), user('Check every open PR.')]));
  await until(() => gateway.started.length === 1, 'the turn');
  await call.done;
  const [turn] = gateway.started;
  await postEvent(port, report());
  await until(() => summaries(gateway).length === 1, 'the summary dispatch');
  await gateway.fail(turn, 'The model failed.');
  await tick(20);
  assert.equal(fetch.calls.filter((request) => request.url === CONTROL_URL).length, 0);
});

test('a summary turn that fails, or a dispatch that throws, is a warning that names the call and nothing else', async () => {
  const { port, gateway, warnings } = await start();
  await talk(port, gateway);
  await postEvent(port, report());
  await until(() => summaries(gateway).length === 1, 'the summary dispatch');
  await gateway.fail(gateway.started.at(-1), 'The model failed.');
  await until(() => warnings.length === 1, 'the warning');
  assert.match(warnings[0], new RegExp(CALL_ID));
  assert.match(warnings[0], /summary/);

  const throwing = scriptedGateway();
  throwing.seed(SESSION);
  throwing.dispatch = () => Promise.reject(new Error('the gateway is stopping'));
  const second = await start({ gateway: throwing });
  await postEvent(second.port, report());
  await until(() => second.warnings.length === 1, 'the warning');
  assert.match(second.warnings[0], /summary/);
});

test('summaryTo is checked like the rest of the config', () => {
  const parse = (summaryTo) => parseVapiConfig(baseConfig({ summaryTo }), { blair: { ...SECRETS } });
  assert.deepEqual(parse(SUMMARY_TO).agents.get('blair').summaryTo, SUMMARY_TO);
  assert.deepEqual(parse({ channel: 'slack', to: 'C0SUMMARY01' }).agents.get('blair').summaryTo, { channel: 'slack', to: 'C0SUMMARY01' });
  assert.equal(parseVapiConfig(baseConfig(), { blair: { ...SECRETS } }).agents.get('blair').summaryTo, undefined);
  assert.throws(() => parse('C0SUMMARY01'), /summaryTo/);
  assert.throws(() => parse({ channel: 'slack' }), /summaryTo\.to/);
  assert.throws(() => parse({ to: 'C0SUMMARY01' }), /summaryTo\.channel/);
  assert.throws(() => parse({ channel: 'vapi', to: CALL_ID }), /summaryTo\.channel/);
  assert.deepEqual(parse({ channel: ' slack ', to: ' C0SUMMARY01\t', thread: ' 1700000000.000100 ' }).agents.get('blair').summaryTo, { channel: 'slack', to: 'C0SUMMARY01', thread: '1700000000.000100' }, 'spaces around a value, from a paste, are not part of it');
  assert.throws(() => parse({ channel: ' vapi ', to: CALL_ID }), /summaryTo\.channel/);
  assert.throws(() => parse({ channel: 'slack', to: 'C0SUMMARY01', thread: 7 }), /summaryTo\.thread/);
  assert.throws(() => parse({ channel: 'slack', to: 'C0SUMMARY01', extra: true }), /summaryTo/);
  const defaulted = parseVapiConfig({ ...baseConfig(), summaryTo: SUMMARY_TO }, { blair: { ...SECRETS } });
  assert.deepEqual(defaulted.agents.get('blair').summaryTo, SUMMARY_TO, 'a top-level summaryTo is every agent\'s default');
});

test('a message.send denied on a call says how to let the summary through', async () => {
  const { gateway, warnings } = await start();
  await gateway.bus.emit({ type: 'tool.approval-requested', requestId: 'r1', agentId: 'blair', sessionId: SESSION, metadata: { channel: 'vapi', call: CALL_ID }, call: { toolName: 'message.send' } });
  assert.deepEqual(gateway.approvals, [{ requestId: 'r1', answer: 'deny', reason: 'undeliverable' }]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /approvals\.channels/);
});

test('a model request for a call that has ended takes no turn', async () => {
  const { port, gateway } = await start();
  await talk(port, gateway);
  await postEvent(port, report());
  await until(() => summaries(gateway).length === 1, 'the summary dispatch');
  const before = gateway.dispatched.length;
  const late = await postLlm(port, llmRequest([said('Hi.'), user('Move the launch review to Thursday.'), said("Done, it's on Thursday."), user('One more thing.')]));
  assert.equal(late.status, 410);
  assert.equal(gateway.dispatched.length, before);
});

test('a daemon stopping just after a report still asks for the summary it accepted', async () => {
  const gateway = scriptedGateway();
  gateway.seed(SESSION);
  const routing = gateway.sessionRouting;
  gateway.sessionRouting = async (sessionId) => {
    await tick(50);
    return routing(sessionId);
  };
  const { adapter, port } = await start({ gateway });
  assert.equal((await postEvent(port, report())).status, 200);
  await adapter.stop();
  assert.equal(summaries(gateway).length, 1);
});

test('a report that arrives while the daemon is stopping is refused with 503, never accepted and dropped', async () => {
  const gateway = scriptedGateway();
  gateway.seed(SESSION);
  const routing = gateway.sessionRouting;
  gateway.sessionRouting = async (sessionId) => {
    await tick(100);
    return routing(sessionId);
  };
  const { adapter, port } = await start({ gateway });
  assert.equal((await postEvent(port, report())).status, 200);
  const stopping = adapter.stop();
  const late = report();
  late.message.call.id = 'a-later-call';
  assert.equal((await postEvent(port, late)).status, 503);
  await stopping;
  assert.equal(summaries(gateway).length, 1, 'the report accepted before the stop still asks for its summary');
});

test('a call that comes in while the daemon is stopping is refused, not answered and then cut off', async () => {
  const gateway = scriptedGateway();
  gateway.seed(SESSION);
  const routing = gateway.sessionRouting;
  gateway.sessionRouting = async (sessionId) => {
    await tick(100);
    return routing(sessionId);
  };
  const { adapter, port } = await start({ gateway });
  assert.equal((await postEvent(port, report())).status, 200);
  const stopping = adapter.stop();
  const call = fixture('assistant-request');
  call.message.call.id = 'a-later-call';
  const refused = await postEvent(port, call);
  assert.equal(refused.status, 200);
  assert.deepEqual(JSON.parse(refused.text), { error: REFUSAL });
  await stopping;
});
