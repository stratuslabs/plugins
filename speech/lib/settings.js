/**
 * The host's speech settings, from a plugin's `speech` config block:
 *
 *   { stt?: { provider, model?, binary?, language?, baseUrl?, fixtures?, timeoutMs? },
 *     tts?: { provider, model?, binary?, language?, voice?, baseUrl?, timeoutMs?, fallback? },
 *     speaker?: { highPassHz?, compress? } }
 *
 * These are the host's: where whisper.cpp's model is, which provider an
 * agent without a soul `voice:` speaks with, the small-speaker shaping. How
 * an agent sounds is its soul's `voice:` block (see `resolveVoice`).
 *
 * `fail(message)` throws the calling plugin's own error, so a bad block is
 * reported as that plugin's. `platform` is `process.platform` unless a test
 * says otherwise.
 */
import { isAbsolute } from 'node:path';
import { DEFAULT_HIGH_PASS_HZ } from './shaping.js';

export const STT_PROVIDERS = ['local', 'openai', 'fake'];
export const TTS_PROVIDERS = ['local', 'openai', 'elevenlabs', 'fake'];

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const defaultFail = (message) => {
  throw new Error(message);
};

export const parseSpeechSettings = (value, { platform = process.platform, fail = defaultFail } = {}) => {
  const number = (entry, where, { min, max }) => {
    if (typeof entry !== 'number' || !Number.isFinite(entry) || entry < min || entry > max) {
      fail(`${where} must be a number from ${min} to ${max}; got ${JSON.stringify(entry)}.`);
    }
    return entry;
  };
  if (value !== undefined && !isObject(value)) {
    fail('speech must be an object with stt and tts.');
  }
  const side = (raw, which, providers) => {
    if (raw !== undefined && !isObject(raw)) {
      fail(`speech.${which} must be an object like { "provider": "local" }.`);
    }
    const entry = { provider: 'local', ...(raw ?? {}) };
    if (!providers.includes(entry.provider)) {
      fail(`speech.${which}.provider must be one of ${providers.join(', ')}; got ${JSON.stringify(entry.provider)}.`);
    }
    for (const key of ['model', 'binary', 'language', 'voice', 'baseUrl', 'fixtures', 'fallback']) {
      if (entry[key] !== undefined && (typeof entry[key] !== 'string' || entry[key].trim().length === 0)) {
        fail(`speech.${which}.${key} must be a non-empty string.`);
      }
    }
    if (entry.timeoutMs !== undefined) {
      number(entry.timeoutMs, `speech.${which}.timeoutMs`, { min: 1000, max: 600_000 });
    }
    if (entry.fallback !== undefined && !['local', 'none'].includes(entry.fallback)) {
      fail(`speech.${which}.fallback must be "local" or "none"; got ${JSON.stringify(entry.fallback)}.`);
    }
    return entry;
  };
  const stt = side(value?.stt, 'stt', STT_PROVIDERS);
  const tts = side(value?.tts, 'tts', TTS_PROVIDERS);
  if (stt.provider === 'local' && stt.model === undefined) {
    fail('speech.stt.model is required for the local provider: the path to a whisper.cpp model, like ~/models/ggml-base.en.bin.');
  }
  if (stt.provider === 'local' && !isAbsolute(stt.model.replace(/^~(?=\/)/, '/'))) {
    fail(`speech.stt.model must be an absolute path (~/ is allowed); got ${JSON.stringify(stt.model)}.`);
  }
  if (tts.provider === 'local' && platform !== 'darwin') {
    fail('speech.tts.provider "local" uses macOS `say`, which this machine does not have. Use "openai" or "elevenlabs" here.');
  }
  if (tts.provider === 'elevenlabs') {
    // Falling back to say keeps a device talking through an outage; it
    // needs a Mac, so elsewhere a failed turn is a tts_failed.
    tts.fallback ??= platform === 'darwin' ? 'local' : 'none';
    if (tts.fallback === 'local' && platform !== 'darwin') {
      fail('speech.tts.fallback "local" uses macOS `say`, which this machine does not have. Use "none" here.');
    }
  }
  const speaker = { highPassHz: DEFAULT_HIGH_PASS_HZ, compress: true };
  if (value?.speaker !== undefined) {
    if (!isObject(value.speaker)) {
      fail('speech.speaker must be { "highPassHz": 250, "compress": true }.');
    }
    if (value.speaker.highPassHz !== undefined) speaker.highPassHz = number(value.speaker.highPassHz, 'speech.speaker.highPassHz', { min: 0, max: 2000 });
    if (value.speaker.compress !== undefined) {
      if (typeof value.speaker.compress !== 'boolean') fail('speech.speaker.compress must be true or false.');
      speaker.compress = value.speaker.compress;
    }
  }
  return { stt, tts, speaker };
};
