import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { ACTIVITY_LIMIT, HAND_OFF_SCREEN, MAX_SPEECH_BYTES, MAX_UTTERANCE_BYTES, PAGER_NOTE, SPEECH_CHUNK_BYTES } from '../lib/adapter.js';
import { connectDevice, fakeGateway, fakeSpeech, newToken, sha, startPager, until } from './helpers.js';

const TURN = 'turn-0001';

/** One push-to-talk turn: start, `bytes` of audio in 40 ms frames, stop. */
const speak = (device, { turnId = TURN, agentId = 'blair', bytes = 32_000, stop = true } = {}) => {
  device.send({ type: 'listen.start', turnId, agentId });
  for (let sent = 0; sent < bytes; sent += 1280) {
    device.sendAudio(Buffer.alloc(Math.min(1280, bytes - sent), 7));
  }
  if (stop) device.send({ type: 'listen.stop', turnId });
};

test('hello is answered with welcome: protocol, the roster with themes, the default agent and the time', async (t) => {
  const gateway = fakeGateway({ agents: [{ id: 'blair', name: 'Blaír “B”', avatar: { seed: 'Blair', hue: 12, palette: ['#111111'], style: 'stratus' } }, { id: 'scout', name: 'Scout' }] });
  const pager = await startPager({ gateway });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  const welcome = await device.next('welcome');
  assert.equal(welcome.protocol, 1);
  assert.equal(welcome.activeAgentId, 'blair');
  assert.ok(!Number.isNaN(Date.parse(welcome.time)));
  assert.deepEqual(welcome.agents.map((agent) => agent.id), ['blair', 'scout']);
  assert.equal(welcome.agents[0].name, 'Blair "B"', 'names are ASCII');
  assert.deepEqual(welcome.agents[0].avatar, { seed: 'Blair', hue: 12, palette: ['#111111'], style: 'stratus' });
  assert.deepEqual(welcome.agents[1].avatar, {}, 'no theme on the roster, no bitmaps: an empty avatar');
  await device.close();
});

test('the channel carries every agent some device lists', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  assert.deepEqual(pager.agents.sort(), ['blair', 'scout']);
});

test('a voice turn: transcript, thinking, reply, speech, idle, dispatched once with the device session and key', async (t) => {
  const speech = fakeSpeech({ transcript: () => 'What’s next — on my list?', speechBytes: 40_000 });
  const pager = await startPager({ speech });
  t.after(() => pager.adapter.stop());
  pager.gateway.reply = () => '**Two things.** Send the Acme quote, then call Sam about the café.';
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device, { bytes: 32_000 });

  const transcript = await device.next('transcript');
  assert.deepEqual(transcript, { type: 'transcript', turnId: TURN, text: "What's next - on my list?" });
  assert.equal((await device.next('state')).state, 'thinking');
  const reply = await device.next('reply');
  assert.deepEqual(reply, { type: 'reply', turnId: TURN, agentId: 'blair', screen: 'Two things. Send the Acme quote, then call Sam about the cafe.' });
  assert.equal((await device.next('state')).state, 'speaking');
  const start = await device.next('speak.start');
  assert.equal(start.bytes, 40_000);
  await device.next('speak.end');
  assert.equal((await device.next('state')).state, 'idle');
  assert.equal(Buffer.concat(device.audio).length, 40_000);
  assert.equal(device.audio.length, Math.ceil(40_000 / SPEECH_CHUNK_BYTES));

  assert.equal(speech.calls.stt[0].bytes, 32_000);
  assert.equal(speech.calls.tts[0].text, 'Two things. Send the Acme quote, then call Sam about the café.', 'speech keeps accents, loses markdown');
  assert.equal(pager.gateway.dispatches.length, 1);
  const dispatch = pager.gateway.dispatches[0];
  assert.equal(dispatch.sessionId, 'pager:blair:local:pager-1');
  assert.equal(dispatch.agentId, 'blair');
  assert.equal(dispatch.idempotencyKey, `pager:pager-1:${TURN}`);
  assert.equal(dispatch.addressed, true);
  assert.equal(dispatch.userMessage, `${PAGER_NOTE}\n\nWhat’s next — on my list?`, 'the agent gets the transcript as heard');
  assert.deepEqual(dispatch.metadata, { channel: 'pager', pagerDevice: 'pager-1', senderTrust: 'user', conversation: { kind: 'direct' } });
  await device.close();
});

test('each spoken turn logs one timing line: heard, agent, spoken and the total, with no words', async (t) => {
  const logs = [];
  const pager = await startPager({ logs });
  t.after(() => pager.adapter.stop());
  pager.gateway.reply = async () => {
    await new Promise((resolve) => setTimeout(resolve, 120));
    return 'A secret answer';
  };
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device);
  await device.next('speak.end');
  await until(() => logs.some((line) => line.includes('agent answered in')));
  const line = logs.find((entry) => entry.includes('agent answered in'));
  const match = /^pager: pager-1 turn turn-0001: heard in (\d+) ms, agent answered in (\d+) ms, spoken in (\d+) ms \((\d+) ms after the device stopped listening\)$/.exec(line);
  assert.ok(match, line);
  const [heard, agent, spoken, total] = match.slice(1).map(Number);
  assert.ok(agent >= 100, `agent ${agent} ms`);
  assert.equal(total, heard + agent + spoken);
  assert.ok(logs.every((entry) => !entry.includes('secret') && !entry.includes('heard 32000')), 'no transcript or reply text in the log');
  await device.close();
});

