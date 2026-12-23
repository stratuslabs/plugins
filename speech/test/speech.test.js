import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import test from 'node:test';
import * as speechPackage from '../index.js';
import { createSpeech, parseSpeechSettings, resolveVoice, tone, wavFromPcm } from '../index.js';

/** A `say` stand-in: records the voice it was asked for and writes a short WAV. */
const fakeSay = () => {
  const voices = [];
  const run = async (file, args) => {
    if (args[0] === '-v' && args[1] === '?') return { stdout: 'Ava (Premium)       en_US    # Hello! My name is Ava.' };
    voices.push(args.includes('-v') ? args[args.indexOf('-v') + 1] : undefined);
    await writeFile(args[args.indexOf('-o') + 1], wavFromPcm(tone({ seconds: 0.05 })));
    return { stdout: '' };
  };
  return { run, voices };
};

/** A fetch that answers ElevenLabs with a stream and OpenAI with 24 kHz PCM, recording each request. */
const fakeFetch = () => {
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body), headers: init.headers });
    if (url.includes('elevenlabs')) {
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(320)); controller.close(); } }));
    }
    return new Response(tone({ seconds: 0.05, sampleRate: 24_000 }));
  };
  return { fetch, requests };
};

const drain = async (result) => {
  if (Buffer.isBuffer(result)) return result;
  const parts = [];
  for await (const chunk of result) parts.push(chunk);
  return Buffer.concat(parts);
};

const ELEVEN = { provider: 'elevenlabs', id: 'yj30vwTGJxSHezdAGsv9', model: 'eleven_multilingual_v2', fallback: 'Samantha' };

test('resolveVoice: a plugin override first, then the soul, then the plugin default', () => {
  assert.deepEqual(resolveVoice({ agentVoice: ELEVEN }, 'local'), {
    provider: 'elevenlabs', voice: 'yj30vwTGJxSHezdAGsv9', model: 'eleven_multilingual_v2', fallbackVoice: 'Samantha',
  });
  // The plugin's own per-agent voice is a voice of the plugin's provider, and wins while plugins move over.
  assert.deepEqual(resolveVoice({ agentVoice: ELEVEN, voice: 'old-id' }, 'elevenlabs'), { provider: 'elevenlabs', voice: 'old-id', fallbackVoice: 'Samantha' });
  assert.deepEqual(resolveVoice({ agentVoice: ELEVEN, fallbackVoice: 'Ava' }, 'local').fallbackVoice, 'Ava');
  assert.deepEqual(resolveVoice({}, 'local'), { provider: 'local' });
  assert.deepEqual(resolveVoice(undefined, 'openai'), { provider: 'openai' });
  // Half a voice is no voice: core refuses one, and this never guesses the other half.
  assert.deepEqual(resolveVoice({ agentVoice: { provider: 'elevenlabs' } }, 'local'), { provider: 'local' });
});

test('one host, agents with different soul voices: each speaks with its own provider, voice and model', async () => {
  const say = fakeSay();
  const net = fakeFetch();
  const settings = parseSpeechSettings({ stt: { provider: 'fake' }, tts: { provider: 'local' } }, { platform: 'darwin' });
  const { tts } = createSpeech(settings, {
    run: say.run,
    fetch: net.fetch,
    platform: 'darwin',
    agentIds: ['blair', 'mia', 'scout'],
    credentialFor: async (agentId, name) => (agentId === 'blair' && name === 'elevenlabs.apiKey' ? 'xi-blair' : undefined),
    secretsFor: async (agentId) => (agentId === 'mia' ? { openaiKey: 'sk-mia' } : {}),
  });

  assert.ok((await drain(await tts('Hi.', { agentId: 'blair', agentVoice: ELEVEN }))).length > 0);
  assert.match(net.requests[0].url, /\/v1\/text-to-speech\/yj30vwTGJxSHezdAGsv9\/stream/);
  assert.equal(net.requests[0].body.model_id, 'eleven_multilingual_v2', "the soul's model");
  assert.equal(net.requests[0].headers['xi-api-key'], 'xi-blair', "blair's own credential");

  await drain(await tts('Hi.', { agentId: 'mia', agentVoice: { provider: 'openai', id: 'nova' } }));
  assert.equal(net.requests[1].url, 'https://api.openai.com/v1/audio/speech');
  assert.equal(net.requests[1].body.voice, 'nova');
  assert.equal(net.requests[1].body.model, 'gpt-4o-mini-tts', "openai's default model, not the host's local settings");

  // No soul voice: the host's provider, with the voice picked for the agent.
  await drain(await tts('Hi.', { agentId: 'scout' }));
  assert.deepEqual(say.voices, ['Ava (Premium)']);
  // A soul voice on the host's own provider.
  await drain(await tts('Hi.', { agentId: 'scout', agentVoice: { provider: 'local', id: 'Samantha' } }));
  assert.equal(say.voices.at(-1), 'Samantha');
});

