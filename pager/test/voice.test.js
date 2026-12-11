import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_SPEECH_BYTES } from '../lib/adapter.js';
import { parsePagerConfig } from '../lib/config.js';
import { createElevenLabsTts, DEFAULT_MODEL, elevenLabsKeyFor } from '../lib/speech/elevenlabs.js';
import { createSpeech, withFallback } from '../lib/speech/index.js';
import { createSpeakerShaper } from '../lib/speech/shaping.js';
import { assignVoices, createVoicePicker, parseSayVoices, PREMIUM_HINT } from '../lib/speech/voices.js';
import { tone } from '../lib/wav.js';
import { connectDevice, fakeSpeech, startPager } from './helpers.js';

const SAY_LIST = [
  'Albert              en_US    # Hello! My name is Albert.',
  'Ava (Premium)       en_US    # Hello! My name is Ava.',
  'Zoe (Premium)       en_US    # Hello! My name is Zoe.',
  'Evan (Enhanced)     en_US    # Hello! My name is Evan.',
  'Eddy (English (US)) en_US    # Hello! My name is Eddy.',
  'Samantha (English (US)) en_US    # Hello! My name is Samantha.',
  'Samantha (English (US)) en_US    # Hello! My name is Samantha.',
  'Zarvox              en_US    # Hello! My name is Zarvox.',
  'Daniel              en_GB    # Hello! My name is Daniel.',
  'Amélie              fr_CA    # Bonjour, je m’appelle Amélie.',
].join('\n');

test('say voices: tiers read from the names, novelty voices and duplicates dropped', () => {
  const voices = parseSayVoices(SAY_LIST);
  assert.deepEqual(voices.map((voice) => `${voice.name}/${voice.tier}`), [
    'Ava (Premium)/3', 'Zoe (Premium)/3', 'Evan (Enhanced)/2', 'Eddy (English (US))/0', 'Samantha (English (US))/1', 'Daniel/1', 'Amélie/1',
  ]);
});

test('voices: Premium first, a different one per agent, stable by agent id, the next tier only when the best runs out', () => {
  const voices = parseSayVoices(SAY_LIST);
  const two = assignVoices(voices, ['blair', 'mia']);
  assert.deepEqual(new Set([...two.values()].map((voice) => voice.tier)), new Set([3]));
  assert.notEqual(two.get('blair').name, two.get('mia').name);
  assert.deepEqual(assignVoices(voices, ['blair', 'mia']), two, 'the same every time');
  const four = assignVoices(voices, ['blair', 'mia', 'atlas', 'scout']);
  assert.equal(new Set([...four.values()].map((voice) => voice.name)).size, 4);
  assert.deepEqual(['blair', 'mia', 'atlas', 'scout'].map((id) => four.get(id).tier), [3, 3, 2, 1], 'the best voices go first, in config order');
  const six = assignVoices(voices, ['blair', 'mia', 'atlas', 'scout', 'nova', 'pixel']);
  assert.equal(six.get('nova').name, 'Daniel', 'another English locale before a lower tier');
  assert.equal(six.get('pixel').tier, 0, 'Eloquence only once every better voice is taken');
  const plain = parseSayVoices(SAY_LIST.split('\n').filter((line) => !/Premium|Enhanced/.test(line)).join('\n'));
  const three = assignVoices(plain, ['blair', 'mia', 'atlas']);
  assert.equal(three.get('blair').name, 'Samantha (English (US))', 'the one good standard voice goes to the first agent');
  assert.equal(assignVoices(voices, ['blair'], 'en_GB').get('blair').tier, 3, 'quality before accent');
  assert.equal(assignVoices(plain, ['blair'], 'en_GB').get('blair').name, 'Daniel', 'the exact locale first within a tier');
  assert.equal(assignVoices(voices, ['blair'], 'en_AU').get('blair').tier, 3, 'no en_AU voice: the best English one');
  assert.equal(assignVoices(voices, ['blair'], 'ja_JP').size, 0);
});

