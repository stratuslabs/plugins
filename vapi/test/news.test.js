import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createVapiAdapter } from '../lib/adapter.js';
import { parseVapiConfig } from '../lib/config.js';
import { createHangUpTool } from '../lib/hangup.js';
import { NEWS_NOTE, NOTHING_TO_STOP, PAUSE_MS, QUESTION_PAUSE_MS, speakingMsOf } from '../lib/line.js';
import { baseConfig, CALL_ID, fakeFetch, fixture, openLlm, scriptedGateway, SECRETS, spokenText, tick } from './helpers.js';

/**
 * What a background task's result turn says on a call. Core dispatches it
 * into the call's session as a turn of its own, which no caller request
 * started: its words wait for a pause, or go to the agent with the
 * caller's next turn, rather than being said over the caller.
 */

const SESSION = `vapi:blair:${CALL_ID}`;
const CONTROL_URL = fixture('llm-request').call.monitor.controlUrl;

const running = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((adapter) => adapter.stop()));
});

/** An adapter with no filler and the pauses given in ms; speech takes no time unless `speakingMs` says so. */
const start = async ({ gateway = scriptedGateway(), fetch = fakeFetch(), pauseMs = 0, questionPauseMs = 60_000, speakingMs = () => 0, timing = {} } = {}) => {
  const parsed = parseVapiConfig(baseConfig(), { blair: { ...SECRETS } });
  Object.assign(parsed.agents.get('blair'), { fillerAfterSeconds: 0, ...timing });
  const logs = [];
  const adapter = createVapiAdapter({ ...parsed, log: (line) => logs.push(line), warn: (line) => logs.push(line), fetch: fetch.fetch, pauseMs, questionPauseMs, speakingMs });
  await adapter.start(gateway);
  running.push(adapter);
  return { adapter, port: adapter.address().port, gateway, fetch, logs };
};

const llmRequest = (messages) => ({ ...fixture('llm-request'), messages });
const greeted = (...turns) => [{ role: 'assistant', content: 'Hi.' }, ...turns];
const user = (content) => ({ role: 'user', content });
const said = (content) => ({ role: 'assistant', content });

const until = async (check, what = 'the condition') => {
  for (let waited = 0; waited < 1000; waited += 5) {
    if (check()) return;
    await tick(5);
  }
  assert.fail(`timed out waiting for ${what}`);
};

const controlSays = (fetch) => fetch.calls.filter((call) => call.url === CONTROL_URL).map((call) => JSON.parse(call.init.body).content);

/** One caller turn answered with `reply`: resolves the request's spoken answer. */
const callerTurn = async ({ port, gateway }, messages, reply) => {
  const request = openLlm(port, llmRequest(messages));
  const before = gateway.started.length;
  await until(() => gateway.started.length === before + 1, 'the dispatch');
  await gateway.finish(gateway.started[before], reply);
  return spokenText((await request.done).text);
};

/** A background task's result turn that says `reply`. */
const taskResult = async (gateway, reply) => {
  const turn = await gateway.notice(SESSION);
  await gateway.finish(turn, reply);
};

test('the defaults: a short pause after the agent stops talking, a long one after it asks, and speech timed at about 15 characters a second', () => {
  assert.equal(PAUSE_MS, 3_000);
  assert.equal(QUESTION_PAUSE_MS, 15_000);
  assert.equal(speakingMsOf('Fifteen chars..'), 1_000);
});

test('a result that lands right after the agent asks a question is not said; it goes to the agent with the caller\'s answer, which comes first', async () => {
  const line = await start();
  const { gateway, fetch, logs } = line;
  const question = 'You have two meetings. Want me to move one?';
  assert.equal(await callerTurn(line, greeted(user('What is on my calendar?')), question), question);

  await taskResult(gateway, 'The audit finished with no findings.');
  await tick(50);
  assert.deepEqual(controlSays(fetch), [], 'nothing is said while the caller owes an answer');

  const answer = await callerTurn(line, greeted(user('What is on my calendar?'), said(question), user('Yes, the second one.')), 'Moved it. Also, the audit came back clean.');
  assert.equal(answer, 'Moved it. Also, the audit came back clean.', 'the agent answers first, the result after');
  const asked = gateway.dispatched.at(-1).userMessage;
  assert.equal(asked, `${NEWS_NOTE}\n\nYes, the second one.`);
  assert.doesNotMatch(asked, /audit/, 'the note names no words: the agent reads its own reply in the session');
  await tick(50);
  assert.deepEqual(controlSays(fetch), [], 'the result is never said on its own after it went to the agent');
  assert.ok(logs.some((entry) => entry === `vapi: call ${CALL_ID} to blair: 1 sentence the caller didn't ask for waited, and goes to the agent with the caller's turn.`), logs.join('\n'));
});

test('a result that lands in a pause is said through the control URL once the line has been quiet for the pause, with others that landed meanwhile in one say', async () => {
  const line = await start({ pauseMs: 150 });
  const { gateway, fetch, logs } = line;
  await callerTurn(line, greeted(user('Run the audit and the build.')), 'Both are running.');

  await taskResult(gateway, 'The audit is done.');
  await taskResult(gateway, 'The build is green.');
  await tick(60);
  assert.deepEqual(controlSays(fetch), [], 'not before the pause');
  await until(() => controlSays(fetch).length === 1, 'the say after the pause');
  assert.deepEqual(controlSays(fetch), ['The audit is done. The build is green.']);
  assert.ok(logs.some((entry) => entry === `vapi: call ${CALL_ID} to blair: said 2 sentences the caller didn't ask for, after a pause.`), logs.join('\n'));
});