test('a principal device with an owner names that person, so the agent knows who it is talking to', async (t) => {
  const { renderChannelSection } = await import('@stratusagent/core');
  const tokens = { one: newToken(), two: newToken() };
  const pager = await startPager({ config: {
    admit: 'anyone',
    devices: {
      'pager-1': { tokenSha256: sha(tokens.one), agents: ['blair'], owner: 'Dylan' },
      'pager-2': { tokenSha256: sha(tokens.two), agents: ['scout'], owner: 'Guest' },
    },
  } });
  t.after(() => pager.adapter.stop());
  const one = await connectDevice(pager.url, 'pager-1', tokens.one);
  await one.next('welcome');
  speak(one);
  await one.next('speak.end');
  const principal = pager.gateway.dispatches[0].metadata;
  assert.deepEqual(principal.conversation, { kind: 'direct', with: 'Dylan' });
  assert.match(renderChannelSection({ metadata: principal }), /a direct message in Pager with Dylan\./, "core's own prompt names him");
  const two = await connectDevice(pager.url, 'pager-2', tokens.two);
  await two.next('welcome');
  speak(two, { agentId: 'scout' });
  await two.next('speak.end');
  assert.deepEqual(pager.gateway.dispatches[1].metadata.conversation, { kind: 'direct' }, 'not a principal: the name is not vouched for');
  await one.close();
  await two.close();
});

test('talking to Scout keeps its own session, and the selected agent is remembered', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  device.send({ type: 'agent.select', agentId: 'scout' });
  speak(device, { agentId: 'scout' });
  await device.next('speak.end');
  assert.equal(pager.gateway.dispatches[0].sessionId, 'pager:scout:local:pager-1');
  await device.close();
  const again = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  assert.equal((await again.next('welcome')).activeAgentId, 'scout');
  await again.close();
});

test('agent.select and listen.start refuse an agent the device does not carry', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-2', pager.tokens['pager-2']);
  await device.next('welcome');
  device.send({ type: 'agent.select', agentId: 'blair' });
  assert.equal((await device.next('error')).code, 'agent_not_allowed');
  device.send({ type: 'listen.start', turnId: TURN, agentId: 'blair' });
  const refused = await device.next('error');
  assert.equal(refused.code, 'agent_not_allowed');
  assert.equal(refused.turnId, TURN);
  assert.equal(pager.gateway.dispatches.length, 0);
  await device.close();
});

test('a device that is not a principal cannot start a turn while admit is principals, and can with anyone, labelled unknown', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-2', pager.tokens['pager-2']);
  await device.next('welcome');
  speak(device, { agentId: 'scout' });
  assert.equal((await device.next('error')).code, 'agent_not_allowed');
  assert.equal(pager.gateway.dispatches.length, 0);
  await device.close();

  const open = await startPager({ config: { admit: 'anyone' } });
  t.after(() => open.adapter.stop());
  const guest = await connectDevice(open.url, 'pager-2', open.tokens['pager-2']);
  await guest.next('welcome');
  speak(guest, { agentId: 'scout' });
  await guest.next('speak.end');
  assert.equal(open.gateway.dispatches[0].metadata.senderTrust, 'unknown');
  await guest.close();
});

test('silence is nothing_heard and dispatches nothing', async (t) => {
  const pager = await startPager({ speech: fakeSpeech({ transcript: '  ' }) });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device);
  const error = await device.next('error');
  assert.equal(error.code, 'nothing_heard');
  assert.equal(error.turnId, TURN);
  assert.equal(device.of('transcript').length, 0);
  assert.equal(pager.gateway.dispatches.length, 0);
  await device.close();
});

test('a transcript of only non-speech markers like [BLANK_AUDIO] is nothing_heard', async (t) => {
  for (const transcript of ['[BLANK_AUDIO]', ' [ Silence ] ', '(wind blowing)', '[MUSIC] (applause)']) {
    const pager = await startPager({ speech: fakeSpeech({ transcript }) });
    const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
    await device.next('welcome');
    speak(device);
    assert.equal((await device.next('error')).code, 'nothing_heard', transcript);
    assert.equal(pager.gateway.dispatches.length, 0, transcript);
    await device.close();
    await pager.adapter.stop();
  }
});

test('non-speech markers are dropped from a transcript that has words', async (t) => {
  const pager = await startPager({ speech: fakeSpeech({ transcript: '[BLANK_AUDIO] Testing, testing. [MUSIC]' }) });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device);
  assert.equal((await device.next('transcript')).text, 'Testing, testing.');
  await device.next('speak.end');
  assert.ok(pager.gateway.dispatches[0].userMessage.endsWith('\n\nTesting, testing.'));
  await device.close();
});

test('a speech-to-text failure is stt_failed, logged without the audio', async (t) => {
  const warnings = [];
  const pager = await startPager({ speech: fakeSpeech({ transcript: new Error('whisper-cli exited with 1') }), warnings });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device);
  assert.equal((await device.next('error')).code, 'stt_failed');
  assert.ok(warnings.some((line) => line.includes('pager-1 turn turn-0001 (32000 bytes)')));
  await device.close();
});

test('a failed turn is turn_failed after the transcript, with no speech', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  pager.gateway.reply = () => ({ failed: 'The provider is down.' });
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device);
  await device.next('transcript');
  const error = await device.next('error');
  assert.deepEqual(error, { type: 'error', code: 'turn_failed', message: 'Failed', turnId: TURN }, 'a short status; the reason stays in the session');
  assert.equal(device.of('speak.start').length, 0);
  await device.close();
});

test('a dispatch that throws is turn_failed too', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  pager.gateway.reply = () => new Error('no provider');
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device);
  assert.equal((await device.next('error')).code, 'turn_failed');
  await device.close();
});

