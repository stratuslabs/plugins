import { ContextOverflowError } from '@stratusagent/core';
import { createOpenAIResponsesProvider } from '@stratusagent/providers';

/** The name a soul selects this provider by. */
export const GROK_PROVIDER_NAME = 'grok';

/** The credential this plugin resolves, per calling agent, declared in the manifest. */
export const GROK_API_KEY_CREDENTIAL = 'grok.apiKey';

export const DEFAULT_GROK_BASE_URL = 'https://api.grok.com/v1';

/** What xAI's docs recommend for text and code (docs.grok.com/developers/models). */
export const DEFAULT_GROK_MODEL = 'grok-4.7';

/**
 * Fifteen minutes, the timeout xAI's own JavaScript examples set, over the
 * adapter's five: Grok 4.7 reasons at high effort unless told otherwise. A
 * stalled stream is caught sooner than this, by the host's idle watchdog.
 */
export const DEFAULT_GROK_REQUEST_TIMEOUT_MS = 900_000;

/**
 * @typedef {import('@stratusagent/core').JsonObject} JsonObject
 * @typedef {import('@stratusagent/core').Plugin} Plugin
 * @typedef {import('@stratusagent/core').ModelProvider} ModelProvider
 * @typedef {import('@stratusagent/core').CredentialResolver} CredentialResolver
 * @typedef {{ fetch?: typeof fetch }} GrokProviderPluginOptions Test injection: the transport the adapter sends on.
 */

/** @param {unknown} value */
const readString = (value) => (typeof value === 'string' && value.length > 0 ? value : undefined);

/**
 * xAI's wording for a conversation that no longer fits, which the shared
 * adapter doesn't know: "This model's maximum prompt length is N but the
 * request contains M tokens." Turned into the error the runner recovers
 * from by dropping the oldest turns and sending again. Only on a 400, where
 * the request itself was refused.
 *
 * @param {unknown} error
 */
const asOverflow = (error) =>
  error instanceof Error && /** @type {{ status?: unknown }} */ (error).status === 400 && /maximum prompt length/i.test(error.message)
    ? new ContextOverflowError(`The conversation no longer fits Grok's context window (${error.message}).`)
    : error;

/**
 * Grok on an xAI API key, reached through the provider seam.
 *
 * The adapter is `@stratusagent/providers`' `createOpenAIResponsesProvider`,
 * pointed at xAI: xAI serves the Responses API in OpenAI's format and has
 * deprecated Chat Completions, which is what the built-in `openai` provider
 * speaks. The key comes through the manifest-bound credential resolver, per
 * calling agent and on every request, so two agents can bill to two
 * accounts and a rotated key needs no restart. The adapter takes a fixed
 * key, so one is built per (selection, key) and kept.
 *
 * Nothing here reads `process.env`, `XAI_API_KEY` included: a key reaches an
 * agent only when its soul lists the credential.
 *
 * @param {JsonObject} [config]
 * @param {GrokProviderPluginOptions} [options]
 * @returns {Plugin}
 */
export const createGrokProviderPlugin = (config = {}, options = {}) => {
  const baseUrl = readString(config.baseUrl) ?? DEFAULT_GROK_BASE_URL;
  // A blank endpoint was meant for somewhere, a regional one say, and
  // reading it as the default would send the conversation elsewhere.
  const blankBaseUrl = typeof config.baseUrl === 'string' && config.baseUrl.trim() === '';
  const configuredModel = readString(config.model);
  const requestTimeoutMs = typeof config.requestTimeoutMs === 'number' ? config.requestTimeoutMs : DEFAULT_GROK_REQUEST_TIMEOUT_MS;

  return {
    name: 'provider-grok',
    setup(context) {
      if (blankBaseUrl) {
        throw new Error(
          `plugins["@stratusagent/provider-grok"].baseUrl is blank. Set it to the endpoint's URL, or remove it to use ${DEFAULT_GROK_BASE_URL}.`,
        );
      }
      if (!context.providers) {
        throw new Error(
          `This host hands plugins no provider handle, so @stratusagent/provider-grok cannot register ${GROK_PROVIDER_NAME}.`,
        );
      }
      /** @type {CredentialResolver | undefined} */
      const credentials = context.credentials;

      context.providers.register({
        name: GROK_PROVIDER_NAME,
        // The Responses adapter streams, reasoning included, so the host can
        // arm its idle watchdog.
        streams: true,
        create(selection) {
          const model = selection.model ?? configuredModel ?? DEFAULT_GROK_MODEL;
          /** @type {Map<string, ModelProvider>} */
          const adapters = new Map();
          /** @param {string} apiKey @returns {ModelProvider} */
          const adapterFor = (apiKey) => {
            let adapter = adapters.get(apiKey);
            if (!adapter) {
              adapter = createOpenAIResponsesProvider({
                model,
                apiKey,
                baseUrl,
                name: GROK_PROVIDER_NAME,
                requestTimeoutMs,
                ...(selection.systemPrompt !== undefined ? { systemPrompt: selection.systemPrompt } : {}),
                ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
              });
              adapters.set(apiKey, adapter);
            }
            return adapter;
          };

          return {
            name: GROK_PROVIDER_NAME,
            async generate(request) {
              if (!credentials) {
                throw new Error(
                  `This host hands plugins no credential resolver, so ${GROK_PROVIDER_NAME} cannot reach ${GROK_API_KEY_CREDENTIAL} for agent ${request.session.agent.id}.`,
                );
              }
              const apiKey = await credentials.resolve(request.session.agent, GROK_API_KEY_CREDENTIAL);
              if (apiKey === undefined) {
                throw new Error(
                  `No ${GROK_API_KEY_CREDENTIAL} credential resolves for agent ${request.session.agent.id}. `
                  + `Store one with \`stratus credential set ${GROK_API_KEY_CREDENTIAL}\` (or per agent with --agent), and list it in the soul's credentials:.`,
                );
              }
              try {
                return await adapterFor(apiKey).generate(request);
              } catch (error) {
                throw asOverflow(error);
              }
            },
          };
        },
      });
    },
  };
};

/**
 * The loader's entry point. See docs/architecture/plugins.md in stratuslabs/agent.
 * @param {JsonObject} config
 * @returns {Plugin}
 */
export const createPlugin = (config) => createGrokProviderPlugin(config);
