import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { HAND_OFF_SCREEN, wakeMoment, wakeNote } from '../lib/adapter.js';
import { parsePagerConfig } from '../lib/config.js';
import { connectDevice, fakeSpeech, newToken, sha, startPager, until } from './helpers.js';

const WAKE = 'w7f3a9c21';
// Saturday, December 5, 2026, 9:12 in New York.
const SATURDAY_MORNING = new Date('2026-12-05T14:12:00Z');

const wake = (device, { turnId = WAKE, agentId = 'blair', reason = 'power_on' } = {}) => device.send({ type: 'wake', turnId, agentId, reason });

/** A device owned by Dylan, with a fixed clock in New York. */
const ownedPager = async ({ greetOnWake, ...options } = {}) => {
  const token = newToken();
  const pager = await startPager({
    config: {
      timeZone: 'America/New_York',
      devices: { 'pager-1': { tokenSha256: sha(token), agents: ['blair', 'scout'], owner: 'Dylan', ...(greetOnWake === undefined ? {} : { greetOnWake }) } },
    },
    now: () => SATURDAY_MORNING,
    ...options,
  });
  return { pager, token };
};

test('the clock a greeting reads: time, weekday and part of the day, in the configured zone', () => {
  assert.deepEqual(wakeMoment(SATURDAY_MORNING, 'America/New_York'), { time: '9:12', weekday: 'Saturday', part: 'morning' });
  assert.deepEqual(wakeMoment(new Date('2026-12-05T19:05:00Z'), 'America/New_York'), { time: '2:05', weekday: 'Saturday', part: 'afternoon' });
  assert.deepEqual(wakeMoment(new Date('2026-12-05T23:30:00Z'), 'America/New_York'), { time: '6:30', weekday: 'Saturday', part: 'evening' });
  assert.deepEqual(wakeMoment(new Date('2026-12-06T03:05:00Z'), 'America/New_York'), { time: '10:05', weekday: 'Saturday', part: 'night' });
  assert.deepEqual(wakeMoment(SATURDAY_MORNING, 'UTC'), { time: '2:12', weekday: 'Saturday', part: 'afternoon' });
});

