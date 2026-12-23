import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createFakeStt, createFakeTts } from '../lib/fake.js';
import { createLocalStt, createLocalTts } from '../lib/local.js';
import { createOpenAiStt, createOpenAiTts } from '../lib/openai.js';
import { pcmFromWav, resample, tone, wavFromPcm } from '../lib/wav.js';
import { tempDir } from './helpers.js';

const argAfter = (args, flag) => args[args.indexOf(flag) + 1];

test('WAV: round trip, data found past extra chunks, anything but 16-bit mono refused', () => {
  const pcm = tone({ seconds: 0.1 });
  assert.deepEqual(pcmFromWav(wavFromPcm(pcm)), { pcm, sampleRate: 16_000 });
  const withList = wavFromPcm(pcm);
  const list = Buffer.concat([Buffer.from('LIST'), Buffer.from([4, 0, 0, 0]), Buffer.from('INFO')]);
  const shifted = Buffer.concat([withList.subarray(0, 36), list, withList.subarray(36)]);
  assert.deepEqual(pcmFromWav(shifted).pcm, pcm);
  const stereo = wavFromPcm(pcm);
  stereo.writeUInt16LE(2, 22);
  assert.throws(() => pcmFromWav(stereo), /expected 16-bit mono PCM/);
  assert.throws(() => pcmFromWav(Buffer.from('nope')), /not a WAV file/);
});

test('resample: 24 kHz to 16 kHz keeps the length in time', () => {
  const at24 = tone({ seconds: 1, sampleRate: 24_000 });
  assert.equal(resample(at24, 24_000, 16_000).length, 32_000);
  assert.equal(resample(at24, 16_000, 16_000), at24);
});

test('local speech-to-text: whisper-cli on a private temp WAV, the transcript read back, every file removed', async () => {
  const scratchBase = await tempDir();
  const calls = [];
  const run = async (file, args) => {
    calls.push({ file, args });
    const wav = await readFile(argAfter(args, '-f'));
    assert.equal(pcmFromWav(wav).pcm.length, 3200);
    await writeFile(`${argAfter(args, '-of')}.txt`, ' Send the quote\n to Acme. \n');
  };
  const stt = createLocalStt({ model: '/models/ggml-base.en.bin' }, { run, scratchBase });
  assert.deepEqual(await stt(Buffer.alloc(3200, 1), {}), { text: 'Send the quote to Acme.' });
  assert.equal(calls[0].file, 'whisper-cli');
  assert.equal(argAfter(calls[0].args, '-m'), '/models/ggml-base.en.bin');
  assert.equal(argAfter(calls[0].args, '-l'), 'en');
  assert.ok(calls[0].args.includes('-nt'));
  assert.deepEqual(await readdir(scratchBase), [], 'nothing left behind');

  const failing = createLocalStt({ model: '/m.bin', binary: '/opt/whisper/bin/whisper-cli' }, { run: async () => { throw new Error('whisper-cli exited with 1'); }, scratchBase });
  await assert.rejects(failing(Buffer.alloc(10)), /exited with 1/);
  assert.deepEqual(await readdir(scratchBase), [], 'nothing left behind after a failure either');
});

test('local text-to-speech: say reads the text from a file, with the voice, and its WAV becomes 16 kHz PCM', async () => {
  const scratchBase = await tempDir();
  const calls = [];
  const run = async (file, args) => {
    calls.push({ file, args, text: await readFile(argAfter(args, '-f'), 'utf8') });
    // say may write another rate and extra chunks; both are handled.
    const wav = wavFromPcm(tone({ seconds: 0.5, sampleRate: 22_050 }), 22_050);
    await writeFile(argAfter(args, '-o'), wav);
  };
  const tts = createLocalTts({}, { run, scratchBase });
  const pcm = await tts('-v starts with a dash', { voice: 'Samantha' });
  assert.equal(pcm.length, 16_000, 'half a second at 16 kHz');
  assert.equal(calls[0].file, 'say');
  assert.ok(calls[0].args.includes('--data-format=LEI16@16000'));
  assert.equal(argAfter(calls[0].args, '-v'), 'Samantha');
  assert.equal(calls[0].text, '-v starts with a dash', 'the text never reaches the command line');
  assert.ok(!calls[0].args.includes('-v starts with a dash'));
  assert.deepEqual(await readdir(scratchBase), []);
});

test('local text-to-speech for real on macOS', { skip: process.platform !== 'darwin' }, async () => {
  const tts = createLocalTts({});
  const pcm = await tts('Hello from the pager.', {});
  assert.ok(pcm.length > 16_000, `got ${pcm.length} bytes`);
  assert.equal(pcm.length % 2, 0);
});