test('a text-to-speech failure keeps the screen reply and sends tts_failed, with no speak frames', async (t) => {
  const pager = await startPager({ speech: fakeSpeech({ speechBytes: new Error('say failed') }) });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device);
  await device.next('reply');
  assert.equal((await device.next('error')).code, 'tts_failed');
  assert.equal(device.of('speak.start').length, 0);
  await device.close();
});

test('speech past 60 s is cut to 60 s', async (t) => {
  const pager = await startPager({ speech: fakeSpeech({ speechBytes: MAX_SPEECH_BYTES + 50_000 }) });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device);
  assert.equal((await device.next('speak.start')).bytes, MAX_SPEECH_BYTES);
  await device.next('speak.end');
  assert.equal(Buffer.concat(device.audio).length, MAX_SPEECH_BYTES);
  await device.close();
});

test('a new push-to-talk while a turn is thinking takes over: the device moves on and the old answer comes as an alert', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  let release;
  pager.gateway.reply = (input) => (input.agentId === 'atlas' || input.idempotencyKey.endsWith('turn-0001')
    ? new Promise((resolve) => {
      release = () => resolve('The long job is done.');
    })
    : 'Blair here.');
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device);
  await until(() => release !== undefined, 'the turn to start');
  speak(device, { turnId: 'turn-0002', agentId: 'scout' });
  const reply = await device.next('reply');
  assert.equal(reply.turnId, 'turn-0002');
  assert.equal(device.of('error').length, 0, 'not busy');
  assert.equal(device.of('reply').filter((frame) => frame.turnId === TURN).length, 0, 'nothing more is said about the old turn');
  release();
  assert.equal((await device.next('alert')).body, 'The long job is done.');
  await device.close();
});

test('a new push-to-talk while a reply is being spoken stops that speech and starts the new turn', async (t) => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const speech = fakeSpeech();
  speech.tts = async (text, { agentId }) => (agentId === 'blair'
    ? (async function* long() {
      yield Buffer.alloc(16_000, 1);
      await gate;
      yield Buffer.alloc(16_000, 1);
    })()
    : Buffer.alloc(3200, 1));
  const pager = await startPager({ speech });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device);
  await device.next('speak.start');
  speak(device, { turnId: 'turn-0002', agentId: 'scout' });
  const ended = await device.next('speak.end');
  assert.equal(ended.turnId, TURN, 'the old speech is closed');
  release();
  await until(() => device.of('speak.end').some((frame) => frame.turnId === 'turn-0002'), 'the new turn to be spoken');
  assert.ok(device.of('reply').some((frame) => frame.turnId === 'turn-0002'));
  assert.equal(device.of('speak.end').filter((frame) => frame.turnId === TURN).length, 1, 'the old speech is closed once');
  assert.equal(device.of('error').length, 0);
  assert.equal(device.of('state').filter((frame) => frame.turnId === TURN && frame.state === 'idle').length, 0, 'no idle for the old turn');
  await device.close();
});

test('a recording whose stop never comes ends by itself: with audio it is the turn, without it is dropped', async (t) => {
  const pager = await startPager({ listenTimeoutMs: 150 });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  device.send({ type: 'listen.start', turnId: 'turn-0001', agentId: 'blair' });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(pager.logs.some((line) => line.includes('turn-0001: no listen.stop and no audio within 0 s, so the recording is dropped')), pager.logs.join('\n'));
  speak(device, { turnId: 'turn-0002', stop: false });
  assert.equal((await device.next('transcript')).turnId, 'turn-0002', 'the stuck recording no longer blocks, and this one ends by itself');
  await device.next('speak.end');
  assert.equal(device.of('error').length, 0);
  await device.close();
});

test('a new press while a recording is still open drops the old one instead of answering busy', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device, { turnId: 'turn-0001', stop: false });
  speak(device, { turnId: 'turn-0002' });
  assert.equal((await device.next('transcript')).turnId, 'turn-0002');
  await device.next('speak.end');
  assert.equal(device.of('error').length, 0);
  assert.equal(pager.gateway.dispatches.length, 1);
  assert.ok(pager.logs.some((line) => line.includes('turn-0001: dropped for a new recording')));
  await device.close();
});

test('a new push-to-talk while the last one is still being transcribed is busy', async (t) => {
  let hear;
  const speech = fakeSpeech();
  speech.stt = () => new Promise((resolve) => {
    hear = () => resolve({ text: 'hello' });
  });
  const pager = await startPager({ speech });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device);
  await until(() => hear !== undefined, 'transcription to start');
  device.send({ type: 'listen.start', turnId: 'turn-0002', agentId: 'blair' });
  const busy = await device.next('error');
  assert.deepEqual(busy, { type: 'error', code: 'busy', message: 'Busy', turnId: 'turn-0002' });
  assert.ok(pager.logs.some((line) => line.includes('turn-0002: busy, the last turn (turn-0001) is still being transcribed')), 'a refusal is logged');
  hear();
  await device.next('speak.end');
  await device.close();
});

test('every status the device is sent fits its 8-character strip', async () => {
  const { STATUS_TEXT, STATUS_LIMIT } = await import('../lib/adapter.js');
  assert.equal(STATUS_LIMIT, 'Playback'.length);
  for (const [code, text] of Object.entries(STATUS_TEXT)) {
    assert.ok(text.length <= STATUS_LIMIT, `${code}: ${text}`);
  }
  for (const state of ['thinking', 'speaking', 'idle']) assert.ok(state.length <= STATUS_LIMIT);
  assert.deepEqual(Object.keys(STATUS_TEXT).sort(), ['agent_not_allowed', 'busy', 'nothing_heard', 'stt_failed', 'tts_failed', 'turn_failed']);
});

