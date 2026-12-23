/**
 * OpenAI's speech-to-text and text-to-speech.
 *
 * The key is the daemon's, not an agent's: it is a transport secret of the
 * calling plugin's channel, stored per agent with
 * `stratus channel set <channel> --agent <agentId> openaiKey`, the same
 * host-owned store a channel's other secrets use. An agent never resolves
 * it. `secretsFor(agentId)` reads it per call, so a key stored while the
 * daemon runs is used at the next turn.
 *
 * `fetch` replaces the HTTP client for tests.
 */
import { resample, SAMPLE_RATE, wavFromPcm } from './wav.js';

export const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_STT_MODEL = 'gpt-4o-mini-transcribe';
export const DEFAULT_TTS_MODEL = 'gpt-4o-mini-tts';
export const DEFAULT_VOICE = 'alloy';
/** What `response_format: "pcm"` returns: 16-bit mono at 24 kHz. */
export const OPENAI_PCM_RATE = 24_000;
const DEFAULT_TIMEOUT_MS = 60_000;

const keyFor = async (secretsFor, agentId, channel = 'speech') => {
  const secrets = (await secretsFor?.(agentId)) ?? {};
  const key = typeof secrets.openaiKey === 'string' ? secrets.openaiKey.trim() : '';
  if (key.length === 0) {
    throw new Error(`no OpenAI key for ${agentId}'s ${channel} speech. Store one with \`stratus channel set ${channel} --agent ${agentId} openaiKey\`.`);
  }
  return key;
};

/**
 * One request, with `read` taking what it needs from a successful answer.
 * The timeout runs until that read is done: an endpoint that sends its
 * headers and then stalls on the body is as slow as one that never answers.
 */
const call = async (fetchImpl, url, init, timeoutMs, read) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    if (!response.ok) {
      // The body names the problem (a bad key, a model name); it never
      // echoes the audio or the text sent.
      const body = (await response.text().catch(() => '')).slice(0, 200);
      throw new Error(`OpenAI answered ${response.status}${body ? `: ${body}` : ''}`);
    }
    return await read(response);
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`OpenAI took longer than ${Math.round(timeoutMs / 1000)} s`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
};

export const createOpenAiStt = (settings, { secretsFor, channel, fetch: fetchImpl = globalThis.fetch }) => {
  const base = (settings.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = settings.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return async (pcm, { agentId, language } = {}) => {
    const key = await keyFor(secretsFor, agentId, channel);
    const form = new FormData();
    form.append('file', new Blob([wavFromPcm(pcm)], { type: 'audio/wav' }), 'utterance.wav');
    form.append('model', settings.model ?? DEFAULT_STT_MODEL);
    form.append('response_format', 'json');
    const lang = language ?? settings.language;
    if (lang) {
      form.append('language', lang);
    }
    const body = await call(fetchImpl, `${base}/audio/transcriptions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}` },
      body: form,
    }, timeoutMs, (response) => response.json());
    return { text: typeof body?.text === 'string' ? body.text.trim() : '' };
  };
};

export const createOpenAiTts = (settings, { secretsFor, channel, fetch: fetchImpl = globalThis.fetch }) => {
  const base = (settings.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = settings.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return async (text, { agentId, voice, model } = {}) => {
    const key = await keyFor(secretsFor, agentId, channel);
    const pcm = await call(fetchImpl, `${base}/audio/speech`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: model ?? settings.model ?? DEFAULT_TTS_MODEL,
        voice: voice ?? settings.voice ?? DEFAULT_VOICE,
        input: text,
        response_format: 'pcm',
      }),
    }, timeoutMs, async (response) => Buffer.from(await response.arrayBuffer()));
    return resample(pcm, OPENAI_PCM_RATE, SAMPLE_RATE);
  };
};