test('OpenAI speech: the key is the channel secret, read per call, and a missing one says how to store it', async () => {
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ url, init });
    if (url.endsWith('/audio/transcriptions')) {
      return Response.json({ text: ' Call Sam. ' });
    }
    return new Response(tone({ seconds: 0.3, sampleRate: 24_000 }));
  };
  let key = 'sk-test';
  const secretsFor = async (agentId) => (agentId === 'blair' && key ? { openaiKey: key } : {});
  const stt = createOpenAiStt({}, { secretsFor, fetch, channel: 'pager' });
  const tts = createOpenAiTts({ voice: 'nova' }, { secretsFor, fetch, channel: 'pager' });
  assert.deepEqual(await stt(Buffer.alloc(320), { agentId: 'blair' }), { text: 'Call Sam.' });
  assert.equal(requests[0].url, 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(requests[0].init.headers.authorization, 'Bearer sk-test');
  assert.equal(requests[0].init.body.get('model'), 'gpt-4o-mini-transcribe');
  const pcm = await tts('Hi.', { agentId: 'blair' });
  assert.equal(pcm.length, 0.3 * 16_000 * 2);
  const body = JSON.parse(requests[1].init.body);
  assert.deepEqual(body, { model: 'gpt-4o-mini-tts', voice: 'nova', input: 'Hi.', response_format: 'pcm' });
  await tts('Hi.', { agentId: 'blair', voice: 'onyx' });
  assert.equal(JSON.parse(requests[2].init.body).voice, 'onyx', "the agent's own voice wins");
  key = undefined;
  await assert.rejects(stt(Buffer.alloc(2), { agentId: 'blair' }), /stratus channel set pager --agent blair openaiKey/);
  await assert.rejects(stt(Buffer.alloc(2), { agentId: 'scout' }), /no OpenAI key for scout/);
});

test('OpenAI speech: an error answer is named, and a slow one times out', async () => {
  const secretsFor = async () => ({ openaiKey: 'sk-test' });
  const stt = createOpenAiStt({}, { secretsFor, fetch: async () => new Response('{"error":"bad key"}', { status: 401 }) });
  await assert.rejects(stt(Buffer.alloc(2), { agentId: 'blair' }), /OpenAI answered 401: \{"error":"bad key"\}/);
  const hang = (url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  const slow = createOpenAiTts({ timeoutMs: 1000 }, { secretsFor, fetch: hang });
  await assert.rejects(slow('Hi.', { agentId: 'blair' }), /OpenAI took longer than 1 s/);
});

test('OpenAI speech: an answer whose body stalls after the headers still times out, for hearing and for speaking', { timeout: 10_000 }, async () => {
  const secretsFor = async () => ({ openaiKey: 'sk-test' });
  // Headers arrive at once; the body never does, and erroring it on abort is
  // what fetch does to a body still being read.
  const stalls = async (url, { signal }) => new Response(new ReadableStream({
    start(controller) {
      signal.addEventListener('abort', () => controller.error(new Error('aborted')));
    },
  }), { status: 200 });
  const stt = createOpenAiStt({ timeoutMs: 300 }, { secretsFor, fetch: stalls });
  await assert.rejects(stt(Buffer.alloc(2), { agentId: 'blair' }), /OpenAI took longer than/);
  const tts = createOpenAiTts({ timeoutMs: 300 }, { secretsFor, fetch: stalls });
  await assert.rejects(tts('Hi.', { agentId: 'blair' }), /OpenAI took longer than/);
});

test('fake speech: a fixture is heard as its sidecar text, silence as nothing, other audio as a sentence; speech is a tone', async () => {
  const fixtures = await tempDir();
  const pcm = tone({ seconds: 0.2, hz: 330 });
  await writeFile(path.join(fixtures, 'question.wav'), wavFromPcm(pcm));
  await writeFile(path.join(fixtures, 'question.txt'), 'What is on my list today?\n');
  await writeFile(path.join(fixtures, 'no-sidecar.wav'), wavFromPcm(tone({ seconds: 0.1 })));
  const stt = createFakeStt({ fixtures });
  assert.deepEqual(await stt(pcm), { text: 'What is on my list today?' });
  assert.deepEqual(await stt(Buffer.alloc(640)), { text: '' });
  assert.match((await stt(tone({ seconds: 1 }))).text, /1.0 seconds of audio/);
  assert.equal((await createFakeTts()('anything')).length, 16_000);
});
