import { createSpeech } from '@stratusagent/speech';
import { createPagerAdapter } from './lib/adapter.js';
import { createAvatars } from './lib/avatars/index.js';
import { parsePagerConfig } from './lib/config.js';
import { createDeviceStore } from './lib/store.js';

/**
 * @stratusagent/plugin-pager (experimental): small handheld devices on the
 * local network that talk to agents by push-to-talk, show their replies and
 * alerts, and answer approvals. PROTOCOL.md is the contract with the
 * device firmware.
 *
 * The devices in the config (lib/config.js) bind the channel: each lists
 * the agents it carries, and proves itself with a token whose SHA-256 is
 * all the config holds. Speech runs locally by default (whisper.cpp and
 * macOS `say`); an OpenAI key, when used, is a transport secret of this
 * channel (`stratus channel set pager --agent <id> openaiKey`), never an
 * agent's credential. ElevenLabs (`speech.tts.provider: "elevenlabs"`) streams
 * speech and falls back to local `say` when it fails.
 *
 * `options.fetch` replaces the HTTP client (avatars, OpenAI speech),
 * `options.run` the process runner (local speech), `options.speech` the
 * whole speech pair, and `options.pingIntervalMs` the keepalive, `options.listenTimeoutMs` how long an
 * unstopped recording lasts, and `options.now` the clock. All for tests.
 */
export const createPlugin = (config = {}, options = {}) => {
  let adapter;
  return {
    name: 'pager',
    async setup(context) {
      if (!context?.channels) {
        throw new Error('This host hands plugins no channel handle (PluginContext.channels), so @stratusagent/plugin-pager cannot register.');
      }
      const parsed = parsePagerConfig(config, options.platform ? { platform: options.platform } : {});
      const log = context.log ?? (() => {});
      const warn = context.warn ?? log;
      const allSecrets = async () => (await context.channels.transportSecrets('pager')) ?? {};
      const secretsFor = async (agentId) => (await allSecrets())[agentId] ?? {};
      const speech = options.speech ?? (parsed.speech
        ? createSpeech(parsed.speech, {
          channel: 'pager',
          secretsFor,
          allSecrets,
          // A stored credential, resolved for the speaking agent, so the
          // agent's soul has to grant it (core's credential rule).
          credentialFor: async (agentId, name) => {
            const agent = adapter?.agentDefinition(agentId);
            return agent && context.credentials ? context.credentials.resolve(agent, name) : undefined;
          },
          agentIds: parsed.agents,
          log,
          warn,
          ...(options.fetch ? { fetch: options.fetch } : {}),
          ...(options.run ? { run: options.run } : {}),
          ...(options.platform ? { platform: options.platform } : {}),
        })
        : undefined);
      adapter = createPagerAdapter({
        config: parsed,
        speech,
        avatars: createAvatars({
          settingsFor: parsed.settings,
          stateDirectory: context.stateDirectory,
          warn,
          ...(options.fetch ? { fetch: options.fetch } : {}),
        }),
        store: createDeviceStore({ stateDirectory: context.stateDirectory, queueLimit: parsed.queueLimit, warn }),
        log,
        warn,
        ...(options.pingIntervalMs ? { pingIntervalMs: options.pingIntervalMs } : {}),
        ...(options.listenTimeoutMs ? { listenTimeoutMs: options.listenTimeoutMs } : {}),
        ...(options.now ? { now: options.now } : {}),
      });
      context.channels.register({ adapter, agents: parsed.agents });
    },
    async dispose() {
      await adapter?.stop();
    },
  };
};
