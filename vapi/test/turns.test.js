import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createVapiAdapter } from '../lib/adapter.js';
import { parseVapiConfig } from '../lib/config.js';
import { FILLER, HANDOFF, NEWS_NOTE, NOTHING_TO_STOP, RESTARTING, SHUTTING_DOWN, STOPPED, TURN_FAILED } from '../lib/line.js';
import { CODE_NOTE, LINK } from '../lib/speakable.js';
import { FLUSH } from '../lib/speech.js';
import { CHECKING_NOTES, LOOKING_UP } from '../lib/fillers.js';
import { baseConfig, CALL_ID, CALLER, fakeFetch, fixture, openLlm, pieces, postLlm, scriptedGateway, SECRETS, spokenText, tick } from './helpers.js';

const SESSION = `vapi:blair:${CALL_ID}`;
const CONTROL_URL = fixture('llm-request').call.monitor.controlUrl;

const running = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((adapter) => adapter.stop()));
});

/**
 * An adapter on a loopback port with a gateway the test drives; `timing` in
 * seconds, `quietMs` in ms. A turn the caller didn't start is said as soon
 * as the line is free here: test/news.test.js covers the pauses.
 */
const start = async ({ agent = {}, secrets = {}, timing = {}, gateway = scriptedGateway(), fetch = fakeFetch(), now, quietMs } = {}) => {
  const parsed = parseVapiConfig(baseConfig(agent), { blair: { ...SECRETS, ...secrets } });
  Object.assign(parsed.agents.get('blair'), timing);
  const logs = [];
  const adapter = createVapiAdapter({ ...parsed, log: (line) => logs.push(line), warn: (line) => logs.push(line), fetch: fetch.fetch, ...(now ? { now } : {}), ...(quietMs === undefined ? {} : { quietMs }), pauseMs: 0, questionPauseMs: 0, speakingMs: () => 0 });
  await adapter.start(gateway);
  running.push(adapter);
  return { adapter, port: adapter.address().port, gateway, fetch, logs };
};

const llmRequest = (messages) => ({ ...fixture('llm-request'), messages });
const greeted = (...turns) => [{ role: 'assistant', content: 'Hi.' }, ...turns];
const user = (content) => ({ role: 'user', content });
const said = (content) => ({ role: 'assistant', content });

/** Waits until `check` holds, up to a second. */
const until = async (check, what = 'the condition') => {
  for (let waited = 0; waited < 1000; waited += 5) {
    if (check()) return;
    await tick(5);
  }
  assert.fail(`timed out waiting for ${what}`);
};

/** The per-request timing lines in the log. */
const timings = (logs) => logs.filter((line) => line.includes('turn timing'));

const controlSays = (fetch) => fetch.calls
  .filter((call) => call.url === CONTROL_URL)
  .map((call) => ({ ...JSON.parse(call.init.body), authorization: call.init.headers.authorization }));