test('the caller can talk over a result said after a pause', async () => {
  const line = await start({ pauseMs: 20 });
  const { gateway, fetch } = line;
  await callerTurn(line, greeted(user('Run the audit.')), 'Started.');
  await taskResult(gateway, 'The audit is done.');
  await until(() => controlSays(fetch).length === 1, 'the say after the pause');
  const [say] = fetch.calls.filter((call) => call.url === CONTROL_URL).map((call) => JSON.parse(call.init.body));
  assert.deepEqual(say, { type: 'say', content: 'The audit is done.', interruptionsEnabled: true });
});

test('the pause counts from when the agent\'s last words are done being spoken, not from when they were sent', async () => {
  const line = await start({ pauseMs: 50, speakingMs: (text) => (text === 'This answer takes a while to say.' ? 200 : 0) });
  const { gateway, fetch } = line;
  await callerTurn(line, greeted(user('Tell me.')), 'This answer takes a while to say.');
  await taskResult(gateway, 'The audit is done.');
  await tick(120);
  assert.deepEqual(controlSays(fetch), [], 'the agent is still talking');
  await until(() => controlSays(fetch).length === 1, 'the say');
});

test('after a question the caller leaves unanswered, the result is said after the longer pause', async () => {
  const line = await start({ pauseMs: 0, questionPauseMs: 150 });
  const { gateway, fetch } = line;
  await callerTurn(line, greeted(user('Anything new?')), 'Should I check the board?');
  await taskResult(gateway, 'The audit is done.');
  await tick(60);
  assert.deepEqual(controlSays(fetch), []);
  await until(() => controlSays(fetch).length === 1, 'the say after the longer pause');
  assert.deepEqual(controlSays(fetch), ['The audit is done.']);
});

test('a result that comes in while the caller\'s request holds the line is not said in that answer: the caller is answered first, and the result after a pause', async () => {
  const line = await start({ pauseMs: 50 });
  const { port, gateway, fetch } = line;
  const notice = await gateway.notice(SESSION);
  // The caller speaks while the result's turn runs; core queues their turn behind it.
  const request = openLlm(port, llmRequest(greeted(user('Are you there?'))));
  await until(() => gateway.started.length === 2, 'the dispatch');
  await gateway.speak(notice, 'The audit is done. ');
  await gateway.finish(notice, '', { streamed: true });
  await tick(20);
  assert.equal(request.text(), '', 'the result is not in the caller\'s answer');
  await gateway.finish(gateway.started[1], 'Yes, I am here.');
  assert.equal(spokenText((await request.done).text), 'Yes, I am here.');
  await until(() => controlSays(fetch).length === 1, 'the say after the pause');
  assert.deepEqual(controlSays(fetch), ['The audit is done.']);
});

test('a handed-off answer the caller is waiting for is still said as soon as its turn ends', async () => {
  const line = await start({ pauseMs: 60_000, timing: { handOffAfterSeconds: 0.05 } });
  const { port, gateway, fetch } = line;
  const request = openLlm(port, llmRequest(greeted(user('Check every open PR.'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  await request.done;
  await gateway.finish(gateway.started[0], 'All three are green.');
  await until(() => controlSays(fetch).length === 1, 'the control say');
  assert.deepEqual(controlSays(fetch), ['All three are green.']);
});

test('a stop drops a waiting result', async () => {
  const line = await start({ pauseMs: 100 });
  const { port, gateway, fetch } = line;
  await callerTurn(line, greeted(user('Run the audit.')), 'Started.');
  await taskResult(gateway, 'The audit is done.');
  const stop = openLlm(port, llmRequest(greeted(user('Run the audit.'), said('Started.'), user('Stop.'))));
  assert.equal(spokenText((await stop.done).text), NOTHING_TO_STOP);
  await tick(200);
  assert.deepEqual(controlSays(fetch), []);
});

test('a hang-up says a waiting result before the goodbye', async () => {
  const line = await start({ pauseMs: 60_000 });
  const { adapter, gateway, fetch } = line;
  await callerTurn(line, greeted(user('Run the audit.')), 'Started.');
  await taskResult(gateway, 'The audit is done.');
  const tool = createHangUpTool(() => adapter);
  await tool.execute({ goodbye: 'Bye.' }, { id: SESSION, agent: { id: 'blair' }, status: 'running', messages: [] });
  assert.deepEqual(controlSays(fetch), ['The audit is done. Bye.']);
});

test('without the host\'s activeTurnId, a turn with no caller request in flight is taken as one the caller didn\'t start', async () => {
  const line = await start({ gateway: scriptedGateway({ activeTurnIds: false }), questionPauseMs: 60_000 });
  const { gateway, fetch } = line;
  await callerTurn(line, greeted(user('What is next?')), 'Want the list?');
  await taskResult(gateway, 'The audit is done.');
  await tick(50);
  assert.deepEqual(controlSays(fetch), []);
});

test('each caller turn names its turn, so the host can say whose turn is running', async () => {
  const line = await start();
  await callerTurn(line, greeted(user('Hello.')), 'Hi.');
  assert.match(line.gateway.dispatched[0].turnId, new RegExp(`^vapi:${CALL_ID}:`));
  assert.equal(line.gateway.dispatched[0].turnId, line.gateway.dispatched[0].idempotencyKey);
});