test('a long turn lets the device go: it can talk to another agent, and the answer comes later as an alert', async (t) => {
  const pager = await startPager({ config: { handOffAfterSeconds: 0.2 } });
  t.after(() => pager.adapter.stop());
  let release;
  pager.gateway.reply = (input) => (input.agentId === 'blair'
    ? new Promise((resolve) => {
      release = () => resolve('The deploy finished and all checks are green.');
    })
    : 'Scout here.');
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device);
  const handedOff = await device.next('reply');
  assert.deepEqual(handedOff, { type: 'reply', turnId: TURN, agentId: 'blair', screen: HAND_OFF_SCREEN });
  assert.equal((await device.next('state')).state, 'thinking');
  assert.equal((await device.next('state')).state, 'idle');
  speak(device, { turnId: 'turn-0002', agentId: 'scout' });
  const scout = await device.next('reply');
  assert.equal(scout.screen, 'Scout here.', 'not busy: the device moved on');
  assert.equal(device.of('error').length, 0);
  release();
  const alert = await device.next('alert');
  assert.equal(alert.agentId, 'blair');
  assert.equal(alert.body, 'The deploy finished and all checks are green.');
  await device.close();
});

test('handOffAfterSeconds 0 keeps the device on a long turn until it ends', async (t) => {
  const pager = await startPager({ config: { handOffAfterSeconds: 0 } });
  t.after(() => pager.adapter.stop());
  let release;
  pager.gateway.reply = () => new Promise((resolve) => {
    release = () => resolve('Done.');
  });
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device);
  await until(() => release !== undefined, 'the turn to start');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(device.of('reply').length, 0);
  release();
  assert.equal((await device.next('reply')).screen, 'Done.');
  await device.close();
});

test('the plugin stops taking audio at 30 s and runs the turn without listen.stop', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device, { bytes: MAX_UTTERANCE_BYTES + 12_800, stop: false });
  await device.next('transcript');
  assert.equal(pager.speech.calls.stt[0].bytes, MAX_UTTERANCE_BYTES);
  device.send({ type: 'listen.stop', turnId: TURN });
  await device.next('speak.end');
  assert.equal(pager.gateway.dispatches.length, 1, 'the late listen.stop starts nothing');
  await device.close();
});

test('listen.cancel discards the audio and dispatches nothing', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device, { stop: false });
  device.send({ type: 'listen.cancel', turnId: TURN });
  device.send({ type: 'listen.stop', turnId: TURN });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(pager.speech.calls.stt.length, 0);
  assert.equal(pager.gateway.dispatches.length, 0);
  await device.close();
});

test('a turn sent again with the same turnId reuses its idempotency key: no second turn, the same reply', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  let replies = 0;
  pager.gateway.reply = () => {
    replies += 1;
    return 'Only once.';
  };
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device);
  await device.next('speak.end');
  speak(device);
  const second = await device.next('reply');
  await device.next('speak.end');
  assert.equal(second.screen, 'Only once.');
  assert.equal(pager.gateway.dispatches.length, 2);
  assert.equal(pager.gateway.dispatches[1].idempotencyKey, pager.gateway.dispatches[0].idempotencyKey);
  assert.equal(replies, 1, 'the agent answered once');
  await device.close();
});

test('a turn sent again over a new connection while the agent thinks picks the turn back up: one dispatch, its answer said on the device, no alert', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  let release;
  pager.gateway.reply = () => new Promise((resolve) => {
    release = () => resolve('Booked for Tuesday.');
  });
  const first = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await first.next('welcome');
  speak(first);
  await until(() => release !== undefined, 'the turn to start');
  await first.close();
  const back = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await back.next('welcome');
  speak(back);
  const thinking = await back.next('state', 'the turn still thinking');
  assert.equal(thinking.turnId, TURN);
  assert.equal(thinking.state, 'thinking');
  release();
  const reply = await back.next('reply');
  assert.equal(reply.screen, 'Booked for Tuesday.');
  await back.next('speak.end');
  await until(() => back.of('state').some((frame) => frame.turnId === TURN && frame.state === 'idle'), 'the turn to end on the device');
  assert.equal(pager.gateway.dispatches.length, 1, 'the turn was not dispatched again');
  assert.equal(pager.speech.calls.stt.length, 1, 'the resent audio was not transcribed');
  assert.equal(back.of('alert').length, 0, 'the answer was said, not queued');
  assert.equal(back.of('error').length, 0);
  await back.close();
});

test('a turn sent again over a new connection while it is still being transcribed is not busy: the first transcription answers on the new connection', async (t) => {
  let hear;
  const speech = fakeSpeech();
  const plainStt = speech.stt;
  speech.stt = (pcm, options) => new Promise((resolve) => {
    hear = () => resolve(plainStt(pcm, options));
  });
  const pager = await startPager({ speech });
  t.after(() => pager.adapter.stop());
  const first = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await first.next('welcome');
  speak(first);
  await until(() => hear !== undefined, 'transcription to start');
  await first.close();
  const back = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await back.next('welcome');
  speak(back);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(back.of('error').length, 0, 'not busy: it is the same turn');
  hear();
  const transcript = await back.next('transcript');
  assert.equal(transcript.turnId, TURN);
  await back.next('reply');
  await back.next('speak.end');
  await until(() => back.of('state').some((frame) => frame.turnId === TURN && frame.state === 'idle'), 'the turn to end on the device');
  assert.equal(pager.gateway.dispatches.length, 1);
  assert.equal(back.of('error').length, 0);
  await back.close();
});