test("a soul voice whose provider fails falls back to say with the soul's fallback voice", async () => {
  const say = fakeSay();
  const warnings = [];
  const settings = parseSpeechSettings({ stt: { provider: 'fake' }, tts: { provider: 'local' } }, { platform: 'darwin' });
  const { tts } = createSpeech(settings, {
    run: say.run,
    fetch: async () => new Response('{"detail":"quota_exceeded"}', { status: 401 }),
    platform: 'darwin',
    channel: 'os',
    credentialFor: async () => 'xi-key',
    warn: (line) => warnings.push(line),
  });
  assert.ok((await drain(await tts('Hi.', { agentId: 'blair', agentVoice: ELEVEN }))).length > 0);
  assert.equal(say.voices.at(-1), 'Samantha');
  assert.match(warnings[0], /^os: ElevenLabs failed for blair, so this turn is spoken with local say: ElevenLabs answered 401/);
});

test('a soul provider this host cannot speak with is said once, and the agent speaks with the host provider', async () => {
  const net = fakeFetch();
  const warnings = [];
  const settings = parseSpeechSettings({ stt: { provider: 'fake' }, tts: { provider: 'openai' } }, { platform: 'linux' });
  const { tts } = createSpeech(settings, {
    fetch: net.fetch,
    platform: 'linux',
    channel: 'pager',
    secretsFor: async () => ({ openaiKey: 'sk' }),
    warn: (line) => warnings.push(line),
  });
  await drain(await tts('Hi.', { agentId: 'blair', agentVoice: { provider: 'azure', id: 'en-US-Ava' } }));
  await drain(await tts('Hi.', { agentId: 'blair', agentVoice: { provider: 'azure', id: 'en-US-Ava' } }));
  await drain(await tts('Hi.', { agentId: 'mia', agentVoice: { provider: 'local', id: 'Samantha' } }));
  assert.equal(net.requests.length, 3);
  assert.ok(net.requests.every((request) => request.body.voice === 'alloy'), "the host provider's default voice, not an id meant for another provider");
  assert.equal(warnings.length, 2, 'once per agent and provider');
  assert.match(warnings[0], /^pager: blair's soul names the voice provider "azure", which isn't one this plugin speaks with \(elevenlabs, openai, local\), so it speaks with openai instead$/);
  assert.match(warnings[1], /mia's soul names the voice provider "local", which needs macOS `say`/);
});

test('a soul voice for ElevenLabs off a Mac has no say fallback, so its failure is the turn\'s', async () => {
  const settings = parseSpeechSettings({ stt: { provider: 'fake' }, tts: { provider: 'openai' } }, { platform: 'linux' });
  const { tts } = createSpeech(settings, { platform: 'linux', fetch: async () => new Response('nope', { status: 500 }), credentialFor: async () => 'k' });
  await assert.rejects(tts('Hi.', { agentId: 'blair', agentVoice: ELEVEN }), /ElevenLabs answered 500/);
});

test('settings: the same block the pager has always taken, failing through the caller', () => {
  const mac = parseSpeechSettings({ stt: { provider: 'fake' }, tts: { provider: 'elevenlabs' } }, { platform: 'darwin' });
  assert.equal(mac.tts.fallback, 'local');
  assert.deepEqual(mac.speaker, { highPassHz: 250, compress: true });
  assert.equal(parseSpeechSettings({ stt: { provider: 'fake' }, tts: { provider: 'elevenlabs' } }, { platform: 'linux' }).tts.fallback, 'none');
  const fail = (message) => {
    throw new Error(`plugin-x: ${message}`);
  };
  // tts defaults to local, which only a Mac has: these say darwin so they test the same thing everywhere.
  const onMac = { platform: 'darwin', fail };
  assert.throws(() => parseSpeechSettings({ stt: { provider: 'local' } }, onMac), /^Error: plugin-x: speech.stt.model is required/);
  assert.throws(() => parseSpeechSettings({ stt: { provider: 'local', model: 'models/x.bin' } }, onMac), /must be an absolute path/);
  assert.throws(() => parseSpeechSettings({ stt: { provider: 'fake' }, tts: { provider: 'local' } }, { platform: 'linux', fail }), /uses macOS `say`/);
  assert.throws(() => parseSpeechSettings({ stt: { provider: 'fake' }, tts: { provider: 'azure' } }, onMac), /speech.tts.provider must be one of local, openai, elevenlabs, fake/);
  assert.throws(() => parseSpeechSettings({ stt: { provider: 'fake', timeoutMs: 5 } }, onMac), /speech.stt.timeoutMs must be a number from 1000 to 600000/);
  assert.throws(() => parseSpeechSettings({ stt: { provider: 'fake' }, speaker: { compress: 'yes' } }, onMac), /speech.speaker.compress must be true or false/);
});

test('the package entry exports what plugins use, with each provider under its own name', () => {
  for (const name of ['createSpeech', 'resolveVoice', 'withFallback', 'parseSpeechSettings', 'createSpeakerShaper', 'wavFromPcm', 'pcmFromWav', 'resample', 'createVoicePicker', 'SAMPLE_RATE']) {
    assert.ok(name in speechPackage, name);
  }
  assert.equal(speechPackage.elevenlabs.CREDENTIAL_NAME, 'elevenlabs.apiKey');
  assert.equal(typeof speechPackage.openai.createOpenAiTts, 'function');
  assert.equal(typeof speechPackage.local.runProgram, 'function');
  assert.equal(typeof speechPackage.fake.createFakeStt, 'function');
});
