import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createVapiAdapter } from '../lib/adapter.js';
import { parseVapiConfig } from '../lib/config.js';
import { createHangUpTool, DEFAULT_GOODBYE, HANGUP_TOOL } from '../lib/hangup.js';
import { callNote, HANDOFF } from '../lib/line.js';
import { baseConfig, CALL_ID, CALLER, fakeFetch, fixture, openLlm, postEvent, postLlm, scriptedGateway, SECRETS, spokenText, tick } from './helpers.js';

const SESSION = `vapi:blair:${CALL_ID}`;
const CONTROL_URL = fixture('llm-request').call.monitor.controlUrl;

const running = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((adapter) => adapter.stop()));
});

/** An adapter on a loopback port with a gateway the test drives, and the hang-up tool bound to it. */
const start = async ({ agent = {}, timing = {}, gateway = scriptedGateway(), fetch = fakeFetch() } = {}) => {
  const parsed = parseVapiConfig(baseConfig(agent), { blair: { ...SECRETS } });
  Object.assign(parsed.agents.get('blair'), timing);
  const logs = [];
  const adapter = createVapiAdapter({ ...parsed, log: (line) => logs.push(line), warn: (line) => logs.push(line), fetch: fetch.fetch });
  await adapter.start(gateway);
  running.push(adapter);
  const tool = createHangUpTool(() => adapter);
  return { adapter, port: adapter.address().port, gateway, fetch, logs, tool };
};

const llmRequest = (messages) => ({ ...fixture('llm-request'), messages });
const greeted = (...turns) => [{ role: 'assistant', content: 'Hi.' }, ...turns];
const user = (content) => ({ role: 'user', content });

const until = async (check, what = 'the condition') => {
  for (let waited = 0; waited < 1000; waited += 5) {
    if (check()) return;
    await tick(5);
  }
  assert.fail(`timed out waiting for ${what}`);
};

const controlSays = (fetch) => fetch.calls
  .filter((call) => call.url === CONTROL_URL)
  .map((call) => JSON.parse(call.init.body));

const sessionOf = (id = SESSION) => ({ id, agent: { id: 'blair' }, status: 'running', messages: [] });

const endOfCall = (port) => postEvent(port, fixture('end-of-call-report'));

test('the tool is call.hangup, safe, with one optional goodbye, and its description says what happens after', () => {
  const tool = createHangUpTool(() => undefined);
  assert.equal(tool.name, HANGUP_TOOL);
  assert.equal(tool.name, 'call.hangup');
  assert.equal(tool.risk, 'safe');
  assert.deepEqual(Object.keys(tool.parameters.properties), ['goodbye']);
  assert.equal(tool.parameters.required, undefined);
  assert.equal(tool.parameters.additionalProperties, false);
  assert.match(tool.description, /phone call/i);
  assert.match(tool.description, /message\.send/, 'the agent learns the turn goes on after the line drops');
});

