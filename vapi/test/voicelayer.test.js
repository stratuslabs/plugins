import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createVapiAdapter } from '../lib/adapter.js';
import { parseVapiConfig } from '../lib/config.js';
import { CHECKING_NOTES } from '../lib/fillers.js';
import { FILLER, HANDOFF, HANDOFF_TAIL } from '../lib/line.js';
import { FLUSH } from '../lib/speech.js';
import { baseConfig, CALL_ID, fakeFetch, fixture, openLlm, pieces, scriptedGateway, SECRETS, spokenText, tick } from './helpers.js';

/**
 * The voice layer on a call: a fast model's line in place of the fixed
 * filler and handoff line, never in place of the agent's answer, and the
 * fixed lines whenever the model is slow, failing or not needed.
 */

const SESSION = `vapi:blair:${CALL_ID}`;
const VOICE_URL = 'https://llm.example.com/v1/chat/completions';
const VOICE_KEY = 'test-voice-key-blair';
const OPENING = 'Sure, let me look at the board.';
const PROGRESS = "I'm still going through my notes.";

const running = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((adapter) => adapter.stop()));
});

/**
 * A fetch where the voice model answers from `voice(moment, body, init)`
 * (a string is the line; a promise waits) and the control URL says ok.
 */
const voiceFetch = (voice = () => OPENING) => fakeFetch(async (url, init) => {
  if (url !== VOICE_URL) return { status: 200, body: { status: 'ok' } };
  const body = JSON.parse(init.body);
  const moment = /taking a while/.test(body.messages.at(-1).content) ? 'handoff' : 'opening';
  const answer = await voice(moment, body, init);
  return typeof answer === 'string' ? { status: 200, body: { choices: [{ message: { role: 'assistant', content: answer } }] } } : answer;
});

