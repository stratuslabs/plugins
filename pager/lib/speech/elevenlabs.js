/**
 * ElevenLabs text-to-speech, streamed.
 *
 * `POST /v1/text-to-speech/{voice_id}/stream?output_format=pcm_16000` gives
 * raw 16-bit mono PCM at 16 kHz, the pager's own format, and it arrives in
 * pieces as it is made, so the pager starts talking before the reply is
 * fully spoken. `agents.<id>.voice` is the ElevenLabs voice id; the model
 * defaults to Flash v2.5, the fast one.
 *
 * The key is the daemon's, a transport secret of the pager channel:
 * `stratus channel set pager --agent <id> elevenlabsKey`. One key serves
 * every agent: an agent's own is used when it has one, else the first one
 * stored for any agent (by agent id).
 *
 * `fetch` replaces the HTTP client for tests.
 */

export const DEFAULT_BASE_URL = 'https://api.elevenlabs.io';
export const DEFAULT_MODEL = 'eleven_flash_v2_5';
const DEFAULT_TIMEOUT_MS = 60_000;

/** The key for an agent: its own, else the first any agent has. */
export const elevenLabsKeyFor = async ({ secretsFor, allSecrets }, agentId) => {
  const own = (await secretsFor(agentId))?.elevenlabsKey;
  if (typeof own === 'string' && own.trim().length > 0) return own.trim();
  const all = (await allSecrets?.()) ?? {};
  for (const id of Object.keys(all).sort()) {
    const key = all[id]?.elevenlabsKey;
    if (typeof key === 'string' && key.trim().length > 0) return key.trim();
  }
  throw new Error('no ElevenLabs key is stored. Store one with `stratus channel set pager --agent <any pager agent> elevenlabsKey`.');
};

export const createElevenLabsTts = (settings, { secretsFor, allSecrets, fetch: fetchImpl = globalThis.fetch }) => {
  const base = (settings.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = settings.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return async (text, { agentId, voice } = {}) => {
    const voiceId = voice ?? settings.voice;
    if (!voiceId) {
      throw new Error(`no ElevenLabs voice for ${agentId}: set agents.${agentId}.voice to a voice id`);
    }
    const key = await elevenLabsKeyFor({ secretsFor, allSecrets }, agentId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(`${base}/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=pcm_16000`, {
        method: 'POST',
        headers: { 'xi-api-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({ text, model_id: settings.model ?? DEFAULT_MODEL }),
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      throw new Error(controller.signal.aborted ? `ElevenLabs took longer than ${Math.round(timeoutMs / 1000)} s` : `ElevenLabs could not be reached: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) {
      clearTimeout(timer);
      // The body names the problem (quota, a voice id it doesn't know);
      // it never echoes the text sent.
      const body = (await response.text().catch(() => '')).slice(0, 200);
      throw new Error(`ElevenLabs answered ${response.status}${body ? `: ${body}` : ''}`);
    }
    return (async function* stream() {
      try {
        for await (const chunk of response.body ?? []) {
          yield Buffer.from(chunk);
        }
      } catch (error) {
        throw new Error(controller.signal.aborted ? `ElevenLabs took longer than ${Math.round(timeoutMs / 1000)} s` : `ElevenLabs stopped: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        clearTimeout(timer);
        // Stopped early (the 60 s cap, a device gone): end the request too.
        controller.abort();
      }
    })();
  };
};
