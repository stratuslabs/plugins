# @stratusagent/speech

The speech that Stratus voice plugins share, so a pager, a tablet and whatever comes next sound like the same agent and don't each carry their own copy of the providers.

- **Speech-to-text:** whisper.cpp on the host (`local`) or OpenAI.
- **Text-to-speech:** macOS `say` (`local`), OpenAI, or ElevenLabs streamed as it is made. When ElevenLabs fails before its first audio, the turn is spoken with `say` instead and a warning is logged.
- **Audio:** 16 kHz mono 16-bit PCM in and out, whole or streamed, plus WAV helpers, resampling and small-speaker shaping.

This is a library, not a plugin. It registers nothing with the daemon and has no config block of its own. A voice plugin depends on it and passes it its own `speech` block.

## An agent's voice comes from its soul

```markdown
---
name: Blair
voice:
  provider: elevenlabs
  id: <ElevenLabs voice id>
  model: eleven_flash_v2_5
  fallback: Samantha
credentials:
  - elevenlabs.apiKey
---
```

`model` and `fallback` (the `say` voice if ElevenLabs fails) are optional. Keep comments on lines of their own: core refuses a `# note` after a value. The `voice:` block needs Stratus core with soul voices. Core checks only its shape and carries it on the agent definition, so a plugin reads it from `gateway.agents()`. The provider can be `elevenlabs`, `openai` or `local`. For a provider the host can't use (`local` off a Mac, a name this library doesn't know), it warns once per agent and speaks with the host's provider.

The voice is chosen in this order:

1. the plugin's own per-agent `voice` (`agents.<id>.voice` in its block), a voice of the plugin's provider, kept as an override while plugins move to the soul;
2. the soul's `voice:` block: provider, id and model together;
3. the plugin's provider, with its default voice. For `say`, each agent gets a different installed voice, the best tier first.

## Keys

- **ElevenLabs:** the credential `elevenlabs.apiKey`, resolved for the agent being spoken as, so it counts only where that agent's soul lists it under `credentials:`. A plugin with channel secrets can also take an `elevenlabsKey` secret, which is checked first.
- **OpenAI:** the plugin's `openaiKey` channel secret.

## Use

```js
import { createSpeech, parseSpeechSettings } from '@stratusagent/speech';

const agentFor = (agentId) => gateway.agents().find((entry) => entry.id === agentId);
const settings = parseSpeechSettings(block.speech, { fail: (message) => { throw new Error(`plugin-x: ${message}`); } });
const speech = createSpeech(settings, {
  channel: 'x',                                          // for log lines and key hints
  agentIds,                                              // for picking say voices
  credentialFor: async (agentId, name) => {
    const agent = agentFor(agentId);
    return agent && context.credentials ? context.credentials.resolve(agent, name) : undefined;
  },
  secretsFor, allSecrets,                                // the plugin's channel secrets, if it has any
  log, warn,
});

const audio = await speech.tts(text, { agentId, agentVoice: agentFor(agentId)?.voice, sampleRate: 16_000 });
const { text: heard } = await speech.stt(pcm, { agentId, sampleRate: 16_000 });
```

`tts` returns a `Buffer` or an async iterable of `Buffer` chunks. Settings for the `speech` block are the ones `plugin-pager` documents: `stt` and `tts` (provider, model, binary, language, voice, baseUrl, timeoutMs, fallback) and `speaker` (highPassHz, compress).

## Test

```bash
npm test
```

On a Mac, one test speaks through the real `say`.
