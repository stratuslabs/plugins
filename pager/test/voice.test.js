import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_SPEECH_BYTES } from '../lib/adapter.js';
import { parsePagerConfig } from '../lib/config.js';
import { connectDevice, fakeGateway, fakeSpeech, startPager } from './helpers.js';

// The speech providers, voice picking and shaping are @stratusagent/speech's,
// tested there. These are the pager's side: its config and how it streams.

test('config: elevenlabs falls back to say on a Mac by default and nowhere else; speaker shaping is on by default', () => {
  const base = { devices: { p: { tokenSha256: 'a'.repeat(64), agents: ['blair'] } }, speech: { stt: { provider: 'fake' }, tts: { provider: 'elevenlabs' } } };
  const mac = parsePagerConfig(base, { platform: 'darwin' });
  assert.equal(mac.speech.tts.fallback, 'local');
  assert.deepEqual(mac.speech.speaker, { highPassHz: 250, compress: true });
  assert.equal(parsePagerConfig(base, { platform: 'linux' }).speech.tts.fallback, 'none');
  assert.throws(() => parsePagerConfig({ ...base, speech: { ...base.speech, tts: { provider: 'elevenlabs', fallback: 'local' } } }, { platform: 'linux' }), /fallback "local" uses macOS `say`/);
  const tuned = parsePagerConfig({ ...base, speech: { ...base.speech, speaker: { highPassHz: 0, compress: false } }, agents: { blair: { voice: 'xi-1', fallbackVoice: 'Ava (Premium)' } } }, { platform: 'darwin' });
  assert.deepEqual(tuned.speech.speaker, { highPassHz: 0, compress: false });
  assert.equal(tuned.settings('blair').fallbackVoice, 'Ava (Premium)');
});

test('streamed speech: speak.start without a total, audio forwarded as it comes, cut at 60 s, then speak.end', async (t) => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const speech = fakeSpeech();
  speech.tts = async () => (async function* stream() {
    yield Buffer.alloc(8000, 1);
    await gate;
    for (let sent = 8000; sent < MAX_SPEECH_BYTES + 64_000; sent += 64_000) yield Buffer.alloc(64_000, 1);
  })();
  const pager = await startPager({ speech });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  device.send({ type: 'listen.start', turnId: 'turn-0001', agentId: 'blair' });
  device.sendAudio(Buffer.alloc(3200, 7));
  device.send({ type: 'listen.stop', turnId: 'turn-0001' });
  const start = await device.next('speak.start');
  assert.equal(start.bytes, undefined, 'streamed: the total is not known');
  for (let i = 0; i < 100 && device.audio.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(device.audio.length > 0, 'the first audio arrives before the rest is made');
  assert.equal(device.of('speak.end').length, 0);
  release();
  await device.next('speak.end');
  assert.equal(Buffer.concat(device.audio).length, MAX_SPEECH_BYTES);
  await device.close();
});

test('streamed speech that fails before any audio, with no fallback, is tts_failed', async (t) => {
  const speech = fakeSpeech();
  speech.tts = async () => (async function* stream() {
    throw new Error('ElevenLabs stopped');
  })();
  const pager = await startPager({ speech });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  device.send({ type: 'listen.start', turnId: 'turn-0001', agentId: 'blair' });
  device.sendAudio(Buffer.alloc(3200, 7));
  device.send({ type: 'listen.stop', turnId: 'turn-0001' });
  assert.equal((await device.next('error')).code, 'tts_failed');
  assert.equal(device.of('speak.start').length, 0);
  await device.close();
});

test("a reply is spoken in the agent's soul voice, and the block's own per-agent voice still wins", async (t) => {
  const voice = { provider: 'elevenlabs', id: 'yj30vwTGJxSHezdAGsv9', fallback: 'Samantha' };
  const gateway = fakeGateway({ agents: [{ id: 'blair', name: 'Blair', voice }, { id: 'scout', name: 'Scout' }] });
  const speech = fakeSpeech();
  const pager = await startPager({ gateway, speech, config: { agents: { scout: { voice: 'scout-own' } } } });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  await device.next('welcome');
  for (const [turnId, agentId] of [['turn-0001', 'blair'], ['turn-0002', 'scout']]) {
    device.send({ type: 'listen.start', turnId, agentId });
    device.sendAudio(Buffer.alloc(3200, 7));
    device.send({ type: 'listen.stop', turnId });
    await device.next('speak.end');
  }
  const [blair, scout] = speech.calls.tts.map((call) => call.options);
  assert.deepEqual(blair.agentVoice, voice);
  assert.equal(blair.voice, undefined);
  assert.equal(scout.agentVoice, undefined);
  assert.equal(scout.voice, 'scout-own');
  await device.close();
});
