/**
 * ElevenLabs text-to-speech, streamed.
 *
 * `POST /v1/text-to-speech/{voice_id}/stream?output_format=pcm_16000` gives
 * raw 16-bit mono PCM at 16 kHz, the devices' own format, and it arrives in
 * pieces as it is made, so a device starts talking before the reply is
 * fully spoken. The voice is an ElevenLabs voice id (the soul's `voice.id`);
 * the model defaults to Flash v2.5, the fast one.
 *
 * The key comes from the calling plugin's channel secret (`stratus channel
 * set <channel> --agent <id> elevenlabsKey`; one stored under any agent
 * serves all) or the stored credential `elevenlabs.apiKey`, which a chat
 * form can collect (see `elevenLabsKeyFor`).
 *
 * `fetch` replaces the HTTP client for tests.
 */

export const DEFAULT_BASE_URL = 'https://api.elevenlabs.io';
export const DEFAULT_MODEL = 'eleven_flash_v2_5';
const DEFAULT_TIMEOUT_MS = 60_000;

export const CREDENTIAL_NAME = 'elevenlabs.apiKey';

/**
 * The key for an agent, from the first place that has one:
 * 1. its own channel secret (`elevenlabsKey`), when the plugin has secrets;
 * 2. any agent's channel secret, so one key serves them all;
 * 3. the stored credential `elevenlabs.apiKey`, which a form in chat can
 *    collect, resolved for the speaking agent, so it counts only where that
 *    agent's soul lists it under `credentials:`.
 */
export const elevenLabsKeyFor = async ({ secretsFor, allSecrets, credentialFor, channel = 'speech' }, agentId) => {
  const own = (await secretsFor?.(agentId))?.elevenlabsKey;
  if (typeof own === 'string' && own.trim().length > 0) return own.trim();
  const all = (await allSecrets?.()) ?? {};
  for (const id of Object.keys(all).sort()) {
    const key = all[id]?.elevenlabsKey;
    if (typeof key === 'string' && key.trim().length > 0) return key.trim();
  }
  let stored;
  try {
    stored = await credentialFor?.(agentId, CREDENTIAL_NAME);
  } catch {
    // Not granted to this agent, or no store: the error below says what to do.
  }
  if (typeof stored === 'string' && stored.trim().length > 0) return stored.trim();
  throw new Error(`no ElevenLabs key for ${agentId}. Store it as the credential ${CREDENTIAL_NAME} and list it under credentials: in ${agentId}'s soul, or as a channel secret with \`stratus channel set ${channel} --agent <any ${channel} agent> elevenlabsKey\`.`);
};

export const createElevenLabsTts = (settings, { secretsFor, allSecrets, credentialFor, channel, fetch: fetchImpl = globalThis.fetch }) => {
  const base = (settings.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = settings.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return async (text, { agentId, voice, model } = {}) => {
    const voiceId = voice ?? settings.voice;
    if (!voiceId) {
      throw new Error(`no ElevenLabs voice for ${agentId}: give its soul a voice: block with the voice id`);
    }
    const key = await elevenLabsKeyFor({ secretsFor, allSecrets, credentialFor, channel }, agentId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(`${base}/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=pcm_16000`, {
        method: 'POST',
        headers: { 'xi-api-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({ text, model_id: model ?? settings.model ?? DEFAULT_MODEL }),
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
