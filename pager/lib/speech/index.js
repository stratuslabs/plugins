/**
 * Speech behind two small functions, so a provider is one file here:
 *
 *   stt(pcm16le Buffer, { agentId, sampleRate: 16000, language? }) => Promise<{ text }>
 *   tts(text, { agentId, voice?, fallbackVoice?, sampleRate: 16000 })
 *     => Promise<Buffer | AsyncIterable<Buffer>>   // pcm16le mono, whole or streamed
 *
 * A streaming provider (ElevenLabs) has a fallback: when it fails before
 * its first audio, the turn is spoken with local `say` instead and a
 * warning is logged, so the pager never goes silent over a network blip,
 * a used-up quota or a bad voice id. One that fails partway ends where it
 * stopped, with a warning.
 *
 * `deps` carries what providers need from outside: `secretsFor(agentId)`
 * and `allSecrets()` for keys, `agentIds` for picking local voices, `log`
 * and `warn`, and `run`/`fetch` replacements for tests.
 */
import { createElevenLabsTts } from './elevenlabs.js';
import { createFakeStt, createFakeTts } from './fake.js';
import { createLocalStt, createLocalTts, runProgram } from './local.js';
import { createOpenAiStt, createOpenAiTts } from './openai.js';
import { createVoicePicker } from './voices.js';

const STT = { local: createLocalStt, openai: createOpenAiStt, fake: createFakeStt };

const errorText = (error) => (error instanceof Error ? error.message : String(error));

/** Any result as an async iterator of chunks. */
const chunksOf = (result) => (Buffer.isBuffer(result) ? [result][Symbol.iterator]() : result[Symbol.asyncIterator]());

/**
 * `primary` with `fallback` behind it: used when `primary` throws, or its
 * stream fails or ends before any audio.
 */
export const withFallback = (primary, fallback, { name, warn = () => {} }) => async (text, options = {}) => {
  const viaFallback = (why) => {
    warn(`pager: ${name} failed for ${options.agentId}, so this turn is spoken with local say: ${why}`);
    return fallback(text, { ...options, voice: options.fallbackVoice });
  };
  let source;
  try {
    source = await primary(text, options);
  } catch (error) {
    return viaFallback(errorText(error));
  }
  const iterator = chunksOf(source);
  let first;
  try {
    first = await iterator.next();
  } catch (error) {
    return viaFallback(errorText(error));
  }
  if (first.done || first.value.length === 0) {
    await iterator.return?.();
    return viaFallback('it sent no audio');
  }
  return (async function* rest() {
    try {
      yield first.value;
      for (;;) {
        let next;
        try {
          next = await iterator.next();
        } catch (error) {
          warn(`pager: ${name} stopped partway for ${options.agentId}, so the rest of this reply isn't spoken: ${errorText(error)}`);
          return;
        }
        if (next.done) return;
        yield next.value;
      }
    } finally {
      await iterator.return?.();
    }
  })();
};

export const createSpeech = (speech, deps = {}) => {
  const run = deps.run ?? runProgram;
  // Local voices are picked once, for every agent the pager carries, so
  // agents without a voice of their own still sound different.
  const picker = createVoicePicker({ run, agentIds: deps.agentIds ?? [], language: speech.tts.language, log: deps.log, warn: deps.warn });
  const local = () => createLocalTts({ ...speech.tts, voice: undefined }, { ...deps, run, pickVoice: picker.voiceFor });
  const tts = {
    local: () => createLocalTts(speech.tts, { ...deps, run, pickVoice: picker.voiceFor }),
    openai: () => createOpenAiTts(speech.tts, deps),
    fake: () => createFakeTts(speech.tts, deps),
    elevenlabs: () => {
      const primary = createElevenLabsTts(speech.tts, deps);
      return speech.tts.fallback === 'local'
        ? withFallback(primary, local(), { name: 'ElevenLabs', warn: deps.warn })
        : primary;
    },
  }[speech.tts.provider]();
  return {
    stt: STT[speech.stt.provider](speech.stt, deps),
    tts,
  };
};
