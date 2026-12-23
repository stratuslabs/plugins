/**
 * Speech behind two small functions, so a provider is one file here:
 *
 *   stt(pcm16le Buffer, { agentId, sampleRate: 16000, language? }) => Promise<{ text }>
 *   tts(text, { agentId, agentVoice?, voice?, fallbackVoice?, sampleRate: 16000 })
 *     => Promise<Buffer | AsyncIterable<Buffer>>   // pcm16le mono, whole or streamed
 *
 * `agentVoice` is the agent's soul `voice:` block, as core carries it on the
 * agent definition (`{ provider, id, model?, fallback? }`): how the agent
 * sounds on every device. `voice` and `fallbackVoice` are a plugin's own
 * per-agent settings, kept as overrides while plugins move to the soul (see
 * `resolveVoice`).
 *
 * A streaming provider (ElevenLabs) has a fallback: when it fails before
 * its first audio, the turn is spoken with local `say` instead and a
 * warning is logged, so a device never goes silent over a network blip, a
 * used-up quota or a bad voice id. One that fails partway ends where it
 * stopped, with a warning.
 *
 * `deps` carries what providers need from outside: `channel` (the calling
 * plugin's channel name, for log lines and key hints), `credentialFor(agentId,
 * name)` for stored credentials, `secretsFor(agentId)` and `allSecrets()` for
 * the plugin's channel secrets, `agentIds` for picking local voices, `log` and
 * `warn`, and `run`/`fetch`/`platform` replacements for tests.
 */
import { createElevenLabsTts } from './elevenlabs.js';
import { createFakeStt, createFakeTts } from './fake.js';
import { createLocalStt, createLocalTts, runProgram } from './local.js';
import { createOpenAiStt, createOpenAiTts } from './openai.js';
import { createVoicePicker } from './voices.js';

const STT = { local: createLocalStt, openai: createOpenAiStt, fake: createFakeStt };

/** What a soul's `voice.provider` may name. `fake` is for tests and stays host-only. */
export const SOUL_PROVIDERS = ['elevenlabs', 'openai', 'local'];

const errorText = (error) => (error instanceof Error ? error.message : String(error));

/** Any result as an async iterator of chunks. */
const chunksOf = (result) => (Buffer.isBuffer(result) ? [result][Symbol.iterator]() : result[Symbol.asyncIterator]());

const defined = (entries) => Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));

/**
 * Which provider and voice speak for an agent, from the first that says:
 * 1. the plugin's own per-agent `voice`, a voice of the plugin's provider,
 *    kept as an override while plugins move to the soul;
 * 2. the soul's `voice:` block, provider, id and model together;
 * 3. the plugin's provider, with its own default voice.
 * The fallback voice is the plugin's `fallbackVoice`, then the soul's
 * `fallback`.
 */
export const resolveVoice = ({ agentVoice, voice, fallbackVoice } = {}, hostProvider) => {
  const fallback = fallbackVoice ?? agentVoice?.fallback;
  if (voice) {
    return defined({ provider: hostProvider, voice, fallbackVoice: fallback });
  }
  if (agentVoice?.provider && agentVoice?.id) {
    return defined({ provider: agentVoice.provider, voice: agentVoice.id, model: agentVoice.model, fallbackVoice: fallback });
  }
  return defined({ provider: hostProvider, fallbackVoice: fallback });
};

/**
 * `primary` with `fallback` behind it: used when `primary` throws, or its
 * stream fails or ends before any audio.
 */
export const withFallback = (primary, fallback, { name, warn = () => {}, channel = 'speech' }) => async (text, options = {}) => {
  const viaFallback = (why) => {
    warn(`${channel}: ${name} failed for ${options.agentId}, so this turn is spoken with local say: ${why}`);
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
          warn(`${channel}: ${name} stopped partway for ${options.agentId}, so the rest of this reply isn't spoken: ${errorText(error)}`);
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

/**
 * `speech` is the host's settings, as `parseSpeechSettings` returns them.
 */
export const createSpeech = (speech, deps = {}) => {
  const run = deps.run ?? runProgram;
  const channel = deps.channel ?? 'speech';
  const platform = deps.platform ?? process.platform;
  const warn = deps.warn ?? (() => {});
  const shared = { ...deps, run, channel };
  const host = speech.tts.provider;
  // Local voices are picked once, for every agent the plugin carries, so
  // agents without a voice of their own still sound different.
  const picker = createVoicePicker({ run, agentIds: deps.agentIds ?? [], language: speech.tts.language, log: deps.log, warn: deps.warn, channel });
  const local = createLocalTts({ ...speech.tts, voice: undefined }, { ...shared, pickVoice: picker.voiceFor });

  // The host's settings belong to the host's provider. A soul that names
  // another gets that provider's defaults, the host's timeout, and the say
  // fallback where there is a say.
  const settingsFor = (provider) => (provider === host
    ? speech.tts
    : defined({ provider, timeoutMs: speech.tts.timeoutMs, fallback: platform === 'darwin' ? 'local' : 'none' }));
  const build = (provider) => {
    const settings = settingsFor(provider);
    switch (provider) {
      case 'local':
        return createLocalTts(settings, { ...shared, pickVoice: picker.voiceFor });
      case 'openai':
        return createOpenAiTts(settings, shared);
      case 'fake':
        return createFakeTts(settings, shared);
      case 'elevenlabs': {
        const primary = createElevenLabsTts(settings, shared);
        return settings.fallback === 'local' ? withFallback(primary, local, { name: 'ElevenLabs', warn, channel }) : primary;
      }
      default:
        throw new Error(`no text-to-speech provider named ${JSON.stringify(provider)}`);
    }
  };
  const built = new Map();
  const ttsFor = (provider) => {
    if (!built.has(provider)) built.set(provider, build(provider));
    return built.get(provider);
  };
  // Asked of a soul's provider only: the host's own was checked with its config.
  const unavailable = (provider) => {
    if (provider === host) return undefined;
    if (!SOUL_PROVIDERS.includes(provider)) return `which isn't one this plugin speaks with (${SOUL_PROVIDERS.join(', ')})`;
    if (provider === 'local' && platform !== 'darwin') return 'which needs macOS `say`';
    return undefined;
  };
  const warned = new Set();
  // Built now, so a bad host setting fails at setup, not on the first turn.
  ttsFor(host);

  const tts = async (text, options = {}) => {
    let chosen = resolveVoice(options, host);
    const why = unavailable(chosen.provider);
    if (why) {
      const once = `${options.agentId}\u0000${chosen.provider}`;
      if (!warned.has(once)) {
        warned.add(once);
        warn(`${channel}: ${options.agentId}'s soul names the voice provider ${JSON.stringify(chosen.provider)}, ${why}, so it speaks with ${host} instead`);
      }
      chosen = defined({ provider: host, fallbackVoice: chosen.fallbackVoice });
    }
    return ttsFor(chosen.provider)(text, { ...options, voice: chosen.voice, model: chosen.model, fallbackVoice: chosen.fallbackVoice });
  };

  return {
    stt: STT[speech.stt.provider](speech.stt, shared),
    tts,
  };
};