test('streamed speech stays on the connection it started on: a new connection gets the reply as text and idle, never stray audio', async (t) => {
  const speech = fakeSpeech();
  let more;
  speech.tts = async () => (async function* stream() {
    yield Buffer.alloc(3_200, 1);
    await new Promise((resolve) => {
      more = resolve;
    });
    yield Buffer.alloc(3_200, 1);
    yield Buffer.alloc(3_200, 1);
  })();
  const pager = await startPager({ speech });
  t.after(() => pager.adapter.stop());
  pager.gateway.reply = () => 'Here it is.';
  const first = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await first.next('welcome');
  speak(first);
  await first.next('speak.start');
  await until(() => more !== undefined, 'the stream to wait for its next chunk');
  await first.close();
  const back = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await back.next('welcome');
  more();
  await until(() => back.of('state').some((frame) => frame.turnId === TURN && frame.state === 'idle'), 'the turn to end on the new connection');
  assert.equal(back.audio.length, 0, 'no speech frames without a speak.start');
  assert.equal(back.of('speak.end').length, 0);
  const reply = back.of('reply').find((frame) => frame.turnId === TURN);
  assert.equal(reply?.screen, 'Here it is.');
  await back.close();
});

test('speech cut off by a dropped connection, with no new one yet, keeps the reply as an alert for the device\'s return', async (t) => {
  const speech = fakeSpeech();
  let more;
  speech.tts = async () => (async function* stream() {
    yield Buffer.alloc(3_200, 1);
    await new Promise((resolve) => {
      more = resolve;
    });
    yield Buffer.alloc(3_200, 1);
  })();
  const pager = await startPager({ speech });
  t.after(() => pager.adapter.stop());
  pager.gateway.reply = () => 'Here it is.';
  const first = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await first.next('welcome');
  speak(first);
  await first.next('speak.start');
  await until(() => more !== undefined, 'the stream to wait for its next chunk');
  await first.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  more();
  await until(async () => {
    const saved = JSON.parse(await readFile(path.join(pager.stateDirectory, 'devices', 'pager-1.json'), 'utf8').catch(() => '{"alerts":[]}'));
    return saved.alerts.length === 1;
  }, 'the reply to be kept as an alert');
  const back = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await back.next('welcome');
  const alert = await back.next('alert');
  assert.equal(alert.body, 'Here it is.');
  assert.equal(back.audio.length, 0);
  await back.close();
});

test('a reply ready after the device left is kept as an alert and sent at the next hello', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  let release;
  pager.gateway.reply = () => new Promise((resolve) => {
    release = () => resolve('Sent the quote.');
  });
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  speak(device);
  await until(() => release !== undefined, 'the turn to start');
  await device.close();
  release();
  await until(async () => {
    const saved = JSON.parse(await readFile(path.join(pager.stateDirectory, 'devices', 'pager-1.json'), 'utf8').catch(() => '{"alerts":[]}'));
    return saved.alerts.length === 1;
  }, 'the alert to be saved');
  const back = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await back.next('welcome');
  const alert = await back.next('alert');
  assert.equal(alert.body, 'Sent the quote.');
  assert.equal(alert.title, 'Blair');
  await back.close();
});

test('a new connection for the same device replaces the old, which is closed with 4000', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  const first = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await first.next('welcome');
  const second = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await second.next('welcome');
  await until(() => first.closed !== undefined, 'the old socket to close');
  assert.equal(first.closed, 4000);
  speak(second);
  await second.next('speak.end');
  await second.close();
});

test('nothing reaches a device before its welcome: an alert or approval in that gap comes after it', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1'], { hello: false });
  const outbound = await pager.adapter.resolveOutbound({ agentId: 'blair', to: 'pager-1' });
  await outbound.post('Posted before hello.');
  pager.gateway.requestApproval({ requestId: 'req-gap', agentId: 'blair', call: { toolName: 'fs.write', input: { path: '/a' } } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(device.frames, [], 'not a frame before hello');
  device.send({ type: 'hello', protocol: 1, fw: 'test', screen: { w: 200, h: 200, bpp: 1 }, avatarSizes: [] });
  await device.next('alert');
  assert.deepEqual(device.frames.map((frame) => frame.type), ['welcome', 'approval.request', 'alert']);
  await device.close();
});

test('a reply ready while a new connection has not said hello is kept as an alert and sent after its welcome', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  let release;
  pager.gateway.reply = () => new Promise((resolve) => {
    release = () => resolve('Ready before hello.');
  });
  const first = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await first.next('welcome');
  speak(first);
  await until(() => release !== undefined, 'the turn to start');
  const second = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1'], { hello: false });
  await until(() => first.closed !== undefined, 'the old socket to close');
  release();
  await until(async () => {
    const saved = JSON.parse(await readFile(path.join(pager.stateDirectory, 'devices', 'pager-1.json'), 'utf8').catch(() => '{"alerts":[]}'));
    return saved.alerts.length === 1;
  }, 'the reply to be kept');
  assert.deepEqual(second.frames, []);
  second.send({ type: 'hello', protocol: 1, fw: 'test', screen: { w: 200, h: 200, bpp: 1 }, avatarSizes: [] });
  const alert = await second.next('alert');
  assert.equal(alert.body, 'Ready before hello.');
  assert.equal(second.frames[0].type, 'welcome');
  await second.close();
});

test('start rejects when it cannot listen, so the daemon reports the channel down', async (t) => {
  const first = await startPager();
  t.after(() => first.adapter.stop());
  const taken = first.adapter.port;
  await assert.rejects(startPager({ config: { listen: { host: '127.0.0.1', port: taken } } }), new RegExp(`pager: could not listen on 127\\.0\\.0\\.1:${taken}: .*EADDRINUSE`));
});

