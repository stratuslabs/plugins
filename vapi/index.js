import { createVapiAdapter } from './lib/adapter.js';
import { parseVapiConfig } from './lib/config.js';
import { createHangUpTool } from './lib/hangup.js';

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
 * Every call and every turn is checked (signature, LLM key, caller
 * allowlist, keypad passcode) before a turn reaches the agent, and no
 * approval can be given on a call (lib/line.js).
 *
 * One tool, `call.hangup`, lets the agent end the call it is on
 * (lib/hangup.js).
 *
 * `options.fetch` replaces the HTTP client for the start-up check and the
 * control URL, for tests.
 */

export const createPlugin = (config = {}, options = {}) => {
  let adapter;
  return {
    name: 'vapi',
    async setup(context) {
      if (!context?.channels) {
        throw new Error('This host hands plugins no channel handle (PluginContext.channels), so @stratusagent/plugin-vapi cannot register.');
      }
      if (!context.tools) {
        throw new Error('This host hands plugins no tool registry (PluginContext.tools), so @stratusagent/plugin-vapi cannot register call.hangup.');
      }
      const secrets = await context.channels.transportSecrets('vapi');
      const parsed = parseVapiConfig(config, secrets);
      const log = context.log ?? (() => {});
      const warn = context.warn ?? log;
      for (const { why } of [...parsed.skipped, ...parsed.notes]) {
        warn(why);
      }
      adapter = createVapiAdapter({
        ...parsed,
        log,
        warn,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      });
      context.channels.register({ adapter, agents: [...parsed.agents.keys()] });
      context.tools.register(createHangUpTool(() => adapter));
    },
    async dispose() {
      await adapter?.stop();
    },
  };
};