test('an allowed turn is dispatched once into the call\'s session as the caller\'s words, and its reply streams back as it comes', async () => {
  const { port, gateway } = await start();
  const call = openLlm(port, llmRequest(greeted(user('What is on the board?'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  const [turn] = gateway.started;
  assert.equal(turn.input.sessionId, SESSION);
  assert.equal(turn.input.agentId, 'blair');
  assert.deepEqual(turn.input.metadata, { channel: 'vapi', call: CALL_ID, senderTrust: 'user', conversation: { kind: 'direct' } });
  assert.equal(typeof turn.input.idempotencyKey, 'string');
  assert.equal(typeof turn.input.onAbsorbed, 'function', 'speech during a running turn may join it');
  assert.equal(turn.input.signal, undefined, 'a closed stream must not abort the turn');
  assert.match(turn.input.userMessage, /What is on the board\?$/);

  await gateway.speak(turn, 'Two cards are open. ');
  await until(() => call.text() === 'Two cards are open.', 'the first sentence');
  await gateway.speak(turn, 'Both wait on you.');
  await gateway.finish(turn, 'Two cards are open. Both wait on you.', { streamed: true });
  const done = await call.done;
  assert.equal(done.status, 200);
  assert.equal(spokenText(done.text), 'Two cards are open. Both wait on you.');
  assert.match(done.text, /data: \[DONE\]\n\n$/);
  assert.equal(gateway.dispatched.length, 1);
});

test('the call\'s first turn carries the phone-call note with the greeting, never the caller\'s whole number; later turns are just the words', async () => {
  const { port, gateway } = await start({ agent: { firstMessage: "Hi Dylan, it's Blair." }, gateway: scriptedGateway({ autoReply: 'Sure.' }) });
  await postLlm(port, llmRequest(greeted(user('Plan the week with me.'))));
  await postLlm(port, llmRequest(greeted(user('Plan the week with me.'), said('Sure.'), user('Start with Monday.'))));
  const [first, second] = gateway.dispatched.map((input) => input.userMessage);
  assert.match(first, /phone call/i);
  assert.match(first, /Hi Dylan, it's Blair\./);
  assert.match(first, /0100/);
  assert.ok(!first.includes(CALLER), 'the whole number stays out of the session');
  assert.match(first, /Plan the week with me\.$/);
  assert.equal(second, 'Start with Monday.');
});

test('a redelivered request never runs a second turn: a live repeat takes over the stream, a finished one gets that turn\'s reply', async () => {
  const { port, gateway } = await start();
  const body = llmRequest(greeted(user('Is the release out?')));
  const first = openLlm(port, body);
  await until(() => gateway.started.length === 1, 'the dispatch');
  const second = openLlm(port, body);
  await until(() => gateway.dispatched.length === 2, 'the repeat');
  assert.equal(gateway.started.length, 1);
  assert.equal(gateway.dispatched[1].idempotencyKey, gateway.dispatched[0].idempotencyKey);
  await gateway.finish(gateway.started[0], 'Not yet.');
  assert.equal(spokenText((await second.done).text), 'Not yet.');
  assert.equal(spokenText((await first.done).text), '', 'the older stream is ended, not left hanging');

  const third = await postLlm(port, body);
  assert.equal(spokenText(third.text), 'Not yet.');
  assert.equal(gateway.started.length, 1);
});

test('each new caller turn gets its own key', async () => {
  const { port, gateway } = await start({ gateway: scriptedGateway({ autoReply: 'Okay.' }) });
  await postLlm(port, llmRequest(greeted(user('One.'))));
  await postLlm(port, llmRequest(greeted(user('One.'), said('Okay.'), user('Two.'))));
  await postLlm(port, llmRequest(greeted(user('One.'), said('Okay.'), user('Two.'), said('Okay.'), user('Two.'))));
  const keys = new Set(gateway.dispatched.map((input) => input.idempotencyKey));
  assert.equal(keys.size, 3, 'the same words said again later are a new turn');
});

test('a caller message that grows after its turn went out sends only what it gained', async () => {
  const { port, gateway } = await start({ gateway: scriptedGateway({ autoReply: 'Okay.' }) });
  await postLlm(port, llmRequest(greeted(user('Move the card'))));
  await postLlm(port, llmRequest(greeted(user('Move the card to Done.'))));
  assert.equal(gateway.started.length, 2);
  assert.equal(gateway.dispatched[1].userMessage, 'to Done.');
  assert.notEqual(gateway.dispatched[1].idempotencyKey, gateway.dispatched[0].idempotencyKey);
});

test('with a passcode, the keypad entry never reaches the agent', async () => {
  const { port, gateway } = await start({ agent: { passcode: true }, secrets: { passcode: '2468' }, gateway: scriptedGateway({ autoReply: 'Hello.' }) });
  const entered = fixture('llm-request');
  await postLlm(port, entered);
  assert.equal(gateway.dispatched.length, 0);
  await postLlm(port, { ...entered, messages: [...entered.messages, said("Thanks, you're through."), user('Hello there.')] });
  assert.equal(gateway.dispatched.length, 1);
  assert.doesNotMatch(gateway.dispatched[0].userMessage, /Keypad|2468/);
  assert.match(gateway.dispatched[0].userMessage, /Hello there\.$/);
});

test('markdown in the reply is spoken as plain sentences', async () => {
  const { port, gateway } = await start();
  const call = openLlm(port, llmRequest(greeted(user('Where is it?'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  await gateway.finish(gateway.started[0], '**Merged.** The PR is at https://github.com/example/repo/pull/1.\n```sh\ngit pull\n```');
  assert.equal(spokenText((await call.done).text), `Merged. The PR is at ${LINK}. ${CODE_NOTE}`);
});

test('a request that waits on the agent logs one timing line, in ms from when it came in: filler, first sentence, done and the sentence count, with no words or number', async () => {
  let clock = 10_000;
  const { port, gateway, logs } = await start({ now: () => clock, timing: { fillerAfterSeconds: 0.2, handOffAfterSeconds: 5 } });
  const call = openLlm(port, llmRequest(greeted(user('What is on the board?'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  clock = 10_400;
  await until(() => call.text() === FILLER, 'the filler');
  clock = 11_850;
  const [turn] = gateway.started;
  await gateway.speak(turn, 'Two cards are open. ');
  await until(() => call.text() === `${FILLER} Two cards are open.`, 'the first sentence');
  clock = 12_300;
  await gateway.speak(turn, 'Both wait on you.');
  clock = 13_210;
  await gateway.finish(turn, '', { streamed: true });
  assert.equal(spokenText((await call.done).text), `${FILLER} Two cards are open. Both wait on you.`);
  assert.deepEqual(timings(logs), [`vapi: call ${CALL_ID} to blair, turn timing: filler at 400 ms, first sentence at 1850 ms, done at 3210 ms, 2 sentences.`]);
  const logged = logs.join('\n');
  for (const words of ['board', 'cards', 'wait on you', CALLER, CALLER.slice(1)]) assert.ok(!logged.includes(words), `the log carries "${words}"`);
});

test('the timing line says how a request ended before its turn did: handed off, or closed by Vapi when the caller talked over it', async () => {
  let clock = 0;
  const slow = await start({ now: () => clock, timing: { fillerAfterSeconds: 0, handOffAfterSeconds: 0.1 } });
  const waiting = openLlm(slow.port, { ...llmRequest(greeted(user('Check every open PR.'))), stream: false });
  await until(() => slow.gateway.started.length === 1, 'the dispatch');
  clock = 8_000;
  await waiting.done;
  assert.deepEqual(timings(slow.logs), [`vapi: call ${CALL_ID} to blair, turn timing: handed off at 8000 ms, 0 sentences, not streamed.`]);

  const talked = await start({ now: () => clock });
  clock = 20_000;
  const call = openLlm(talked.port, llmRequest(greeted(user('Read me the list.'))));
  await until(() => talked.gateway.started.length === 1, 'the dispatch');
  clock = 20_900;
  await talked.gateway.speak(talked.gateway.started[0], 'First item. ');
  await until(() => call.text() === 'First item.', 'the first item');
  clock = 21_300;
  call.close();
  await until(() => timings(talked.logs).length === 1, 'the timing line');
  assert.deepEqual(timings(talked.logs), [`vapi: call ${CALL_ID} to blair, turn timing: first sentence at 900 ms, closed by Vapi at 1300 ms, 1 sentence.`]);
});

test('a request a newer one takes over logs that, and a stop or a request with no new words logs no timing line', async () => {
  let clock = 0;
  const { port, gateway, logs } = await start({ now: () => clock });
  const call = openLlm(port, llmRequest(greeted(user('Clean up the board.'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  clock = 2_500;
  const stop = await postLlm(port, llmRequest(greeted(user('Clean up the board.'), user('Stop.'))));
  assert.equal(spokenText(stop.text), STOPPED);
  await call.done;
  const empty = await postLlm(port, llmRequest([said('Hi.')]));
  assert.equal(spokenText(empty.text), '');
  assert.deepEqual(timings(logs), [`vapi: call ${CALL_ID} to blair, turn timing: replaced by a newer request at 2500 ms, 0 sentences.`]);
});

test('the filler goes out with a flush right behind it, so Vapi speaks it at once instead of holding it for more text', async () => {
  const { port, gateway } = await start({ quietMs: 5_000, timing: { fillerAfterSeconds: 0.05, handOffAfterSeconds: 5 } });
  const call = openLlm(port, llmRequest(greeted(user('What is on the board?'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  await until(() => pieces(call.raw()).includes(FLUSH), 'the flush');
  assert.deepEqual(pieces(call.raw()), [FILLER, FLUSH]);
  await gateway.finish(gateway.started[0], 'Two cards are open.');
  const done = await call.done;
  assert.deepEqual(pieces(done.text), [FILLER, FLUSH, ' Two cards are open.']);
  assert.equal(spokenText(done.text), `${FILLER} Two cards are open.`);
});

/** The agent starts a tool on the call's session, as core announces it before the tool runs. */
const toolCalled = (gateway, toolName, input = {}, sessionId = SESSION) => gateway.bus.emit({ type: 'tool.called', sessionId, call: { id: `call-${toolName}`, toolName, input } });

test('a tool the agent starts before saying anything is announced at once, in words that say what is starting, with a flush', async () => {
  let clock = 0;
  const { port, gateway, logs } = await start({ now: () => clock, quietMs: 5_000, timing: { fillerAfterSeconds: 3, handOffAfterSeconds: 5 } });
  const call = openLlm(port, llmRequest(greeted(user('When is my flight?'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  clock = 600;
  await toolCalled(gateway, 'memory.recall', { query: 'flight' });
  await until(() => pieces(call.raw()).includes(FLUSH), 'the flush');
  assert.deepEqual(pieces(call.raw()), [CHECKING_NOTES, FLUSH], 'long before the timer, and flushed so Vapi speaks it now');
  clock = 1_900;
  await gateway.finish(gateway.started[0], 'Your flight is at six.');
  const done = await call.done;
  assert.equal(spokenText(done.text), `${CHECKING_NOTES} Your flight is at six.`);
  assert.deepEqual(timings(logs), [`vapi: call ${CALL_ID} to blair, turn timing: filler at 600 ms, first sentence at 1900 ms, done at 1900 ms, 1 sentence.`]);
});

test('one filler per request: a second tool, and the silence timer after it, add nothing', async () => {
  const { port, gateway } = await start({ quietMs: 5_000, timing: { fillerAfterSeconds: 0.1, handOffAfterSeconds: 5 } });
  const call = openLlm(port, llmRequest(greeted(user('What is the weather in Boston?'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  await toolCalled(gateway, 'web.search', { query: 'weather Boston' });
  await toolCalled(gateway, 'memory.recall', { query: 'Boston' });
  await tick(250);
  assert.deepEqual(pieces(call.raw()), [LOOKING_UP, FLUSH]);
  await gateway.finish(gateway.started[0], 'It is sunny.');
  assert.equal(spokenText((await call.done).text), `${LOOKING_UP} It is sunny.`);
});

test('no filler once the agent has said something before its tool, whole sentence or not', async () => {
  const { port, gateway } = await start({ quietMs: 5_000, timing: { fillerAfterSeconds: 0.1, handOffAfterSeconds: 5 } });
  const call = openLlm(port, llmRequest(greeted(user('When is my flight?'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  const [turn] = gateway.started;
  // A model's words before a tool call end with its response, which comes before the tool starts.
  await gateway.speak(turn, 'Let me check my notes');
  await gateway.bus.emit({ type: 'provider.response', sessionId: SESSION, parts: [{ type: 'text', text: 'Let me check my notes' }] });
  await toolCalled(gateway, 'memory.recall', { query: 'flight' });
  await tick(250);
  await gateway.finish(turn, 'Your flight is at six.');
  const spoken = spokenText((await call.done).text);
  assert.match(spoken, /^Let me check my notes\.? Your flight is at six\.$/);
  assert.ok(!spoken.includes(CHECKING_NOTES) && !spoken.includes(FILLER), spoken);
});

test('a provider that runs its own tool loop sends no response between its words and the tool: the tool still ends what was held, so it is said first and no filler goes out', async () => {
  const { port, gateway } = await start({ quietMs: 5_000, timing: { fillerAfterSeconds: 0.1, handOffAfterSeconds: 5 } });
  const call = openLlm(port, llmRequest(greeted(user('When is my flight?'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  const [turn] = gateway.started;
  await gateway.speak(turn, 'Let me check my notes');
  await toolCalled(gateway, 'memory.recall', { query: 'flight' });
  await until(() => call.text().startsWith('Let me check my notes'), 'the words before the tool');
  await gateway.speak(turn, 'Your flight is at six.');
  await tick(250);
  await gateway.finish(turn, 'Let me check my notesYour flight is at six.', { streamed: true });
  const spoken = spokenText((await call.done).text);
  assert.match(spoken, /^Let me check my notes\.? Your flight is at six\.$/);
  assert.ok(!spoken.includes(CHECKING_NOTES) && !spoken.includes(FILLER), spoken);
});

test('no tool filler with fillerAfterSeconds 0, on an answer that does not stream, or before the agent hangs up', async () => {
  const off = await start({ quietMs: 5_000, timing: { fillerAfterSeconds: 0, handOffAfterSeconds: 5 } });
  const quiet = openLlm(off.port, llmRequest(greeted(user('When is my flight?'))));
  await until(() => off.gateway.started.length === 1, 'the dispatch');
  await toolCalled(off.gateway, 'memory.recall');
  await tick(50);
  assert.deepEqual(pieces(quiet.raw()), []);
  await off.gateway.finish(off.gateway.started[0], 'At six.');
  assert.equal(spokenText((await quiet.done).text), 'At six.');

  const whole = await start({ quietMs: 5_000, timing: { fillerAfterSeconds: 3, handOffAfterSeconds: 5 } });
  const unstreamed = openLlm(whole.port, { ...llmRequest(greeted(user('When is my flight?'))), stream: false });
  await until(() => whole.gateway.started.length === 1, 'the dispatch');
  await toolCalled(whole.gateway, 'memory.recall');
  await whole.gateway.finish(whole.gateway.started[0], 'At six.');
  assert.equal(JSON.parse((await unstreamed.done).text).choices[0].message.content, 'At six.');

  const bye = await start({ quietMs: 5_000, timing: { fillerAfterSeconds: 3, handOffAfterSeconds: 5 } });
  const leaving = openLlm(bye.port, llmRequest(greeted(user('That is all, bye.'))));
  await until(() => bye.gateway.started.length === 1, 'the dispatch');
  await toolCalled(bye.gateway, 'call.hangup', { goodbye: 'Bye.' });
  await tick(50);
  assert.deepEqual(pieces(leaving.raw()), []);
  await bye.gateway.finish(bye.gateway.started[0], '');
  assert.equal(spokenText((await leaving.done).text), '');
});

test('a tool in another session, as a background task runs it, leaves the wait to the silence timer and its plain filler', async () => {
  const { port, gateway } = await start({ quietMs: 5_000, timing: { fillerAfterSeconds: 0.1, handOffAfterSeconds: 5 } });
  const call = openLlm(port, llmRequest(greeted(user('Check every open PR.'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  await toolCalled(gateway, 'web.search', { query: 'open PRs' }, 'task:blair:1');
  await until(() => call.text() === FILLER, 'the timer\'s filler');
  assert.deepEqual(pieces(call.raw()), [FILLER, FLUSH]);
  await gateway.finish(gateway.started[0], 'Three are open.');
  assert.equal(spokenText((await call.done).text), `${FILLER} Three are open.`);
});

test('when the agent goes quiet after a sentence, as it does while a tool runs, a flush follows it once; sentences that keep coming get none between them', async () => {
  const { port, gateway } = await start({ quietMs: 100, timing: { fillerAfterSeconds: 0, handOffAfterSeconds: 5 } });
  const call = openLlm(port, llmRequest(greeted(user('Check the board.'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  const [turn] = gateway.started;
  await gateway.speak(turn, 'Let me check. ');
  await until(() => pieces(call.raw()).includes(FLUSH), 'the flush after the quiet');
  await tick(250);
  assert.deepEqual(pieces(call.raw()), ['Let me check.', FLUSH], 'one flush, not one per quiet spell');
  await gateway.speak(turn, 'Two cards are open. Both wait on you. ');
  await gateway.finish(turn, '', { streamed: true });
  const done = await call.done;
  assert.deepEqual(pieces(done.text), ['Let me check.', FLUSH, ' Two cards are open.', ' Both wait on you.']);
});

test('with Vapi\'s chunking turned off in the voice config, which would speak the token, no flush is sent', async () => {
  const voice = { provider: '11labs', voiceId: 'voice-id', chunkPlan: { enabled: false } };
  const { port, gateway } = await start({ agent: { voice }, quietMs: 20, timing: { fillerAfterSeconds: 0.05, handOffAfterSeconds: 5 } });
  const call = openLlm(port, llmRequest(greeted(user('Check the board.'))));
  await until(() => call.text() === FILLER, 'the filler');
  const [turn] = gateway.started;
  await gateway.speak(turn, 'Still looking. ');
  await tick(100);
  await gateway.finish(turn, '', { streamed: true });
  assert.deepEqual(pieces((await call.done).text), [FILLER, ' Still looking.']);
});

test('an answer that does not stream carries no flush', async () => {
  const { port, gateway } = await start({ quietMs: 20, timing: { fillerAfterSeconds: 0.05, handOffAfterSeconds: 5 } });
  const call = openLlm(port, { ...llmRequest(greeted(user('Check the board.'))), stream: false });
  await until(() => gateway.started.length === 1, 'the dispatch');
  const [turn] = gateway.started;
  await gateway.speak(turn, 'Let me check. ');
  await tick(100);
  await gateway.finish(turn, 'Two cards are open.');
  const done = await call.done;
  assert.equal(JSON.parse(done.text).choices[0].message.content, 'Let me check. Two cards are open.');
});

test('a slow turn gets a filler, then hands off; what it says after that is spoken through the control URL when it ends', async () => {
  const { port, gateway, fetch } = await start({ timing: { fillerAfterSeconds: 0.05, handOffAfterSeconds: 0.2 } });
  const call = openLlm(port, llmRequest(greeted(user('Check every open PR.'))));
  await until(() => call.text() === FILLER, 'the filler');
  const handedOff = await call.done;
  assert.equal(spokenText(handedOff.text), `${FILLER} ${HANDOFF}`);
  assert.match(handedOff.text, /data: \[DONE\]\n\n$/);
  assert.equal(controlSays(fetch).length, 0);

  const [turn] = gateway.started;
  await gateway.finish(turn, 'All **three** are green.');
  await until(() => controlSays(fetch).length === 1, 'the control say');
  const [say] = controlSays(fetch);
  assert.equal(say.type, 'say');
  assert.equal(say.content, 'All three are green.');
  assert.notEqual(say.endCallAfterSpoken, true);
  assert.equal(say.interruptionsEnabled, true, 'the caller can talk over it, as over a streamed answer');
  assert.equal(say.authorization, `Bearer ${SECRETS.publicKey}`);
});

test('words the control URL could not say are said at the caller\'s next request, before its answer', async () => {
  const fetch = fakeFetch((url) => (url === CONTROL_URL ? { status: 500 } : { status: 200 }));
  const { port, gateway, logs } = await start({ timing: { fillerAfterSeconds: 0, handOffAfterSeconds: 0.1 }, fetch });
  const asked = user('Check every open PR.');
  assert.equal(spokenText((await openLlm(port, llmRequest(greeted(asked))).done).text), HANDOFF);
  await gateway.finish(gateway.started[0], 'All three are green.');
  await until(() => logs.some((line) => line.includes('could not say')), 'the failed control say');
  assert.equal(controlSays(fetch).length, 1);
  const next = openLlm(port, llmRequest(greeted(asked, said(HANDOFF), user('Anything else?'))));
  await until(() => gateway.started.length === 2, 'the next dispatch');
  await gateway.finish(gateway.started[1], 'Nothing else.');
  assert.equal(spokenText((await next.done).text), 'All three are green. Nothing else.');
});

test('words the control URL could not say are dropped if the caller stopped meanwhile', async () => {
  let answer;
  const fetch = fakeFetch((url) => (url === CONTROL_URL ? new Promise((resolve) => { answer = resolve; }) : { status: 200 }));
  const { port, gateway } = await start({ timing: { fillerAfterSeconds: 0, handOffAfterSeconds: 0.1 }, fetch });
  const asked = user('Check every open PR.');
  await openLlm(port, llmRequest(greeted(asked))).done;
  await gateway.finish(gateway.started[0], 'All three are green.');
  await until(() => answer !== undefined, 'the control say');
  await postLlm(port, llmRequest(greeted(asked, said(HANDOFF), user('stop'))));
  answer({ status: 500 });
  await tick(10);
  const next = openLlm(port, llmRequest(greeted(asked, said(HANDOFF), user('stop'), said(NOTHING_TO_STOP), user('What now?'))));
  await until(() => gateway.started.length === 2, 'the next dispatch');
  await gateway.finish(gateway.started[1], 'Ready.');
  assert.equal(spokenText((await next.done).text), 'Ready.');
});

test('words for the control URL go one request at a time: words owed while one is out are said after it', async () => {
  const answers = [];
  const fetch = fakeFetch((url) => (url === CONTROL_URL ? new Promise((resolve) => answers.push(resolve)) : { status: 200 }));
  const { port, gateway } = await start({ timing: { fillerAfterSeconds: 0, handOffAfterSeconds: 0.1 }, fetch });
  await openLlm(port, llmRequest(greeted(user('Check every open PR.')))).done;
  await gateway.finish(gateway.started[0], 'All three are green.');
  await until(() => answers.length === 1, 'the first control say');
  // A background task's result ends while that say is still out.
  await gateway.speak(SESSION, 'The audit is done.');
  await gateway.bus.emit({ type: 'session.completed', sessionId: SESSION });
  await tick(20);
  assert.deepEqual(controlSays(fetch).map((say) => say.content), ['All three are green.'], 'the second waits for the first');
  answers[0]({ status: 200 });
  await until(() => answers.length === 2, 'the second control say');
  answers[1]({ status: 200 });
  assert.deepEqual(controlSays(fetch).map((say) => say.content), ['All three are green.', 'The audit is done.']);
});

test('when a control say fails, the caller hears it at their next request, and a task result that waited behind it goes to the agent with that turn', async () => {
  const answers = [];
  const fetch = fakeFetch((url) => (url === CONTROL_URL ? new Promise((resolve) => answers.push(resolve)) : { status: 200 }));
  const { port, gateway } = await start({ timing: { fillerAfterSeconds: 0, handOffAfterSeconds: 0.1 }, fetch });
  const asked = user('Check every open PR.');
  await openLlm(port, llmRequest(greeted(asked))).done;
  await gateway.finish(gateway.started[0], 'All three are green.');
  await until(() => answers.length === 1, 'the first control say');
  await gateway.speak(SESSION, 'The audit is done.');
  await gateway.bus.emit({ type: 'session.completed', sessionId: SESSION });
  await tick(20);
  answers[0]({ status: 500 });
  await tick(20);
  assert.equal(controlSays(fetch).length, 1, 'nothing is said out of order after a failure');
  const next = openLlm(port, llmRequest(greeted(asked, said(HANDOFF), user('Anything else?'))));
  await until(() => gateway.started.length === 2, 'the next dispatch');
  assert.equal(gateway.dispatched.at(-1).userMessage, `${NEWS_NOTE}\n\nAnything else?`);
  await gateway.finish(gateway.started[1], 'Nothing else. The audit is done.');
  assert.equal(spokenText((await next.done).text), 'All three are green. Nothing else. The audit is done.');
});

test('text from the agent keeps the stream open past the handoff time', async () => {
  const { port, gateway } = await start({ timing: { fillerAfterSeconds: 0.05, handOffAfterSeconds: 0.3 } });
  const call = openLlm(port, llmRequest(greeted(user('Walk me through it.'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  const [turn] = gateway.started;
  for (let step = 1; step <= 4; step += 1) {
    await gateway.speak(turn, `Step ${step}. `);
    await tick(60);
  }
  await gateway.finish(turn, '', { streamed: true });
  assert.equal(spokenText((await call.done).text), 'Step 1. Step 2. Step 3. Step 4.');
});

test('a request that does not stream still hands off on time: text it can only buffer does not hold the deadline', async () => {
  const { port, gateway, fetch } = await start({ timing: { fillerAfterSeconds: 0, handOffAfterSeconds: 0.15 } });
  const call = openLlm(port, { ...llmRequest(greeted(user('Walk me through it.'))), stream: false });
  await until(() => gateway.started.length === 1, 'the dispatch');
  const [turn] = gateway.started;
  let answered;
  call.done.then((done) => {
    answered = done;
  });
  for (let step = 1; step <= 6 && answered === undefined; step += 1) {
    await gateway.speak(turn, `Step ${step}. `);
    await tick(60);
  }
  assert.ok(answered, 'answered before the turn ended');
  const { content } = JSON.parse(answered.text).choices[0].message;
  assert.match(content, /^Step 1\. Step 2\./);
  assert.ok(content.endsWith(HANDOFF), content);
  await gateway.speak(turn, 'Last step. ');
  await gateway.finish(turn, '', { streamed: true });
  await until(() => controlSays(fetch).length === 1, 'the rest through the control URL');
  assert.equal(controlSays(fetch)[0].content, 'Last step.');
});

test('a caller talking over the reply closes the stream without stopping the turn, and the rest of that turn is not said later', async () => {
  const { port, gateway, fetch } = await start();
  const call = openLlm(port, llmRequest(greeted(user('Read me the list.'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  const [turn] = gateway.started;
  await gateway.speak(turn, 'First item. ');
  await until(() => call.text() === 'First item.', 'the first item');
  call.close();
  await call.done;
  await tick(20);
  await gateway.speak(turn, 'Second item. ');
  await gateway.finish(turn, '', { streamed: true });
  await tick(20);
  assert.equal(gateway.aborted.length, 0);
  assert.equal(controlSays(fetch).length, 0);
});

test('a spoken stop aborts the call\'s turn and tasks, is not dispatched, and what the turn had left is never said', async () => {
  const { port, gateway, fetch } = await start();
  const call = openLlm(port, llmRequest(greeted(user('Clean up the board.'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  const stop = await postLlm(port, llmRequest(greeted(user('Clean up the board.'), user('Stop.'))));
  assert.equal(spokenText(stop.text), STOPPED);
  assert.deepEqual(gateway.aborted.map((entry) => entry.sessionId), [SESSION]);
  assert.deepEqual(gateway.stoppedTasks.map((entry) => entry.sessionId), [SESSION]);
  assert.equal(gateway.dispatched.length, 1);
  await call.done;
  await gateway.speak(gateway.started[0], 'Moved two cards. ');
  await gateway.fail(gateway.started[0], 'Stopped by the caller.');
  await tick(20);
  assert.equal(controlSays(fetch).length, 0);
});

test('a turn that fails after its handoff is apologized for through the control URL, and the failure is logged', async () => {
  const { port, gateway, fetch, logs } = await start({ timing: { fillerAfterSeconds: 0, handOffAfterSeconds: 0.1 } });
  const call = openLlm(port, llmRequest(greeted(user('Deploy the fix.'))));
  assert.equal(spokenText((await call.done).text), HANDOFF);
  await gateway.fail(gateway.started[0], 'The provider is overloaded.');
  await until(() => controlSays(fetch).length === 1, 'the apology');
  assert.equal(controlSays(fetch)[0].content, TURN_FAILED);
  assert.ok(logs.some((line) => line.includes(`a turn on call ${CALL_ID} to blair failed: The provider is overloaded.`)), logs.join('\n'));
});

test('a turn stopped after its handoff gets no apology', async () => {
  const { port, gateway, fetch } = await start({ timing: { fillerAfterSeconds: 0, handOffAfterSeconds: 0.1 } });
  const call = openLlm(port, llmRequest(greeted(user('Deploy the fix.'))));
  await call.done;
  const stop = await postLlm(port, llmRequest(greeted(user('Deploy the fix.'), said(HANDOFF), user('stop'))));
  assert.equal(spokenText(stop.text), STOPPED);
  await gateway.fail(gateway.started[0], 'Stopped by the caller.');
  await tick(30);
  assert.equal(controlSays(fetch).length, 0);
});

test('a stop that only stopped background tasks drops what the call says until that turn ends', async () => {
  const gateway = scriptedGateway();
  gateway.abortTurns = () => 0;
  gateway.stopTasks = (sessionId, stoppedBy) => {
    gateway.stoppedTasks.push({ sessionId, stoppedBy });
    return { open: 1, stopped: Promise.resolve(['task-1']) };
  };
  const { port, fetch } = await start({ gateway });
  const stop = await postLlm(port, llmRequest(greeted(user('Stop.'))));
  assert.equal(spokenText(stop.text), STOPPED);
  await gateway.speak(SESSION, 'The audit task was cancelled.');
  await gateway.bus.emit({ type: 'session.completed', sessionId: SESSION });
  await tick(30);
  assert.equal(controlSays(fetch).length, 0);
});

test('a stop with nothing running just says okay', async () => {
  const gateway = scriptedGateway();
  gateway.abortTurns = (sessionId, reason) => {
    gateway.aborted.push({ sessionId, reason });
    return 0;
  };
  const { port } = await start({ gateway });
  const stop = await postLlm(port, llmRequest(greeted(user('stop'))));
  assert.equal(spokenText(stop.text), NOTHING_TO_STOP);
  assert.equal(gateway.dispatched.length, 0);
});

test('a stop resent the same is a stop again, and a stop that grows into a request is dispatched', async () => {
  const gateway = scriptedGateway({ autoReply: 'Okay, explaining.' });
  gateway.abortTurns = () => 0;
  const { port } = await start({ gateway });
  assert.equal(spokenText((await postLlm(port, llmRequest(greeted(user('Stop'))))).text), NOTHING_TO_STOP);
  assert.equal(spokenText((await postLlm(port, llmRequest(greeted(user('Stop'))))).text), NOTHING_TO_STOP);
  assert.equal(gateway.dispatched.length, 0);
  const grown = await postLlm(port, llmRequest(greeted(user('Stop the deploy and explain why.'))));
  assert.equal(spokenText(grown.text), 'Okay, explaining.');
  assert.equal(gateway.dispatched.length, 1);
  assert.match(gateway.dispatched[0].userMessage, /Stop the deploy and explain why\.$/);
});

test('past the call limit, a call whose handed-off turn is still running is not forgotten', async () => {
  const gateway = scriptedGateway();
  const parsed = parseVapiConfig(baseConfig(), { blair: { ...SECRETS } });
  Object.assign(parsed.agents.get('blair'), { fillerAfterSeconds: 0, handOffAfterSeconds: 0.05 });
  const fetch = fakeFetch();
  const adapter = createVapiAdapter({ ...parsed, fetch: fetch.fetch, callLimit: 1, pauseMs: 0, speakingMs: () => 0 });
  await adapter.start(gateway);
  running.push(adapter);
  const { port } = adapter.address();
  await openLlm(port, llmRequest(greeted(user('Long job.')))).done;
  const other = llmRequest(greeted(user('Another call.')));
  other.call = { ...other.call, id: 'another-call', monitor: { controlUrl: 'https://phone.aws.vapi.ai/another-call/control' } };
  const second = openLlm(port, other);
  await until(() => gateway.started.length === 2, 'the second call\'s dispatch');
  await gateway.finish(gateway.started[0], 'The long job is done.');
  await until(() => controlSays(fetch).length === 1, 'the first call\'s result');
  assert.equal(controlSays(fetch)[0].content, 'The long job is done.');
  await gateway.finish(gateway.started[1], 'Hi.');
  await second.done;
});

test('past the call limit, calls kept while they were busy are forgotten once they settle', async () => {
  const gateway = scriptedGateway();
  const parsed = parseVapiConfig(baseConfig(), { blair: { ...SECRETS } });
  Object.assign(parsed.agents.get('blair'), { fillerAfterSeconds: 0 });
  const fetch = fakeFetch();
  const adapter = createVapiAdapter({ ...parsed, fetch: fetch.fetch, callLimit: 1, pauseMs: 0, speakingMs: () => 0 });
  await adapter.start(gateway);
  running.push(adapter);
  const { port } = adapter.address();
  const onCall = (id, words) => {
    const body = llmRequest(greeted(user(words)));
    body.call = { ...body.call, id, monitor: { controlUrl: `https://phone.aws.vapi.ai/${id}/control` } };
    return body;
  };
  const first = openLlm(port, onCall('call-a', 'First.'));
  const second = openLlm(port, onCall('call-b', 'Second.'));
  await until(() => gateway.started.length === 2, 'both dispatches');
  await gateway.finish(gateway.started[0], 'One.');
  await gateway.finish(gateway.started[1], 'Two.');
  await first.done;
  await second.done;
  const third = openLlm(port, onCall('call-c', 'Third.'));
  await until(() => gateway.started.length === 3, 'the third dispatch');
  await gateway.finish(gateway.started[2], 'Three.');
  await third.done;
  const saidOn = (id) => fetch.calls.filter((call) => call.url === `https://phone.aws.vapi.ai/${id}/control`).length;
  for (const id of ['call-a', 'call-b', 'call-c']) {
    await gateway.speak(`vapi:blair:${id}`, 'A late result.');
    await gateway.bus.emit({ type: 'session.completed', sessionId: `vapi:blair:${id}` });
  }
  await until(() => saidOn('call-c') === 1, 'the newest call\'s result');
  await tick(20);
  assert.deepEqual([saidOn('call-a'), saidOn('call-b')], [0, 0]);
});

test('an approval asked from a call is denied as undeliverable; one asked anywhere else is left alone', async () => {
  const { gateway } = await start();
  const ask = (extra) => gateway.bus.emit({ type: 'tool.approval-requested', sessionId: 's', agentId: 'blair', requestId: `r-${gateway.approvals.length}-${Math.random()}`, call: { id: 'c', toolName: 'shell.run', input: {} }, risk: 'dangerous', ...extra });
  await ask({ metadata: { channel: 'vapi', call: CALL_ID } });
  await ask({ metadata: { channel: 'slack', slackChannel: 'C1' } });
  await ask({ metadata: {}, delegatedFrom: { agentId: 'blair', sessionId: SESSION, metadata: { channel: 'vapi', call: CALL_ID } } });
  await ask({});
  assert.equal(gateway.approvals.length, 2);
  for (const decision of gateway.approvals) {
    assert.equal(decision.answer, 'deny');
    assert.equal(decision.reason, 'undeliverable');
  }
});

test('a turn the line did not start, like a background task\'s result, is said through the control URL once the line is free; a caller turn\'s words stream into its open request', async () => {
  const { port, gateway, fetch } = await start({ gateway: scriptedGateway({ autoReply: 'On it.' }) });
  await postLlm(port, llmRequest(greeted(user('Run the audit in the background.'))));
  await gateway.speak(SESSION, 'The audit finished with no findings.');
  await gateway.bus.emit({ type: 'session.completed', sessionId: SESSION });
  await until(() => controlSays(fetch).length === 1, 'the control say');
  assert.equal(controlSays(fetch)[0].content, 'The audit finished with no findings.');

  const slow = scriptedGateway();
  const second = await start({ gateway: slow });
  const call = openLlm(second.port, llmRequest(greeted(user('Anything else?'))));
  await until(() => slow.started.length === 1, 'the dispatch');
  await slow.speak(SESSION, 'Another task is done. ');
  await until(() => call.text() === 'Another task is done.', 'the streamed result');
  await slow.finish(slow.started[0], 'Nothing else.');
  assert.equal(spokenText((await call.done).text), 'Another task is done. Nothing else.');
  assert.equal(controlSays(second.fetch).length, 0);
});

test('a failed turn is answered with a short apology, and the failure is logged', async () => {
  const { port, gateway, logs } = await start();
  const call = openLlm(port, llmRequest(greeted(user('Do the thing.'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  await gateway.fail(gateway.started[0], 'The provider is overloaded.');
  assert.equal(spokenText((await call.done).text), TURN_FAILED);
  assert.ok(logs.some((line) => line.includes(`a turn on call ${CALL_ID} to blair failed: The provider is overloaded.`)), logs.join('\n'));
});

test('a redelivered request for a failed turn hears the apology: once when it repeats the live turn, again when it repeats the finished one', async () => {
  const { port, gateway, fetch, logs } = await start({ timing: { fillerAfterSeconds: 0, handOffAfterSeconds: 0.1 } });
  const body = llmRequest(greeted(user('Deploy the fix.')));
  const failures = () => logs.filter((line) => line.includes(`a turn on call ${CALL_ID} to blair failed`)).length;
  assert.equal(spokenText((await openLlm(port, body).done).text), HANDOFF);
  const live = openLlm(port, body);
  await until(() => gateway.dispatched.length === 2, 'the live repeat');
  await gateway.fail(gateway.started[0], 'The provider is overloaded.');
  assert.equal(spokenText((await live.done).text), TURN_FAILED, 'the handed-off request and its live repeat share one outcome');
  assert.equal(controlSays(fetch).length, 0);
  assert.equal(failures(), 1);

  const finished = await postLlm(port, body);
  assert.equal(spokenText(finished.text), TURN_FAILED, 'the earlier answer may never have reached Vapi');
  assert.equal(gateway.started.length, 1);
  assert.equal(failures(), 1, 'a repeat reads the failure, it does not fail again');
});

test('a caller who talks while a handed-off turn runs joins it, and when it fails hears one apology and the log has one line', async () => {
  const gateway = scriptedGateway({ merge: true });
  const { port, fetch, logs } = await start({ gateway, timing: { fillerAfterSeconds: 0, handOffAfterSeconds: 0.1 } });
  const asked = user('Deploy the fix.');
  assert.equal(spokenText((await openLlm(port, llmRequest(greeted(asked))).done).text), HANDOFF);
  const more = openLlm(port, llmRequest(greeted(asked, said(HANDOFF), user('And tell Quinn.'))));
  await until(() => gateway.dispatched.length === 2, 'the second dispatch');
  assert.equal(gateway.started.length, 1, 'the caller\'s words joined the running turn');
  await gateway.fail(gateway.started[0], 'The provider is overloaded.');
  const answer = spokenText((await more.done).text);
  await tick(30);
  const heard = [answer, ...controlSays(fetch).map((say) => say.content)].join(' ');
  assert.equal(heard.split(TURN_FAILED).length - 1, 1, heard);
  assert.equal(logs.filter((line) => line.includes(`a turn on call ${CALL_ID} to blair failed`)).length, 1, logs.join('\n'));
});

test('a turn the host refuses because it is stopping says so, restarting or shutting down, and logs no failure', async () => {
  for (const [restarting, words] of [[true, RESTARTING], [false, SHUTTING_DOWN]]) {
    const gateway = scriptedGateway();
    gateway.dispatch = async () => {
      const error = new Error('The gateway is stopping and no longer accepts new work.');
      error.name = 'GatewayStoppingError';
      error.restarting = restarting;
      throw error;
    };
    const { port, logs } = await start({ gateway });
    const answer = await postLlm(port, llmRequest(greeted(user('Are you there?'))));
    assert.equal(spokenText(answer.text), words);
    assert.ok(!logs.some((line) => line.includes('failed')), logs.join('\n'));
  }
});

test('a turn with no new words from the caller dispatches nothing', async () => {
  const { port, gateway } = await start();
  const response = await postLlm(port, llmRequest([said('Hi.')]));
  assert.equal(response.status, 200);
  assert.equal(spokenText(response.text), '');
  assert.equal(gateway.dispatched.length, 0);
});

test('stop ends open streams and unsubscribes from the bus', async () => {
  const { adapter, port, gateway } = await start();
  const call = openLlm(port, llmRequest(greeted(user('Long one.'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  await adapter.stop();
  running.splice(running.indexOf(adapter), 1);
  await call.done;
  await gateway.bus.emit({ type: 'tool.approval-requested', sessionId: 's', agentId: 'blair', requestId: 'late', call: { id: 'c', toolName: 'x', input: {} }, risk: 'safe', metadata: { channel: 'vapi' } });
  assert.equal(gateway.approvals.length, 0);
});
