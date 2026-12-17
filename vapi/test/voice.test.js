import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activityOf, askVoice, recentTurns, VOICE_MAX_CHARS } from '../lib/voice.js';
import { fakeFetch } from './helpers.js';

const VOICE = { url: 'https://llm.example.com/v1/chat/completions', model: 'fast-1', key: 'test-voice-key' };
const answer = (content) => ({ status: 200, body: { choices: [{ message: { role: 'assistant', content } }] } });

test('recentTurns keeps the caller\'s words and the agent\'s replies after the passcode gate, newest last, and nothing else', () => {
  const messages = [
    { role: 'system', content: 'You are Blair.' },
    { role: 'assistant', content: 'Hi, please enter your code.' },
    { role: 'user', content: "User's Keypad Entry: 1234" },
    { role: 'assistant', content: 'Hi, it is Blair.' },
    { role: 'user', content: 'What is on the board?' },
    { role: 'tool', content: 'ignored' },
    { role: 'assistant', content: [{ type: 'text', text: 'Two cards.' }] },
    { role: 'user', content: '  ' },
    { role: 'user', content: 'Which ones wait on me?' },
  ];
  assert.deepEqual(recentTurns(messages, 3), [
    { who: 'You', text: 'Hi, it is Blair.' },
    { who: 'Caller', text: 'What is on the board?' },
    { who: 'You', text: 'Two cards.' },
    { who: 'Caller', text: 'Which ones wait on me?' },
  ]);
  assert.deepEqual(recentTurns(messages, 3, 2), [
    { who: 'You', text: 'Two cards.' },
    { who: 'Caller', text: 'Which ones wait on me?' },
  ]);
});

test('activityOf says what a tool is doing in plain words, and names any other tool as it is', () => {
  assert.equal(activityOf({ toolName: 'memory.recall' }), 'checking notes');
  assert.equal(activityOf({ toolName: 'web.search' }), 'searching the web');
  assert.equal(activityOf({ toolName: 'message.read', input: { source: { channel: 'slack' } } }), 'reading Slack');
  assert.equal(activityOf({ toolName: 'message.read', input: { source: { channel: 'discord' } } }), 'reading messages');
  assert.equal(activityOf({ toolName: 'fs.read' }), 'using fs.read');
  assert.equal(activityOf({}), undefined);
});

test('askVoice asks the configured model for one line, with the key, no tools, the recent turns and what the agent is doing, and returns the line', async () => {
  const fetch = fakeFetch(() => answer('Sure, let me check the board for you.'));
  const result = await askVoice({
    fetch: fetch.fetch,
    voice: VOICE,
    moment: 'handoff',
    turns: [{ who: 'Caller', text: 'Which cards wait on me?' }],
    activity: ['checking notes', 'reading Slack'],
  });
  assert.deepEqual(result, { line: 'Sure, let me check the board for you.' });
  assert.equal(fetch.calls.length, 1);
  const [{ url, init }] = fetch.calls;
  assert.equal(url, VOICE.url);
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.authorization, 'Bearer test-voice-key');
  assert.equal(init.headers['content-type'], 'application/json');
  assert.ok(init.signal instanceof AbortSignal, 'the request can be cut off');
  const body = JSON.parse(init.body);
  assert.equal(body.model, 'fast-1');
  assert.equal(body.stream, false);
  assert.equal(typeof body.max_completion_tokens, 'number');
  assert.equal(body.tools, undefined, 'the voice layer has no tools');
  assert.equal(body.temperature, undefined, 'left to the model: some reject a low one');
  assert.equal(body.messages[0].role, 'system');
  assert.match(body.messages[0].content, /never answer/i);
  const asked = body.messages.at(-1).content;
  assert.match(asked, /Caller: Which cards wait on me\?/);
  assert.match(asked, /checking notes, reading Slack/);
});

test('askVoice sends no authorization header without a key, for a model server on this machine', async () => {
  const fetch = fakeFetch(() => answer('On it.'));
  await askVoice({ fetch: fetch.fetch, voice: { url: 'http://127.0.0.1:8080/v1/chat/completions', model: 'local' }, moment: 'opening', turns: [] });
  assert.equal(fetch.calls[0].init.headers.authorization, undefined);
});