test('the wake note says nobody said it, gives the time and names the owner', () => {
  const note = wakeNote({ owner: 'Dylan', moment: { time: '9:12', weekday: 'Saturday', part: 'morning' } });
  assert.equal(note, "(Not something anyone said: the pager was just switched on. It's 9:12 on Saturday morning. "
    + "Greet Dylan in a few words, like 'Morning Dylan' or 'Morning, what are we working on?'. One short spoken sentence, nothing else.)");
  const late = wakeNote({ moment: { time: '11:40', weekday: 'Friday', part: 'night' } });
  assert.match(late, /It's 11:40 on Friday night\. Greet them in a few words, like 'Hey' or 'Hey, what are we working on\?'/);
});

test('wake: a greeting runs like a turn with no hearing: thinking, reply, speech, idle, dispatched once in the device session', async (t) => {
  const speech = fakeSpeech({ speechBytes: 20_000 });
  const { pager, token } = await ownedPager({ speech });
  t.after(() => pager.adapter.stop());
  pager.gateway.reply = () => 'Morning Dylan.';
  const device = await connectDevice(pager.url, 'pager-1', token);
  await device.next('welcome');
  wake(device);

  assert.deepEqual(await device.next('state'), { type: 'state', turnId: WAKE, agentId: 'blair', state: 'thinking' });
  assert.deepEqual(await device.next('reply'), { type: 'reply', turnId: WAKE, agentId: 'blair', screen: 'Morning Dylan.' });
  assert.equal((await device.next('state')).state, 'speaking');
  assert.equal((await device.next('speak.start')).turnId, WAKE);
  await device.next('speak.end');
  assert.equal((await device.next('state')).state, 'idle');

  assert.equal(device.of('transcript').length, 0, 'nothing was heard, so no transcript');
  assert.equal(speech.calls.stt.length, 0, 'no speech-to-text');
  assert.equal(pager.gateway.dispatches.length, 1);
  const dispatch = pager.gateway.dispatches[0];
  assert.equal(dispatch.sessionId, 'pager:blair:local:pager-1');
  assert.equal(dispatch.idempotencyKey, `pager:pager-1:${WAKE}`);
  assert.equal(dispatch.addressed, true);
  assert.equal(dispatch.userMessage, wakeNote({ owner: 'Dylan', moment: { time: '9:12', weekday: 'Saturday', part: 'morning' } }));
  assert.deepEqual(dispatch.metadata.conversation, { kind: 'direct', with: 'Dylan' });
  await device.close();
});

test('greetOnWake false answers idle at once and dispatches nothing; so does a reason from a later protocol', async (t) => {
  const { pager, token } = await ownedPager({ greetOnWake: false });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', token);
  await device.next('welcome');
  wake(device);
  assert.deepEqual(await device.next('state'), { type: 'state', turnId: WAKE, agentId: 'blair', state: 'idle' });
  assert.equal(pager.gateway.dispatches.length, 0);
  await device.close();

  const on = await ownedPager();
  t.after(() => on.pager.adapter.stop());
  const other = await connectDevice(on.pager.url, 'pager-1', on.token);
  await other.next('welcome');
  wake(other, { reason: 'charger_connected' });
  assert.equal((await other.next('state')).state, 'idle');
  assert.equal(on.pager.gateway.dispatches.length, 0);
  await other.close();
});

test('a wake turnId must start with w, and the agent must be one the device carries', async (t) => {
  const { pager, token } = await ownedPager();
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', token);
  await device.next('welcome');
  wake(device, { turnId: 'turn-0001' });
  assert.equal((await device.next('error')).code, 'turn_failed');
  wake(device, { agentId: 'mia' });
  assert.equal((await device.next('error')).code, 'agent_not_allowed');
  assert.equal(pager.gateway.dispatches.length, 0);
  await device.close();
});

test('a greeting never takes over a running turn: it gets busy, and the turn carries on', async (t) => {
  const { pager, token } = await ownedPager();
  t.after(() => pager.adapter.stop());
  let release;
  pager.gateway.reply = (input) => (input.idempotencyKey.endsWith('turn-0001')
    ? new Promise((resolve) => {
      release = () => resolve('Done.');
    })
    : 'Morning Dylan.');
  const device = await connectDevice(pager.url, 'pager-1', token);
  await device.next('welcome');
  device.send({ type: 'listen.start', turnId: 'turn-0001', agentId: 'blair' });
  device.sendAudio(Buffer.alloc(3200, 7));
  device.send({ type: 'listen.stop', turnId: 'turn-0001' });
  await until(() => release !== undefined, 'the turn to start');
  wake(device);
  const busy = await device.next('error');
  assert.deepEqual(busy, { type: 'error', code: 'busy', message: 'Busy', turnId: WAKE });
  release();
  assert.equal((await device.next('reply')).turnId, 'turn-0001');
  assert.equal(pager.gateway.dispatches.length, 1, 'no greeting was dispatched');
  await device.close();
});

test('push-to-talk during a greeting drops it: no busy, and the greeting never comes back as an alert', async (t) => {
  const { pager, token } = await ownedPager();
  t.after(() => pager.adapter.stop());
  let release;
  pager.gateway.reply = (input) => (input.idempotencyKey.endsWith(WAKE)
    ? new Promise((resolve) => {
      release = () => resolve('Morning Dylan.');
    })
    : 'Blair here.');
  const device = await connectDevice(pager.url, 'pager-1', token);
  await device.next('welcome');
  wake(device);
  await until(() => release !== undefined, 'the greeting to start');
  device.send({ type: 'listen.start', turnId: 'turn-0002', agentId: 'blair' });
  device.sendAudio(Buffer.alloc(3200, 7));
  device.send({ type: 'listen.stop', turnId: 'turn-0002' });
  assert.equal((await device.next('reply')).turnId, 'turn-0002');
  release();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(device.of('error').length, 0, 'not busy');
  assert.equal(device.of('reply').filter((frame) => frame.turnId === WAKE).length, 0);
  assert.equal(device.of('alert').length, 0, 'a late greeting is not an alert');
  await device.close();
});

test('a greeting slower than handOffAfterSeconds ends idle with no screen and no alert; a failed one ends idle with no error', async (t) => {
  const warnings = [];
  const { pager, token } = await ownedPager({ warnings });
  t.after(() => pager.adapter.stop());
  // Built with the default hand-off; a short one for this test.
  const slow = await startPager({
    config: { handOffAfterSeconds: 0.2, devices: { 'pager-1': { tokenSha256: sha(token), agents: ['blair'], owner: 'Dylan' } } },
    now: () => SATURDAY_MORNING,
  });
  t.after(() => slow.adapter.stop());
  let release;
  slow.gateway.reply = () => new Promise((resolve) => {
    release = () => resolve('Morning Dylan.');
  });
  const device = await connectDevice(slow.url, 'pager-1', token);
  await device.next('welcome');
  wake(device);
  assert.equal((await device.next('state')).state, 'thinking');
  assert.equal((await device.next('state')).state, 'idle');
  assert.equal(device.of('reply').length, 0, `no "${HAND_OFF_SCREEN}" for a greeting`);
  release();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(device.of('alert').length, 0);
  await device.close();

  pager.gateway.reply = () => ({ failed: 'The provider is down.' });
  const other = await connectDevice(pager.url, 'pager-1', token);
  await other.next('welcome');
  wake(other);
  assert.equal((await other.next('state')).state, 'thinking');
  assert.equal((await other.next('state')).state, 'idle');
  assert.equal(other.of('error').length, 0);
  assert.ok(warnings.some((line) => line.includes('the greeting failed')));
  await other.close();
});

test('config: greetOnWake is a boolean per device, on by default; timeZone must be a real zone', () => {
  const HASH = 'a'.repeat(64);
  const base = (device = {}, extra = {}) => ({
    devices: { 'pager-1': { tokenSha256: HASH, agents: ['blair'], ...device } },
    speech: { stt: { provider: 'fake' }, tts: { provider: 'fake' } },
    ...extra,
  });
  assert.equal(parsePagerConfig(base()).devices.get('pager-1').greetOnWake, true);
  assert.equal(parsePagerConfig(base({ greetOnWake: false })).devices.get('pager-1').greetOnWake, false);
  assert.throws(() => parsePagerConfig(base({ greetOnWake: 'no' })), /greetOnWake must be true or false/);
  assert.equal(parsePagerConfig(base()).timeZone, undefined);
  assert.equal(parsePagerConfig(base({}, { timeZone: 'Europe/London' })).timeZone, 'Europe/London');
  assert.throws(() => parsePagerConfig(base({}, { timeZone: 'Mars/Olympus' })), /timeZone must be an IANA time zone/);
});

const savedAlerts = async (pager) => JSON.parse(await readFile(path.join(pager.stateDirectory, 'devices', 'pager-1.json'), 'utf8').catch(() => '{"alerts":[]}')).alerts;

test('a greeting cut off by a dropped connection is dropped, never kept as an alert', async (t) => {
  const speech = fakeSpeech();
  let more;
  speech.tts = async () => (async function* stream() {
    yield Buffer.alloc(3_200, 1);
    await new Promise((resolve) => {
      more = resolve;
    });
    yield Buffer.alloc(3_200, 1);
  })();
  const logs = [];
  const { pager, token } = await ownedPager({ speech, logs });
  t.after(() => pager.adapter.stop());
  pager.gateway.reply = () => 'Morning Dylan.';
  const device = await connectDevice(pager.url, 'pager-1', token);
  await device.next('welcome');
  wake(device);
  await device.next('speak.start');
  await until(() => more !== undefined, 'the greeting to wait for its next chunk');
  await device.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  more();
  await until(() => logs.some((line) => line.includes(WAKE) && line.includes('dropped')), 'the greeting to be dropped');
  assert.deepEqual(await savedAlerts(pager), []);
});

test('a greeting ready after the device left is dropped, never kept as an alert', async (t) => {
  let release;
  const logs = [];
  const { pager, token } = await ownedPager({ logs });
  t.after(() => pager.adapter.stop());
  pager.gateway.reply = () => new Promise((resolve) => {
    release = () => resolve('Morning Dylan.');
  });
  const device = await connectDevice(pager.url, 'pager-1', token);
  await device.next('welcome');
  wake(device);
  await until(() => release !== undefined, 'the greeting to start');
  await device.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  await until(() => logs.some((line) => line.includes(WAKE) && line.includes('dropped')), 'the greeting to be dropped');
  assert.deepEqual(await savedAlerts(pager), []);
});
