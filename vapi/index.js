import { createVapiAdapter } from './lib/adapter.js';
import { parseVapiConfig } from './lib/config.js';

/**
 * @stratusagent/plugin-vapi: a phone line to an agent, through Vapi.
 *
 * Vapi runs the number, speech and turn-taking; with a custom LLM, every
 * caller turn comes to this plugin's listener, so the agent itself does the
 * talking. The config (lib/config.js) says which Vapi number rings which
 * agent and who may call; the keys are the channel's transport secrets,
 * stored with `stratus channel set vapi --agent <id>`, never readable by
 * the agent.
 *
 * This first step checks every call and every turn (signature, LLM key,
 * caller allowlist, keypad passcode) and answers an allowed turn with a
 * fixed line. Dispatching turns to the agent comes next.
 *
 * `options.fetch` replaces the HTTP client for the start-up check and the
 * control URL, and `options.answer` replaces the turn answer. Both for tests.
 */

export const NOT_CONNECTED = "This line isn't connected to the agent yet.";

export const createPlugin = (config = {}, options = {}) => {
  let adapter;
  return {
    name: 'vapi',
    async setup(context) {
      if (!context?.channels) {
        throw new Error('This host hands plugins no channel handle (PluginContext.channels), so @stratusagent/plugin-vapi cannot register.');
      }
      const secrets = await context.channels.transportSecrets('vapi');
      const parsed = parseVapiConfig(config, secrets);
      const log = context.log ?? (() => {});
      const warn = context.warn ?? log;
      for (const { why } of parsed.skipped) {
        warn(why);
      }
      adapter = createVapiAdapter({
        ...parsed,
        log,
        warn,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        answer: options.answer ?? (async () => NOT_CONNECTED),
      });
      context.channels.register({ adapter, agents: [...parsed.agents.keys()] });
    },
    async dispose() {
      await adapter?.stop();
    },
  };
};