test('unknown frame types and fields are ignored', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  device.send({ type: 'wake.word', future: true });
  device.socket.send('not json');
  device.send({ type: 'status', battery: { pct: 80 }, rssi: -60, extra: 1 });
  speak(device);
  await device.next('speak.end');
  assert.equal(device.of('error').length, 0);
  await device.close();
});

test('alerts: message.send to a connected device sends an alert, kept until acknowledged, and the agent hears it in the device session', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  const outbound = await pager.adapter.resolveOutbound({ agentId: 'blair', to: 'pager-1', speaker: { sessionId: 'slack:blair:T:C', trust: 'user' } });
  const ref = await outbound.post('Your **9am** with Acme moved to 10 — see the [calendar](https://cal.example).');
  const alert = await device.next('alert');
  assert.equal(ref.ts, alert.alertId);
  assert.equal(alert.agentId, 'blair');
  assert.equal(alert.title, 'Blair');
  assert.equal(alert.body, 'Your 9am with Acme moved to 10 - see the calendar.');
  assert.equal(alert.priority, 'normal');
  assert.ok(!Number.isNaN(Date.parse(alert.at)));
  await until(() => pager.gateway.observed.length === 1, 'the agent to hear its post');
  assert.equal(pager.gateway.observed[0].sessionId, 'pager:blair:local:pager-1');
  assert.equal(pager.gateway.observed[0].metadata.senderTrust, 'agent');

  // Not acknowledged: sent again at the next hello. Then acknowledged: gone.
  await device.close();
  const back = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await back.next('welcome');
  const again = await back.next('alert');
  assert.equal(again.alertId, alert.alertId);
  back.send({ type: 'alert.ack', alertId: alert.alertId });
  await until(async () => JSON.parse(await readFile(path.join(pager.stateDirectory, 'devices', 'pager-1.json'), 'utf8')).alerts.length === 0, 'the ack to be saved');
  await back.close();
  const third = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await third.next('welcome');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(third.of('alert').length, 0);
  await third.close();
});

test('alerts: queued while offline, kept across a restart, sent oldest first at hello, oldest dropped past the limit', async (t) => {
  const warnings = [];
  const first = await startPager({ config: { alerts: { queueLimit: 2 } }, warnings });
  const outbound = await first.adapter.resolveOutbound({ agentId: 'scout', to: 'pager-2' });
  await outbound.post('one');
  await outbound.post('two');
  await outbound.post('three');
  await first.adapter.stop();
  assert.ok(warnings.some((line) => line.includes("pager-2's alert queue is full (2)")));

  const second = await startPager({ stateDirectory: first.stateDirectory });
  t.after(() => second.adapter.stop());
  // A restarted plugin has new tokens in this helper: only the state carries over.
  const device = await connectDevice(second.url, 'pager-2', second.tokens['pager-2']);
  await device.next('welcome');
  assert.equal((await device.next('alert')).body, 'two');
  assert.equal((await device.next('alert')).body, 'three');
  await device.close();
});

test('resolveOutbound refuses an unknown device and an agent the device does not carry', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  await assert.rejects(pager.adapter.resolveOutbound({ agentId: 'blair', to: 'pager-9' }), /no device "pager-9"; the devices are pager-1, pager-2/);
  await assert.rejects(pager.adapter.resolveOutbound({ agentId: 'blair', to: 'pager-2' }), /pager-2 does not carry blair/);
});

test('a pager turn the daemon finished after a restart reaches the device as an alert', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  pager.gateway.routing.set('pager:blair:local:pager-1', { agentId: 'blair', metadata: { channel: 'pager', pagerDevice: 'pager-1' }, reply: 'Done: the quote went out.' });
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  pager.gateway.emit({ type: 'session.completed', sessionId: 'pager:blair:local:pager-1' });
  assert.equal((await device.next('alert')).body, 'Done: the quote went out.');
  await device.close();
});