const start = async ({ timing = {}, voiceLayer = { url: VOICE_URL, model: 'fast-1' }, agent = {}, secrets = {}, fetch = voiceFetch(), gateway = scriptedGateway(), quietMs = 5_000 } = {}) => {
  const parsed = parseVapiConfig(baseConfig({ ...agent, ...(voiceLayer ? { voiceLayer } : {}) }), { blair: { ...SECRETS, voiceKey: VOICE_KEY, ...secrets } });
  Object.assign(parsed.agents.get('blair'), timing);
  const logs = [];
  const adapter = createVapiAdapter({ ...parsed, log: (line) => logs.push(line), warn: (line) => logs.push(line), fetch: fetch.fetch, quietMs });
  await adapter.start(gateway);
  running.push(adapter);
  return { adapter, port: adapter.address().port, gateway, fetch, logs };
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

const voiceCalls = (fetch) => fetch.calls.filter((call) => call.url === VOICE_URL);
const toolCalled = (gateway, toolName, input = {}) => gateway.bus.emit({ type: 'tool.called', sessionId: SESSION, call: { id: `call-${toolName}`, toolName, input } });

test('with a voice layer, the silence filler is the voice model\'s line, flushed, and the agent\'s own words still give the answer', async () => {
  const { port, gateway, fetch, logs } = await start({ timing: { fillerAfterSeconds: 0.1, handOffAfterSeconds: 5 } });
  const call = openLlm(port, llmRequest(greeted(user('What is on the board?'))));
  await until(() => call.text() === OPENING, 'the voice line');
  assert.deepEqual(pieces(call.raw()), [OPENING, FLUSH]);
  await gateway.finish(gateway.started[0], 'Two cards are open.');
  assert.equal(spokenText((await call.done).text), `${OPENING} Two cards are open.`);
  const asked = voiceCalls(fetch);
  assert.equal(asked.length, 1, 'one line asked for this wait');
  assert.equal(asked[0].init.headers.authorization, `Bearer ${VOICE_KEY}`);
  const prompt = JSON.parse(asked[0].init.body).messages.at(-1).content;
  assert.match(prompt, /Caller: What is on the board\?/);
  assert.ok(!prompt.includes('A phone call'), 'the plugin\'s call note is for the agent, not the voice model');
  assert.ok(logs.some((line) => /voice filler at \d+ ms/.test(line)), logs.join('\n'));
  assert.ok(logs.every((line) => !line.includes(VOICE_KEY)));
});

test('the voice model never sees the keypad code: only turns after the passcode gate go to it', async () => {
  const { port, gateway, fetch } = await start({ agent: { passcode: true, firstMessage: 'Hi, it is Blair.' }, secrets: { passcode: '2468' }, timing: { fillerAfterSeconds: 0.05, handOffAfterSeconds: 5 } });
  const prompt = { role: 'assistant', content: 'Please enter your passcode, then press pound.' };
  const keypad = user("User's Keypad Entry: 2468");
  await openLlm(port, llmRequest([prompt, keypad])).done;
  const call = openLlm(port, llmRequest([prompt, keypad, { role: 'assistant', content: 'Hi, it is Blair.' }, user('What is on the board?')]));
  await until(() => call.text() === OPENING, 'the voice line');
  await gateway.finish(gateway.started[0], 'Two cards are open.');
  await call.done;
  const asked = voiceCalls(fetch).map((request) => request.init.body).join('\n');
  assert.match(asked, /What is on the board\?/);
  assert.ok(!asked.includes('2468') && !/keypad/i.test(asked), asked);
});

test('a tool the agent starts before saying anything gets the voice line at once, in place of the tool\'s fixed filler', async () => {
  const { port, gateway, fetch } = await start({ timing: { fillerAfterSeconds: 3, handOffAfterSeconds: 5 } });
  const call = openLlm(port, llmRequest(greeted(user('When is my flight?'))));
  await until(() => gateway.started.length === 1 && voiceCalls(fetch).length === 1, 'the dispatch and the voice request');
  await tick(20);
  await toolCalled(gateway, 'memory.recall', { query: 'flight' });
  await until(() => call.text() === OPENING, 'the voice line');
  await gateway.finish(gateway.started[0], 'Your flight is at six.');
  assert.equal(spokenText((await call.done).text), `${OPENING} Your flight is at six.`);
});

test('a voice line that is not back in time: the fixed filler goes out, and the late line is never said', async () => {
  const slowLine = () => tick(200).then(() => OPENING);
  const silent = await start({ fetch: voiceFetch(slowLine), timing: { fillerAfterSeconds: 0.05, handOffAfterSeconds: 5 } });
  const first = openLlm(silent.port, llmRequest(greeted(user('What is on the board?'))));
  await until(() => first.text() === FILLER, 'the fixed filler');
  await tick(300);
  await silent.gateway.finish(silent.gateway.started[0], 'Two cards are open.');
  assert.equal(spokenText((await first.done).text), `${FILLER} Two cards are open.`);

  const tool = await start({ fetch: voiceFetch(slowLine), timing: { fillerAfterSeconds: 3, handOffAfterSeconds: 5 } });
  const second = openLlm(tool.port, llmRequest(greeted(user('When is my flight?'))));
  await until(() => tool.gateway.started.length === 1, 'the dispatch');
  await toolCalled(tool.gateway, 'memory.recall', { query: 'flight' });
  await until(() => second.text() === CHECKING_NOTES, 'the tool\'s fixed filler');
  await tick(300);
  await tool.gateway.finish(tool.gateway.started[0], 'Your flight is at six.');
  assert.equal(spokenText((await second.done).text), `${CHECKING_NOTES} Your flight is at six.`);
});

test('a failing voice model: the fixed lines, and one warning per call, without the key', async () => {
  const { port, gateway, logs } = await start({ fetch: voiceFetch(() => ({ status: 401, body: { error: { message: 'bad key' } } })), timing: { fillerAfterSeconds: 0.05, handOffAfterSeconds: 5 } });
  const first = openLlm(port, llmRequest(greeted(user('What is on the board?'))));
  await until(() => first.text() === FILLER, 'the fixed filler');
  await gateway.finish(gateway.started[0], 'Two cards are open.');
  await first.done;
  const second = openLlm(port, llmRequest(greeted(user('What is on the board?'), { role: 'assistant', content: 'Two cards are open.' }, user('Which wait on me?'))));
  await until(() => second.text() === FILLER, 'the fixed filler again');
  await gateway.finish(gateway.started[1], 'Both.');
  await second.done;
  const warnings = logs.filter((line) => line.includes('voice layer'));
  assert.equal(warnings.length, 1, logs.join('\n'));
  assert.match(warnings[0], /401/);
  assert.ok(!warnings[0].includes(VOICE_KEY));
});

test('an agent that answers before the filler: no voice line is said, its request is cut off, and nothing is warned', async () => {
  let signal;
  const hanging = (moment, body, init) => new Promise((resolve, reject) => {
    signal = init.signal;
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  const { port, gateway, logs } = await start({ fetch: voiceFetch(hanging), timing: { fillerAfterSeconds: 1, handOffAfterSeconds: 5 } });
  const call = openLlm(port, llmRequest(greeted(user('Hi Blair.'))));
  await until(() => gateway.started.length === 1 && signal !== undefined, 'the dispatch and the voice request');
  await gateway.finish(gateway.started[0], 'Hi Dylan.');
  assert.equal(spokenText((await call.done).text), 'Hi Dylan.');
  await until(() => signal.aborted, 'the voice request cut off');
  await tick(20);
  assert.deepEqual(logs.filter((line) => line.includes('voice layer')), []);
});

test('the handoff says what the agent is still doing, from the tools it started, then the fixed promise to report back', async () => {
  const lines = (moment) => (moment === 'handoff' ? PROGRESS : OPENING);
  const { port, gateway, fetch, logs } = await start({ fetch: voiceFetch(lines), timing: { fillerAfterSeconds: 0.05, handOffAfterSeconds: 0.4 } });
  const call = openLlm(port, llmRequest(greeted(user('What did we decide about Photon?'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  await toolCalled(gateway, 'memory.recall', { query: 'Photon' });
  await toolCalled(gateway, 'message.read', { source: { channel: 'slack' } });
  const done = await call.done;
  assert.equal(spokenText(done.text), `${OPENING} ${PROGRESS} ${HANDOFF_TAIL}`);
  const handoff = voiceCalls(fetch).map((asked) => JSON.parse(asked.init.body).messages.at(-1).content).find((prompt) => /taking a while/.test(prompt));
  assert.match(handoff, /checking notes, reading Slack/);
  assert.ok(logs.some((line) => line.includes('handed off')));
  await gateway.finish(gateway.started[0], 'We picked the free plan.');
});

test('a handoff with no voice line ready says the fixed one', async () => {
  const { port, gateway } = await start({ fetch: voiceFetch((moment) => (moment === 'handoff' ? { status: 500, body: {} } : OPENING)), timing: { fillerAfterSeconds: 0.05, handOffAfterSeconds: 0.3 } });
  const call = openLlm(port, llmRequest(greeted(user('What did we decide about Photon?'))));
  const done = await call.done;
  assert.equal(spokenText(done.text), `${OPENING} ${HANDOFF}`);
  await gateway.finish(gateway.started[0], 'We picked the free plan.');
});

test('without a voice layer nothing is asked of any model, and the fixed lines stay', async () => {
  const { port, gateway, fetch } = await start({ voiceLayer: null, timing: { fillerAfterSeconds: 0.05, handOffAfterSeconds: 5 } });
  const call = openLlm(port, llmRequest(greeted(user('What is on the board?'))));
  await until(() => call.text() === FILLER, 'the fixed filler');
  await gateway.finish(gateway.started[0], 'Two cards are open.');
  await call.done;
  assert.deepEqual(voiceCalls(fetch), []);
});

// On a core with the activity feed (session.activity), the words come from
// the tools themselves, and a background task the call started is heard too.

/** What a core with the activity feed sends for the call's conversation, before the call's own `tool.called`. */
const activity = (gateway, toolName, words, extra = {}) => gateway.bus.emit({ type: 'session.activity', sessionId: SESSION, agentId: 'blair', activity: words, toolName, ...extra });
/** One of the turn's own tool calls on such a core: its words, then the call. */
const fedCall = async (gateway, toolName, words, input = {}) => {
  await activity(gateway, toolName, words);
  await toolCalled(gateway, toolName, input);
};
const task = (gateway, type, taskId = 'task-1') => gateway.bus.emit({ type, sessionId: SESSION, agentId: 'blair', taskId, workerSessionId: `task:blair:${taskId}`, workerAgentId: 'blair' });
const promptOf = (asked) => JSON.parse(asked.init.body).messages.at(-1).content;
const handoffPrompt = (fetch) => voiceCalls(fetch).map(promptOf).find((prompt) => /taking a while/.test(prompt));

test('on a core with the activity feed, the handoff says what the agent is doing in the tools\' own words, never the plugin\'s name list or a call\'s input', async () => {
  const lines = (moment) => (moment === 'handoff' ? PROGRESS : OPENING);
  const { port, gateway, fetch } = await start({ fetch: voiceFetch(lines), timing: { fillerAfterSeconds: 0.05, handOffAfterSeconds: 0.4 } });
  const call = openLlm(port, llmRequest(greeted(user('What did we decide about Photon?'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  await fedCall(gateway, 'memory.recall', 'checking notes', { query: 'Photon' });
  await fedCall(gateway, 'fs.read', 'reading a file', { path: '/private/photon-notes.md' });
  // The feed sends one event for a run of the same words: the second read comes with none.
  await toolCalled(gateway, 'fs.read', { path: '/private/photon-more.md' });
  const done = await call.done;
  assert.equal(spokenText(done.text), `${OPENING} ${PROGRESS} ${HANDOFF_TAIL}`);
  const handoff = handoffPrompt(fetch);
  assert.match(handoff, /What you're doing so far: checking notes, reading a file\./);
  assert.ok(!handoff.includes('fs.read') && !handoff.includes('photon-'), handoff);
  await gateway.finish(gateway.started[0], 'We picked the free plan.');
});

test('words the feed held back, because a background task of this call just said the same, still count for the turn', async () => {
  const lines = (moment) => (moment === 'handoff' ? PROGRESS : OPENING);
  const { port, gateway, fetch } = await start({ fetch: voiceFetch(lines), timing: { fillerAfterSeconds: 0.05, handOffAfterSeconds: 0.4 } });
  const call = openLlm(port, llmRequest(greeted(user('What did we decide about Photon?'))));
  await until(() => gateway.started.length === 1, 'the dispatch');
  await activity(gateway, 'fs.read', 'reading a file', { taskId: 'task-1' });
  await toolCalled(gateway, 'fs.read', { path: '/private/photon-notes.md' });
  await call.done;
  assert.match(handoffPrompt(fetch), /What you're doing so far: reading a file\./);
  await gateway.finish(gateway.started[0], 'We picked the free plan.');
});

test('a background task the call started: the voice model hears what it is doing as background work, until the task ends', async () => {
  const { port, gateway, fetch } = await start({ timing: { fillerAfterSeconds: 0.05, handOffAfterSeconds: 5 } });
  const asked = user('Find me a flight to Denver.');
  const promised = { role: 'assistant', content: "I'm on it and I'll tell you when I have one." };
  const first = openLlm(port, llmRequest(greeted(asked)));
  await until(() => gateway.started.length === 1, 'the first dispatch');
  await fedCall(gateway, 'agent.delegate', 'handing off the work', { background: true });
  await task(gateway, 'task.started');
  await gateway.finish(gateway.started[0], promised.content);
  await first.done;
  // The task's own calls run on its worker's session; the feed tells this call.
  await activity(gateway, 'web.search', 'searching the web', { taskId: 'task-1' });
  await activity(gateway, 'web.fetch', 'reading a web page', { taskId: 'task-1' });

  const followUp = user('How is it going?');
  const second = openLlm(port, llmRequest(greeted(asked, promised, followUp)));
  await until(() => voiceCalls(fetch).length === 2, 'the second voice request');
  const during = promptOf(voiceCalls(fetch)[1]);
  assert.match(during, /Still running in the background: reading a web page\./);
  assert.ok(!during.includes('searching the web'), 'only what the task is doing now');
  await gateway.finish(gateway.started[1], 'Still looking.');
  await second.done;

  await task(gateway, 'task.completed');
  const third = openLlm(port, llmRequest(greeted(asked, promised, followUp, { role: 'assistant', content: 'Still looking.' }, user('Anything else?'))));
  await until(() => voiceCalls(fetch).length === 3, 'the third voice request');
  assert.ok(!/background/i.test(promptOf(voiceCalls(fetch)[2])), promptOf(voiceCalls(fetch)[2]));
  await gateway.finish(gateway.started[2], 'Nothing else.');
  await third.done;
});

test('a background task of another conversation is never heard on this call', async () => {
  const { port, gateway, fetch } = await start({ timing: { fillerAfterSeconds: 0.05, handOffAfterSeconds: 5 } });
  await gateway.bus.emit({ type: 'session.activity', sessionId: 'slack:blair:T1:C1:1.1', agentId: 'blair', activity: 'running a command', toolName: 'shell.run', taskId: 'task-9' });
  const call = openLlm(port, llmRequest(greeted(user('What is on the board?'))));
  await until(() => voiceCalls(fetch).length === 1, 'the voice request');
  assert.ok(!/background|running a command/.test(promptOf(voiceCalls(fetch)[0])));
  await gateway.finish(gateway.started[0], 'Two cards are open.');
  await call.done;
});

test('two background tasks doing the same thing: the feed says it once, and the work is still heard after the first task ends', async () => {
  const { port, gateway, fetch } = await start({ timing: { fillerAfterSeconds: 0.05, handOffAfterSeconds: 5 } });
  const asked = user('Find me flights to Denver and to Austin.');
  const promised = { role: 'assistant', content: "I'm on both and I'll tell you when I have them." };
  const first = openLlm(port, llmRequest(greeted(asked)));
  await until(() => gateway.started.length === 1, 'the first dispatch');
  await task(gateway, 'task.started', 'task-a');
  await task(gateway, 'task.started', 'task-b');
  await gateway.finish(gateway.started[0], promised.content);
  await first.done;
  // Task A searches; task B searches too, and the feed, which already said that, sends nothing for it.
  await activity(gateway, 'web.search', 'searching the web', { taskId: 'task-a' });
  await task(gateway, 'task.completed', 'task-a');
  const second = openLlm(port, llmRequest(greeted(asked, promised, user('How is it going?'))));
  await until(() => voiceCalls(fetch).length === 2, 'the second voice request');
  assert.match(promptOf(voiceCalls(fetch)[1]), /Still running in the background: searching the web\./);
  await gateway.finish(gateway.started[1], 'Still looking.');
  await second.done;
});

test("a task that ended takes its words with it: the next task isn't heard as doing them", async () => {
  const { port, gateway, fetch } = await start({ timing: { fillerAfterSeconds: 0.05, handOffAfterSeconds: 5 } });
  const asked = user('Find me flights to Denver, then hotels.');
  const promised = { role: 'assistant', content: "I'm on it and I'll tell you when I have them." };
  const first = openLlm(port, llmRequest(greeted(asked)));
  await until(() => gateway.started.length === 1, 'the first dispatch');
  await task(gateway, 'task.started', 'task-a');
  await gateway.finish(gateway.started[0], promised.content);
  await first.done;
  await activity(gateway, 'web.search', 'searching the web', { taskId: 'task-a' });
  await task(gateway, 'task.completed', 'task-a');
  // A new task that hasn't called anything yet.
  await task(gateway, 'task.started', 'task-b');
  const second = openLlm(port, llmRequest(greeted(asked, promised, user('How is it going?'))));
  await until(() => voiceCalls(fetch).length === 2, 'the second voice request');
  assert.doesNotMatch(promptOf(voiceCalls(fetch)[1]), /Still running in the background/);
  await gateway.finish(gateway.started[1], 'Still looking.');
  await second.done;
});