test('on a live call, the reply so far ends, the goodbye is said last through the control URL, and the line drops after it', async () => {
  const { port, gateway, fetch, logs, tool } = await start();
  const call = openLlm(port, llmRequest(greeted(user('Okay, you can hang up now.'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  const [turn] = gateway.started;
  await gateway.speak(turn, 'Sure thing. ');
  await until(() => call.text() === 'Sure thing.', 'the first sentence');

  const result = await tool.execute({ goodbye: 'Talk soon, **Dylan**.' }, sessionOf());
  assert.equal(result.hungUp, true);
  const done = await call.done;
  assert.equal(spokenText(done.text), 'Sure thing.', 'the request holding the line is answered with what was said before the tool');
  assert.match(done.text, /data: \[DONE\]\n\n$/);
  assert.deepEqual(controlSays(fetch), [{ type: 'say', content: 'Talk soon, Dylan.', endCallAfterSpoken: true }], 'markdown in the goodbye is spoken as plain words');

  // The turn goes on, but nothing it says now reaches the call.
  await gateway.speak(turn, 'I hung up. ');
  await gateway.finish(turn, 'Sure thing. I hung up.', { streamed: true });
  await tick(20);
  assert.equal(controlSays(fetch).length, 1);
  assert.ok(logs.some((line) => line === `vapi: call ${CALL_ID} to blair: the agent hung up.`), logs.join('\n'));
  assert.ok(logs.some((line) => /turn timing: first sentence at \d+ ms, hung up at \d+ ms, 1 sentence\./.test(line)), logs.join('\n'));
});

test('with no goodbye, the call ends after a plain one', async () => {
  const { port, gateway, fetch, tool } = await start();
  const call = openLlm(port, llmRequest(greeted(user('Bye.'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  await tool.execute({}, sessionOf());
  await call.done;
  assert.deepEqual(controlSays(fetch), [{ type: 'say', content: DEFAULT_GOODBYE, endCallAfterSpoken: true }]);
});

test('a handed-off turn that hangs up says what it still owes, then the goodbye, in one request that ends the call', async () => {
  const { port, gateway, fetch, tool } = await start({ timing: { fillerAfterSeconds: 0, handOffAfterSeconds: 0.05 } });
  const call = openLlm(port, llmRequest(greeted(user('Check the board, then hang up.'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  const done = await call.done;
  assert.equal(spokenText(done.text), HANDOFF);
  const [turn] = gateway.started;
  // One whole sentence owed, and the start of another still being written.
  await gateway.speak(turn, 'Two cards are open. Both wait on you');
  await tool.execute({ goodbye: 'Bye.' }, sessionOf());
  assert.deepEqual(controlSays(fetch), [{ type: 'say', content: 'Two cards are open. Both wait on you. Bye.', endCallAfterSpoken: true }]);
  await gateway.finish(turn, 'Two cards are open.', { streamed: true });
  await tick(20);
  assert.equal(controlSays(fetch).length, 1, 'nothing is owed after the hang-up');
});

test('a caller request after the hang-up runs no turn', async () => {
  const { port, gateway, tool } = await start({ timing: { handOffAfterSeconds: 0.2 } });
  const first = openLlm(port, llmRequest(greeted(user('Hang up please.'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  await tool.execute({ goodbye: 'Bye.' }, sessionOf());
  await first.done;
  const late = await postLlm(port, llmRequest(greeted(user('Hang up please.'), { role: 'assistant', content: 'Bye.' }, user('Wait, one more thing.'))));
  assert.equal(late.status, 200);
  assert.equal(spokenText(late.text), '');
  assert.equal(gateway.dispatched.length, 1);
});

test('outside a phone call\'s session, the tool refuses and says why', async () => {
  const { fetch, tool } = await start();
  await assert.rejects(tool.execute({ goodbye: 'Bye.' }, sessionOf('slack:T1:C1:1700000000.000100')), /not a phone call/);
  await assert.rejects(tool.execute({}, undefined), /not a phone call/);
  assert.equal(controlSays(fetch).length, 0);
});

test('on a call that has already ended, or was already hung up, the tool says so and sends nothing', async () => {
  const { port, gateway, fetch, tool } = await start();
  const call = openLlm(port, llmRequest(greeted(user('Hang up.'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  await tool.execute({ goodbye: 'Bye.' }, sessionOf());
  await assert.rejects(tool.execute({ goodbye: 'Bye again.' }, sessionOf()), /already hung up/);
  await call.done;
  assert.equal((await endOfCall(port)).status, 200);
  await tick(20);
  await assert.rejects(tool.execute({ goodbye: 'Bye.' }, sessionOf()), /already ended/);
  // A call this daemon never saw (one from before a restart) reads the same.
  await assert.rejects(tool.execute({}, sessionOf('vapi:blair:another-call')), /already ended/);
  assert.equal(controlSays(fetch).length, 1);
});

test('when the control URL fails, the agent is told it did not hang up, the log says why, and the call goes on', async () => {
  const fetch = fakeFetch((url) => (url === CONTROL_URL ? { status: 500 } : { status: 200 }));
  const { port, gateway, logs, tool } = await start({ fetch });
  const call = openLlm(port, llmRequest(greeted(user('Hang up.'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  await assert.rejects(tool.execute({ goodbye: 'Bye.' }, sessionOf()), /did not hang up.*Vapi answered 500/);
  assert.ok(logs.some((line) => line.includes(`call ${CALL_ID} to blair`) && line.includes('could not be ended') && line.includes('Vapi answered 500')), logs.join('\n'));
  await gateway.finish(gateway.started[0], 'Sorry, I could not hang up.');
  await call.done;
  // Still on: the caller's next turn reaches the agent.
  const next = postLlm(port, llmRequest(greeted(user('Hang up.'), { role: 'assistant', content: 'Sorry.' }, user('Okay, try again.'))));
  await until(() => gateway.started.length === 2, 'the next dispatch');
  await gateway.finish(gateway.started[1], 'Trying.');
  assert.equal((await next).status, 200);
});

test('a caller request that comes while the hang-up is out waits for it: no turn once it went through, its turn if it failed', async () => {
  for (const status of [200, 500]) {
    let answer;
    const answered = new Promise((resolve) => {
      answer = resolve;
    });
    const fetch = fakeFetch(async (url) => (url === CONTROL_URL ? answered : { status: 200 }));
    const { port, gateway, tool } = await start({ fetch, timing: { handOffAfterSeconds: 0.2 } });
    const first = openLlm(port, llmRequest(greeted(user('Hang up.'))));
    await until(() => gateway.started.length === 1, 'the dispatch');
    const hangingUp = tool.execute({ goodbye: 'Bye.' }, sessionOf()).then(() => 'hung up', () => 'refused');
    await first.done;
    await until(() => controlSays(fetch).length === 1, 'the hang-up request');
    const late = openLlm(port, llmRequest(greeted(user('Hang up.'), { role: 'assistant', content: 'Bye.' }, user('Wait, one more thing.'))));
    await tick(30);
    assert.equal(gateway.dispatched.length, 1, `${status}: nothing is dispatched while the hang-up is out`);
    answer({ status });
    assert.equal(await hangingUp, status === 200 ? 'hung up' : 'refused');
    if (status === 200) {
      const done = await late.done;
      assert.equal(spokenText(done.text), '');
      assert.equal(gateway.dispatched.length, 1);
    } else {
      await until(() => gateway.dispatched.length === 2, 'the late request\'s turn');
      assert.match(gateway.dispatched[1].userMessage, /one more thing/);
      await gateway.finish(gateway.started[1], 'Sure.');
      assert.equal(spokenText((await late.done).text), 'Sure.');
    }
  }
});

test('with the line not running, the tool refuses', async () => {
  const tool = createHangUpTool(() => undefined);
  await assert.rejects(tool.execute({}, sessionOf()), /isn't running/);
});

test('the call note tells an agent with summaryTo that it gets one more turn after the call', async () => {
  const withSummary = callNote({ caller: CALLER, summary: true });
  assert.match(withSummary, /one more turn/);
  const without = callNote({ caller: CALLER });
  assert.doesNotMatch(without, /one more turn/);
  for (const [agent, expected] of [[{ summaryTo: { channel: 'slack', to: 'C0123ABCD' } }, true], [{}, false]]) {
    const { port, gateway } = await start({ agent, gateway: scriptedGateway({ autoReply: 'Sure.' }) });
    await postLlm(port, llmRequest(greeted(user('Plan the week with me.'))));
    assert.equal(/one more turn/.test(gateway.dispatched[0].userMessage), expected);
  }
});

test('the call note names a caller the allow list names, and says a text channel that knows them takes that name', async () => {
  const named = callNote({ caller: CALLER, name: 'Dylan' });
  assert.match(named, /from Dylan, a caller on this line's allow list\./);
  assert.match(named, /message\.send takes "Dylan" as to on a text channel that lists them by that name/);
  assert.ok(!named.includes(CALLER.slice(-4)), named);
  assert.match(callNote({ caller: CALLER }), /the number ending 0100\./);
  const { port, gateway } = await start({ agent: { allowFrom: [{ name: 'Dylan', number: CALLER }] }, gateway: scriptedGateway({ autoReply: 'Sure.' }) });
  await postLlm(port, llmRequest(greeted(user('Text me after this.'))));
  assert.match(gateway.dispatched[0].userMessage, /from Dylan, a caller/);
  assert.ok(!gateway.dispatched[0].userMessage.includes('0100'));
});

test('the tool says what it is doing in plain words, for a core that shows them (lowercase, short, no ending)', () => {
  const tool = createHangUpTool(() => undefined);
  assert.equal(tool.activity, 'ending the call');
  assert.ok(tool.activity.length <= 40 && tool.activity === tool.activity.toLowerCase() && !/[.!?…]$/.test(tool.activity));
});