test('approvals: shown on approver devices for their agents, answered once from the device, then resolved there', async (t) => {
  const pager = await startPager({ config: { approvers: ['pager-1', 'pager-2'] } });
  t.after(() => pager.adapter.stop());
  const one = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  const two = await connectDevice(pager.url, 'pager-2', pager.tokens['pager-2']);
  await one.next('welcome');
  await two.next('welcome');
  pager.gateway.requestApproval({ requestId: 'req-1', agentId: 'blair', call: { toolName: 'message.send', input: { destination: { channel: 'slack', to: 'C123' }, text: 'Quote: $1,520' } } });
  const request = await one.next('approval.request');
  assert.deepEqual(request, {
    type: 'approval.request',
    approvalId: 'req-1',
    agentId: 'blair',
    title: 'Send a message?',
    detail: 'Quote: $1,520; destination: slack C123',
    approveLabel: 'Approve',
    denyLabel: 'Deny',
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(two.of('approval.request').length, 0, 'pager-2 does not carry blair');

  one.send({ type: 'approval.answer', approvalId: 'req-1', decision: 'approve' });
  const resolved = await one.next('approval.resolved');
  assert.deepEqual(resolved, { type: 'approval.resolved', approvalId: 'req-1', outcome: 'approved' });
  assert.deepEqual(pager.gateway.resolutions[0], { requestId: 'req-1', answer: 'once', actor: 'pager:pager-1', shownInFull: true });

  // Scout's approval goes to both, and one answer clears the other.
  pager.gateway.requestApproval({ requestId: 'req-2', agentId: 'scout', call: { toolName: 'shell.run', input: { command: 'rm -rf build', cwd: '/Users/d/work/clients/northline/quotes/2026/a-long-path-that-will-not-fit-on-the-device-screen' } } });
  const forOne = await one.next('approval.request');
  await two.next('approval.request');
  assert.ok(forOne.detail.endsWith('...'));
  two.send({ type: 'approval.answer', approvalId: 'req-2', decision: 'deny' });
  assert.equal((await two.next('approval.resolved')).outcome, 'denied');
  assert.equal((await one.next('approval.resolved')).outcome, 'elsewhere');
  assert.equal(pager.gateway.resolutions[1].shownInFull, false, 'a cut prompt never vouches for the call');
  await one.close();
  await two.close();
});

test('approvals: settled elsewhere, expired, and an answer that comes too late', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  pager.gateway.requestApproval({ requestId: 'req-3', agentId: 'blair', call: { toolName: 'fs.write', input: {} } });
  await device.next('approval.request');
  pager.gateway.pendingApprovals.delete('req-3');
  pager.gateway.emit({ type: 'tool.approval-resolved', sessionId: 's', requestId: 'req-3', answer: 'once', reason: 'decided', actor: 'U0SLACK' });
  assert.equal((await device.next('approval.resolved')).outcome, 'elsewhere');

  pager.gateway.requestApproval({ requestId: 'req-4', agentId: 'blair', call: { toolName: 'fs.write', input: {} } });
  await device.next('approval.request');
  pager.gateway.pendingApprovals.delete('req-4');
  pager.gateway.emit({ type: 'tool.approval-resolved', sessionId: 's', requestId: 'req-4', answer: 'deny', reason: 'timeout' });
  assert.equal((await device.next('approval.resolved')).outcome, 'expired');

  device.send({ type: 'approval.answer', approvalId: 'req-4', decision: 'approve' });
  assert.equal((await device.next('approval.resolved')).outcome, 'elsewhere', 'a dead request is cleared, not settled');
  assert.equal(pager.gateway.resolutions.length, 0);
  await device.close();
});

test('approvals: a device that is not an approver is not asked, and its answer is refused', async (t) => {
  const pager = await startPager({ config: { approvers: [] } });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  pager.gateway.requestApproval({ requestId: 'req-5', agentId: 'blair', call: { toolName: 'fs.write', input: {} } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(device.of('approval.request').length, 0);
  device.send({ type: 'approval.answer', approvalId: 'req-5', decision: 'approve' });
  assert.equal((await device.next('approval.resolved')).outcome, 'elsewhere');
  assert.equal(pager.gateway.resolutions.length, 0);
  await device.close();
});

test('approvals: per-agent approvers replace the fleet list', async (t) => {
  const pager = await startPager({ config: { approvers: ['pager-1'], agents: { scout: { approvers: ['pager-2'] } } } });
  t.after(() => pager.adapter.stop());
  const one = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  const two = await connectDevice(pager.url, 'pager-2', pager.tokens['pager-2']);
  await one.next('welcome');
  await two.next('welcome');
  pager.gateway.requestApproval({ requestId: 'req-6', agentId: 'scout', call: { toolName: 'fs.write', input: {} } });
  await two.next('approval.request');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(one.of('approval.request').length, 0);
  await one.close();
  await two.close();
});

test('approvals: a pending prompt is shown again to a device that reconnects; none is sent to an offline device later', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  pager.gateway.requestApproval({ requestId: 'req-7', agentId: 'blair', call: { toolName: 'fs.write', input: { path: '/tmp/x' } } });
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  assert.equal((await device.next('approval.request')).approvalId, 'req-7', 'still pending, so shown');
  pager.gateway.pendingApprovals.delete('req-7');
  pager.gateway.emit({ type: 'tool.approval-resolved', sessionId: 's', requestId: 'req-7', answer: 'deny', reason: 'timeout' });
  await device.next('approval.resolved');
  await device.close();
  const back = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await back.next('welcome');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(back.of('approval.request').length, 0, 'a settled one is gone');
  await back.close();
});

test('approvals: a call delegated from an agent the device carries is shown under that agent, naming the caller', async (t) => {
  const pager = await startPager({ gateway: fakeGateway({ agents: [{ id: 'blair', name: 'Blair' }, { id: 'scout', name: 'Scout' }, { id: 'nova', name: 'Nova' }] }) });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  pager.gateway.requestApproval({ requestId: 'req-8', agentId: 'nova', delegatedFrom: { agentId: 'blair', sessionId: 's', metadata: {} }, call: { toolName: 'shell.run', input: { command: 'ls' } } });
  const request = await device.next('approval.request');
  assert.equal(request.agentId, 'blair');
  assert.equal(request.title, 'Nova: Run a command?');
  assert.equal(request.detail, 'ls');
  await device.close();
});

test('reload sends each connected device its roster again, without an agent that left', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  pager.gateway.roster = [{ id: 'blair', name: 'Blair' }];
  await pager.adapter.reload();
  const roster = await device.next('roster');
  assert.deepEqual(roster.agents.map((agent) => agent.id), ['blair']);
  await device.close();
});

test('stop closes every device and the server', async () => {
  const pager = await startPager();
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  await pager.adapter.stop();
  await until(() => device.closed !== undefined, 'the device to be closed');
  await assert.rejects(connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']));
});

// The activity feed (Stratus 0.15.5+): while the agent thinks, the device is
// told what it is doing in a few plain words, and only when that changes.

/** A turn the test holds open: speak, wait for thinking, and return its session and a release. */
const heldTurn = async (pager, device, { turnId = TURN, agentId = 'blair', reply = 'Done.' } = {}) => {
  let release;
  pager.gateway.reply = () => new Promise((resolve) => {
    release = () => resolve(reply);
  });
  speak(device, { turnId, agentId });
  await until(() => release !== undefined, 'the turn to start');
  const thinking = await device.next('state');
  assert.equal(thinking.state, 'thinking');
  return { sessionId: pager.gateway.dispatches.at(-1).sessionId, release: () => release() };
};
const activity = (gateway, sessionId, words, extra = {}) => gateway.emit({ type: 'session.activity', sessionId, agentId: 'blair', activity: words, toolName: 'some.tool', ...extra });
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

test('while the agent thinks, the device is told what it is doing, once per change, as ASCII of at most 40 characters', async (t) => {
  const pager = await startPager({ config: { handOffAfterSeconds: 0 } });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  const turn = await heldTurn(pager, device);
  activity(pager.gateway, turn.sessionId, 'checking notes');
  assert.deepEqual(await device.next('activity'), { type: 'activity', turnId: TURN, agentId: 'blair', activity: 'checking notes' });
  activity(pager.gateway, turn.sessionId, 'checking notes');
  activity(pager.gateway, turn.sessionId, 'reading the café menu — a very long way past forty characters');
  const second = await device.next('activity');
  assert.equal(second.activity, 'reading the cafe menu - a very long...');
  assert.ok(second.activity.length <= ACTIVITY_LIMIT && /^[\x20-\x7e]*$/.test(second.activity));
  await settle();
  assert.equal(device.of('activity').length, 2, 'the same words twice are said once');
  turn.release();
  await device.next('reply');
  await until(() => device.frames.some((frame) => frame.type === 'state' && frame.state === 'idle'), 'idle');
  activity(pager.gateway, turn.sessionId, 'making a note');
  await settle();
  assert.equal(device.of('activity').length, 2, 'nothing once the turn is over');
  await device.close();
});

test('a background task the turn started is shown while the turn still thinks; an earlier task and another conversation are not', async (t) => {
  const pager = await startPager({ config: { handOffAfterSeconds: 0 } });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  const turn = await heldTurn(pager, device);
  pager.gateway.emit({ type: 'task.started', sessionId: turn.sessionId, agentId: 'blair', taskId: 'task-1', workerSessionId: 'task:blair:task-1', workerAgentId: 'blair' });
  activity(pager.gateway, turn.sessionId, 'running a command', { taskId: 'task-0' });
  activity(pager.gateway, 'slack:blair:T1:C1:1.1', 'reading a file');
  activity(pager.gateway, turn.sessionId, 'searching the web', { taskId: 'task-1' });
  assert.equal((await device.next('activity')).activity, 'searching the web');
  await settle();
  assert.deepEqual(device.of('activity').map((frame) => frame.activity), ['searching the web']);
  turn.release();
  await device.next('reply');
  await device.close();
});

test('a handed-off turn tells the device nothing more about what it is doing', async (t) => {
  const pager = await startPager({ config: { handOffAfterSeconds: 0.2 } });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  const turn = await heldTurn(pager, device);
  assert.equal((await device.next('reply')).screen, HAND_OFF_SCREEN);
  activity(pager.gateway, turn.sessionId, 'checking notes');
  await settle();
  assert.equal(device.of('activity').length, 0);
  turn.release();
  await device.next('alert');
  await device.close();
});

test('a device that reconnects while the agent thinks is told again what it is doing', async (t) => {
  const pager = await startPager({ config: { handOffAfterSeconds: 0 } });
  t.after(() => pager.adapter.stop());
  const first = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await first.next('welcome');
  const turn = await heldTurn(pager, first);
  activity(pager.gateway, turn.sessionId, 'checking notes');
  await first.next('activity');
  const second = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await second.next('welcome');
  second.send({ type: 'listen.start', turnId: TURN, agentId: 'blair' });
  assert.equal((await second.next('state')).state, 'thinking');
  assert.deepEqual(await second.next('activity'), { type: 'activity', turnId: TURN, agentId: 'blair', activity: 'checking notes' });
  turn.release();
  await second.next('reply');
  await second.close();
});

test('a core without the feed (before 0.15.5) sends no words: tool calls alone tell the device nothing, as before', async (t) => {
  const pager = await startPager({ config: { handOffAfterSeconds: 0 } });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  const turn = await heldTurn(pager, device);
  pager.gateway.emit({ type: 'tool.called', sessionId: turn.sessionId, agentId: 'blair', call: { id: 'call-1', toolName: 'memory.recall', input: { query: 'x' } } });
  await settle();
  assert.equal(device.of('activity').length, 0);
  turn.release();
  await device.next('reply');
  await device.close();
});

test('a new turn waiting behind one it handed off is not shown that one\'s work or tasks, only its own once it runs', async (t) => {
  const pager = await startPager({ config: { handOffAfterSeconds: 0 } });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  const first = await heldTurn(pager, device);
  // A new push-to-talk hands the first turn off; the session still runs it.
  const second = await heldTurn(pager, device, { turnId: 'turn-second-01' });
  activity(pager.gateway, second.sessionId, 'checking notes');
  pager.gateway.emit({ type: 'task.started', sessionId: second.sessionId, agentId: 'blair', taskId: 'task-old', workerSessionId: 'task:blair:task-old', workerAgentId: 'blair' });
  activity(pager.gateway, second.sessionId, 'searching the web', { taskId: 'task-old' });
  await settle();
  assert.equal(device.of('activity').length, 0, 'the handed-off turn\'s work is not the new turn\'s');
  first.release();
  await device.next('alert');
  activity(pager.gateway, second.sessionId, 'reading a file');
  assert.deepEqual(await device.next('activity'), { type: 'activity', turnId: 'turn-second-01', agentId: 'blair', activity: 'reading a file' });
  second.release();
  await device.next('reply');
  await device.close();
});