test('voices: a standard voice in another English locale beats a robotic Eloquence one', () => {
  // HQ's real list: no Premium or Enhanced voices, and Samantha is the only standard en_US one.
  const hq = parseSayVoices([
    'Eddy (English (US)) en_US    # Hello! My name is Eddy.',
    'Rocko (English (US)) en_US    # Hello! My name is Rocko.',
    'Sandy (English (US)) en_US    # Hello! My name is Sandy.',
    'Samantha (English (US)) en_US    # Hello! My name is Samantha.',
    'Daniel              en_GB    # Hello! My name is Daniel.',
    'Karen               en_AU    # Hello! My name is Karen.',
    'Moira               en_IE    # Hello! My name is Moira.',
  ].join('\n'));
  const picked = assignVoices(hq, ['blair', 'mia', 'atlas']);
  assert.equal(picked.get('blair').name, 'Samantha (English (US))', 'the exact locale still comes first within a tier');
  for (const id of ['mia', 'atlas']) {
    assert.equal(picked.get(id).tier, 1, `${id} gets a standard voice, not Eloquence`);
    assert.notEqual(picked.get(id).locale, 'en_US');
  }
  assert.notEqual(picked.get('mia').name, picked.get('atlas').name);
  const crowd = assignVoices(hq, ['blair', 'mia', 'atlas', 'scout', 'nova']);
  assert.equal(crowd.get('nova').tier, 0, 'Eloquence only once every standard English voice is taken');
});

test('the picker lists voices once, logs each pick, and says how to get a Premium voice only when there is none', async () => {
  const logs = [];
  let runs = 0;
  const run = async () => {
    runs += 1;
    return { stdout: SAY_LIST };
  };
  const picker = createVoicePicker({ run, agentIds: ['blair', 'mia'], log: (line) => logs.push(line) });
  const blair = await picker.voiceFor('blair');
  await picker.voiceFor('mia');
  assert.equal(runs, 1);
  assert.match(blair, /\(Premium\)$/);
  assert.ok(logs.some((line) => line.startsWith('pager: blair speaks with the ') && line.endsWith('(Premium)')));
  assert.ok(!logs.some((line) => line.includes(PREMIUM_HINT)));

  const plain = [];
  const basic = createVoicePicker({ run: async () => ({ stdout: SAY_LIST.split('\n').filter((line) => !/Premium|Enhanced/.test(line)).join('\n') }), agentIds: ['blair'], log: (line) => plain.push(line) });
  assert.equal(await basic.voiceFor('blair'), 'Samantha (English (US))');
  assert.equal(plain.filter((line) => line.includes(PREMIUM_HINT)).length, 1);
});

test('local speech uses the picked voice for an agent without one, and the configured one otherwise', async () => {
  const calls = [];
  const run = async (file, args) => {
    if (args[0] === '-v' && args[1] === '?') return { stdout: SAY_LIST };
    calls.push(args[args.indexOf('-v') + 1]);
    const { writeFile } = await import('node:fs/promises');
    const { wavFromPcm } = await import('../lib/wav.js');
    await writeFile(args[args.indexOf('-o') + 1], wavFromPcm(tone({ seconds: 0.1 })));
    return { stdout: '' };
  };
  const { tts } = createSpeech({ stt: { provider: 'fake' }, tts: { provider: 'local' } }, { run, agentIds: ['blair', 'mia'] });
  await tts('Hi.', { agentId: 'blair' });
  await tts('Hi.', { agentId: 'mia', voice: 'Samantha' });
  assert.match(calls[0], /\(Premium\)$/);
  assert.equal(calls[1], 'Samantha');
});

test('the speaker shaping: bass cut, speech kept, the same whatever the chunking', () => {
  const rms = (pcm) => {
    let sum = 0;
    for (let offset = 0; offset < pcm.length; offset += 2) sum += pcm.readInt16LE(offset) ** 2;
    return Math.sqrt(sum / (pcm.length / 2));
  };
  const filterOnly = { compress: false };
  const bass = tone({ seconds: 0.5, hz: 60, volume: 0.5 });
  const voice = tone({ seconds: 0.5, hz: 1000, volume: 0.5 });
  assert.ok(rms(createSpeakerShaper(filterOnly)(bass)) < rms(bass) * 0.1, '60 Hz is cut hard');
  assert.ok(rms(createSpeakerShaper(filterOnly)(voice)) > rms(voice) * 0.95, '1 kHz passes');
  const loud = tone({ seconds: 0.5, hz: 1000, volume: 0.9 });
  const quiet = tone({ seconds: 0.5, hz: 1000, volume: 0.05 });
  const squeeze = (pcm) => rms(createSpeakerShaper({ highPassHz: 0 })(pcm));
  assert.ok(squeeze(loud) / squeeze(quiet) < rms(loud) / rms(quiet), 'loud and quiet end closer together');
  const whole = createSpeakerShaper()(voice);
  const chunked = createSpeakerShaper();
  const parts = [voice.subarray(0, 333), voice.subarray(333, 4001), voice.subarray(4001)].map((part) => chunked(part));
  assert.deepEqual(Buffer.concat(parts), whole, 'odd chunk boundaries change nothing');
});

