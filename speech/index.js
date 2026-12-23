/**
 * @stratusagent/speech: the speech that Stratus voice plugins share.
 *
 * whisper.cpp and OpenAI for speech-to-text; macOS `say`, OpenAI and
 * streamed ElevenLabs (with the `say` fallback) for text-to-speech; 16 kHz
 * mono PCM in and out, whole or streamed. An agent's voice comes from its
 * soul's `voice:` block, and a provider's key from the agent's credentials
 * or the calling plugin's channel secrets. This is a library, not a plugin:
 * it registers nothing and has no config block of its own.
 */
export { createSpeech, resolveVoice, withFallback, SOUL_PROVIDERS } from './lib/speech.js';
export { parseSpeechSettings, STT_PROVIDERS, TTS_PROVIDERS } from './lib/settings.js';
export { createSpeakerShaper, DEFAULT_HIGH_PASS_HZ } from './lib/shaping.js';
export { BYTES_PER_SECOND, pcmFromWav, resample, SAMPLE_RATE, tone, wavFromPcm } from './lib/wav.js';
export { assignVoices, createVoicePicker, parseSayVoices, PREMIUM_HINT } from './lib/voices.js';
export * as elevenlabs from './lib/elevenlabs.js';
export * as openai from './lib/openai.js';
export * as local from './lib/local.js';
export * as fake from './lib/fake.js';
