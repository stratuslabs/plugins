import { CHANNEL, createPhotonAdapter, STORE_2_0 } from './lib/adapter.js';
import { parsePhotonConfig } from './lib/config.js';
import { createEffectTool, EFFECT_TOOL } from './lib/effects.js';
import { createSendFileTool, SEND_FILE_TOOL } from './lib/send-file.js';
import { createStickerTool, createTapbackTool, STICKER_TOOL, TAPBACK_TOOL } from './lib/tapbacks.js';

/**
 * @stratusagent/plugin-imessage-photon: text an agent from your phone,
 * on an iMessage line Photon hosts (photon.codes), with no Mac or Apple ID
 * of your own.
 *
 * It also offers the tool `imessage.send_file` (lib/send-file.js), which
 * texts a file from the agent's workspace to one of its principals, from
 * any conversation, and `imessage.tapback` and `imessage.sticker`
 * (lib/tapbacks.js), which put a tapback or an image on a text of the
 * person an iMessage conversation is with, and `imessage.effect`
 * (lib/effects.js), which sends the agent's next text there with an effect.
 *
 * Each agent has its own Photon 2.0 project, stored as the channel's
 * transport secrets: `stratus channel set imessage-photon --agent <id>
 * projectId apiKey`. The config (lib/config.js) says who it answers and who
 * approves its gated calls.
 *
 * `options.connect` replaces the Photon client (lib/photon.js), `fetch` its
 * HTTP, and the `*RetryMs` lists shorten waits. All for tests.
 */
export const createPlugin = (config = {}, options = {}) => ({
  name: CHANNEL,
  async setup(context) {
    if (!context?.channels) {
      throw new Error('This host hands plugins no channel handle (PluginContext.channels), so @stratusagent/plugin-imessage-photon cannot register.');
    }
    if (!context.stateDirectory) {
      throw new Error('This host gives plugins no state directory, so @stratusagent/plugin-imessage-photon has nowhere to keep how far it has read each line.');
    }
    const secrets = await context.channels.transportSecrets(CHANNEL);
    const withSecrets = Object.keys(secrets).filter((agentId) => typeof secrets[agentId]?.projectId === 'string' && typeof secrets[agentId]?.apiKey === 'string');
    const parsed = parsePhotonConfig(config, { withSecrets });
    const log = context.log ?? (() => {});
    const warn = context.warn ?? log;
    for (const [agentId, reason] of parsed.refused) {
      warn(`imessage-photon: ${agentId} is not on iMessage: ${reason}.`);
    }
    for (const agentId of parsed.unbound) {
      warn(typeof secrets[agentId]?.projectSecret === 'string'
        ? `imessage-photon: ${agentId} is not on iMessage: ${STORE_2_0.replace('<id>', agentId)}`
        : `imessage-photon: ${agentId} is configured but has no Photon project stored. Store one with \`stratus channel set imessage-photon --agent ${agentId} projectId apiKey\`.`);
    }
    const adapter = createPhotonAdapter({
      config: parsed,
      secrets,
      stateDirectory: context.stateDirectory.prepare(),
      log,
      warn,
      ...(options.connect ? { connect: options.connect } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.sendRetryMs ? { sendRetryMs: options.sendRetryMs } : {}),
      ...(options.startRetryMs ? { startRetryMs: options.startRetryMs } : {}),
      ...(options.retryMs ? { retryMs: options.retryMs } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
    context.channels.register({ adapter, agents: [...parsed.agents.keys()] });
    if (context.tools) {
      context.tools.register(createSendFileTool({ getAdapter: () => adapter, workspaces: context.workspaces }));
      context.tools.register(createTapbackTool({ getAdapter: () => adapter }));
      context.tools.register(createStickerTool({ getAdapter: () => adapter, workspaces: context.workspaces }));
      context.tools.register(createEffectTool({ getAdapter: () => adapter }));
    } else {
      warn(`imessage-photon: this host hands plugins no tool registry (PluginContext.tools), so ${SEND_FILE_TOOL}, ${TAPBACK_TOOL}, ${STICKER_TOOL} and ${EFFECT_TOOL} aren't offered.`);
    }
  },
});