test('askVoice reads the line as plain spoken words: quotes, markdown and spacing go, a key loses its hyphen, and a line without an ending gets a period', async () => {
  const cases = [
    ['"Sure, checking now."', 'Sure, checking now.'],
    ['Pulling up ABC-123 now.', 'Pulling up ABC 123 now.'],
    ['**Sure**, let me   look\nthat up', 'Sure, let me look that up.'],
    ['Okay! Give me a moment.', 'Okay! Give me a moment.'],
  ];
  for (const [content, line] of cases) {
    const fetch = fakeFetch(() => answer(content));
    assert.deepEqual(await askVoice({ fetch: fetch.fetch, voice: VOICE, moment: 'opening', turns: [] }), { line }, content);
  }
});

test('askVoice keeps whole sentences up to the cap and refuses a first sentence longer than it', async () => {
  const short = 'Sure thing.';
  const long = `${'word '.repeat(VOICE_MAX_CHARS / 5)}end.`;
  const kept = await askVoice({ fetch: fakeFetch(() => answer(`${short} ${long}`)).fetch, voice: VOICE, moment: 'opening', turns: [] });
  assert.deepEqual(kept, { line: short });
  const refused = await askVoice({ fetch: fakeFetch(() => answer(long)).fetch, voice: VOICE, moment: 'opening', turns: [] });
  assert.equal(refused.line, undefined);
  assert.match(refused.why, /too long/);
});

test('askVoice never throws: an error status, a broken body, an empty line or a network failure each come back as why', async () => {
  const failing = [
    [() => ({ status: 401, body: { error: { message: 'bad key' } } }), /401/],
    [() => ({ status: 200, body: { nothing: true } }), /no line/],
    [() => answer('   '), /no line/],
    [() => { throw new Error('connect ECONNREFUSED'); }, /ECONNREFUSED/],
    [() => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8080'), { code: 'ECONNREFUSED' }) }); }, /could not be reached \(fetch failed: connect ECONNREFUSED 127\.0\.0\.1:8080\)/],
  ];
  for (const [respond, why] of failing) {
    const result = await askVoice({ fetch: fakeFetch(respond).fetch, voice: VOICE, moment: 'opening', turns: [] });
    assert.equal(result.line, undefined);
    assert.match(result.why, why);
    assert.ok(!result.why.includes('test-voice-key'), 'the key never shows in a reason');
  }
});

test('askVoice gives up when the signal it is handed aborts, and when the model takes longer than timeoutMs', async () => {
  // A real request holds its socket open while it waits; this holds a timer, or an
  // unref'd timeout alone would let the test process end before it fires (Node 22).
  const hanging = async (url, init) => new Promise((resolve, reject) => {
    const held = setTimeout(() => {}, 10_000);
    init.signal.addEventListener('abort', () => {
      clearTimeout(held);
      reject(init.signal.reason);
    });
  });
  const controller = new AbortController();
  const asked = askVoice({ fetch: hanging, voice: VOICE, moment: 'opening', turns: [], signal: controller.signal });
  controller.abort();
  const aborted = await asked;
  assert.equal(aborted.line, undefined);
  assert.equal(aborted.aborted, true, 'a request cut off by its caller is not a failure to report');

  const slow = await askVoice({ fetch: hanging, voice: VOICE, moment: 'opening', turns: [], timeoutMs: 20 });
  assert.equal(slow.line, undefined);
  assert.match(slow.why, /20 ms/);
  assert.notEqual(slow.aborted, true);
});

test('a key the HTTP client refuses (a line break in it) never shows in the reason, which goes to the log', async () => {
  const key = 'sk-test-secret\nextra';
  const result = await askVoice({ fetch: globalThis.fetch, voice: { url: 'http://127.0.0.1:9/v1/chat/completions', model: 'fast-1', key }, moment: 'opening', turns: [] });
  assert.equal(result.line, undefined);
  assert.ok(!result.why.includes('sk-test-secret') && !result.why.includes('extra'), result.why);
});

test('askVoice tells the model what background work is still running, and says nothing of it when none is', async () => {
  const fetch = fakeFetch(() => answer("I'm still searching for flights."));
  await askVoice({ fetch: fetch.fetch, voice: VOICE, moment: 'opening', turns: [{ who: 'Caller', text: 'How is it going?' }], background: ['searching the web', 'reading a web page'] });
  await askVoice({ fetch: fetch.fetch, voice: VOICE, moment: 'opening', turns: [{ who: 'Caller', text: 'How is it going?' }] });
  const [withWork, without] = fetch.calls.map((call) => JSON.parse(call.init.body).messages.at(-1).content);
  assert.match(withWork, /Still running in the background: searching the web, reading a web page\./);
  assert.ok(!/background/i.test(without), without);
});
