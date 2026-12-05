/**
 * Speech behind two small functions, so a provider is one file here:
 *
 *   stt(pcm16le Buffer, { agentId, sampleRate: 16000, language? }) => Promise<{ text }>
 *   tts(text, { agentId, voice?, sampleRate: 16000 }) => Promise<Buffer>   // pcm16le mono
 *
 * `deps` carries what providers need from outside: `secretsFor(agentId)`
 * for a provider with a key, and `run`/`fetch` replacements for tests.
 */
import { createFakeStt, createFakeTts } from './fake.js';
import { createLocalStt, createLocalTts } from './local.js';
import { createOpenAiStt, createOpenAiTts } from './openai.js';

const STT = { local: createLocalStt, openai: createOpenAiStt, fake: createFakeStt };
const TTS = { local: createLocalTts, openai: createOpenAiTts, fake: createFakeTts };

export const createSpeech = (speech, deps = {}) => ({
  stt: STT[speech.stt.provider](speech.stt, deps),
  tts: TTS[speech.tts.provider](speech.tts, deps),
});