const pcmStream = (chunks, { failAfter } = {}) => ({
  ok: true,
  status: 200,
  body: (async function* body() {
    for (const [index, chunk] of chunks.entries()) {
      if (failAfter === index) throw new Error('connection reset');
      yield chunk;
    }
  })(),
});

test('ElevenLabs: the streaming endpoint at 16 kHz PCM, the agent voice, the fast model, one key for every agent', async () => {
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ url, init });
    return pcmStream([Buffer.alloc(3200, 1), Buffer.alloc(3200, 2)]);
  };
  const secrets = { blair: { elevenlabsKey: 'xi-blair' }, mia: {} };
  const tts = createElevenLabsTts({}, { secretsFor: async (id) => secrets[id] ?? {}, allSecrets: async () => secrets, fetch });
  const chunks = [];
  for await (const chunk of await tts('Hello there.', { agentId: 'mia', voice: 'voice-mia' })) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).length, 6400);
  assert.equal(requests[0].url, 'https://api.elevenlabs.io/v1/text-to-speech/voice-mia/stream?output_format=pcm_16000');
  assert.equal(requests[0].init.headers['xi-api-key'], 'xi-blair', "mia has no key of her own: blair's serves");
  assert.deepEqual(JSON.parse(requests[0].init.body), { text: 'Hello there.', model_id: DEFAULT_MODEL });
  assert.equal(DEFAULT_MODEL, 'eleven_flash_v2_5');
  await assert.rejects(tts('Hi.', { agentId: 'mia' }), /no ElevenLabs voice for mia: set agents.mia.voice/);
  await assert.rejects(elevenLabsKeyFor({ secretsFor: async () => ({}), allSecrets: async () => ({}) }, 'mia'), /credential elevenlabs.apiKey and list it under credentials: in mia's soul, or as a pager channel secret/);
  const stored = { secretsFor: async () => ({}), allSecrets: async () => ({}), credentialFor: async (agentId, name) => (agentId === 'blair' && name === 'elevenlabs.apiKey' ? 'xi-stored' : undefined) };
  assert.equal(await elevenLabsKeyFor(stored, 'blair'), 'xi-stored', 'the stored credential, for an agent granted it');
  await assert.rejects(elevenLabsKeyFor({ ...stored, credentialFor: async () => { throw new Error('mia may not resolve elevenlabs.apiKey'); } }, 'mia'), /no ElevenLabs key for mia/);
  assert.equal(await elevenLabsKeyFor({ ...stored, secretsFor: async () => ({ elevenlabsKey: 'xi-channel' }) }, 'blair'), 'xi-channel', 'a channel secret comes first');
  const refused = createElevenLabsTts({}, { secretsFor: async () => ({ elevenlabsKey: 'k' }), fetch: async () => new Response('{"detail":"quota_exceeded"}', { status: 401 }) });
  await assert.rejects(refused('Hi.', { agentId: 'mia', voice: 'v' }), /ElevenLabs answered 401: \{"detail":"quota_exceeded"\}/);
});

test('the fallback: local say speaks the turn when ElevenLabs fails before any audio, with a warning; a failure partway ends the speech there', async () => {
  const warnings = [];
  const local = async (text, options) => {
    local.calls.push(options);
    return Buffer.alloc(1600, 9);
  };
  local.calls = [];
  const failing = withFallback(async () => {
    throw new Error('ElevenLabs answered 401');
  }, local, { name: 'ElevenLabs', warn: (line) => warnings.push(line) });
  const spoken = await failing('Hi.', { agentId: 'blair', voice: 'xi-voice', fallbackVoice: 'Ava (Premium)' });
  assert.equal(spoken.length, 1600);
  assert.equal(local.calls[0].voice, 'Ava (Premium)', "the agent's fallback voice, not its ElevenLabs id");
  assert.match(warnings[0], /ElevenLabs failed for blair, so this turn is spoken with local say: ElevenLabs answered 401/);

  const silent = withFallback(async () => pcmStream([]).body, local, { name: 'ElevenLabs', warn: (line) => warnings.push(line) });
  assert.equal((await silent('Hi.', { agentId: 'blair' })).length, 1600);
  assert.match(warnings.at(-1), /it sent no audio/);

  const partway = withFallback(async () => pcmStream([Buffer.alloc(100, 1), Buffer.alloc(100, 2)], { failAfter: 1 }).body, local, { name: 'ElevenLabs', warn: (line) => warnings.push(line) });
  const parts = [];
  for await (const chunk of await partway('Hi.', { agentId: 'blair' })) parts.push(chunk);
  assert.equal(Buffer.concat(parts).length, 100);
  assert.match(warnings.at(-1), /stopped partway for blair/);
});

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
