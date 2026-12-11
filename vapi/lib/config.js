/**
 * The plugin's config, checked once at load, joined with each agent's
 * transport secrets.
 *
 * The host's plugin-block shape: settings at the top are every agent's
 * defaults, and `agents.<id>` says what differs for one agent. A key in an
 * agent's entry replaces the default whole (lists aren't merged). `listen`
 * and `publicUrl` belong to the whole plugin, since there is one listener.
 * The agents on the line are the ones under `agents`: each needs its own
 * Vapi number.
 *
 * {
 *   listen?: { host?: '127.0.0.1', port?: 4131 },
 *   publicUrl: 'https://voice.example.com',   // where Vapi reaches the listener
 *   allowFrom?, passcode?, …                   // defaults for every agent
 *   agents: {
 *     <agentId>: {
 *       phoneNumberId: '<Vapi phone number id>',
 *       allowFrom: ['+1…'],                    // E.164 numbers that may reach the agent, or { name, number }
 *       passcode?: false,                      // true: ask for the keypad code stored as a secret
 *       firstMessage?, voice?, transcriber?,   // passed to Vapi as given
 *       startSpeakingPlan?, stopSpeakingPlan?, // Vapi's turn-taking plans, passed as given
 *       maxDurationSeconds?: 3600,
 *       timeoutSeconds?: 20,                   // how long Vapi waits for a first token
 *       fillerAfterSeconds?: 3,                // silence before "Give me a sec." (0: no filler, a tool's included)
 *       handOffAfterSeconds?: 12,              // silence before the turn goes on without the caller waiting
 *       vapiLogs?: false,                      // keep Vapi's call logs and transcript
 *       summaryTo?: { channel: 'slack', to: 'C…', thread?: '…' },  // where the agent posts a summary after the call
 *       voiceLayer?: { url: 'https://…/chat/completions', model: '…' }, // a fast model for the fillers (lib/voice.js)
 *     }
 *   }
 * }
 *
 * A config mistake throws: the operator wrote it and should hear at once.
 * Missing secrets skip that agent with a reason, the way plugin-discord
 * skips an agent with no bot token, because storing them is a separate
 * step (`stratus channel set vapi`). A voice layer with no stored
 * `voiceKey` (and a model server off this machine) leaves the agent on the
 * fixed lines, with a note: the phone line doesn't depend on it.
 */

const AGENT_ID = /^[a-z0-9][a-z0-9_-]*$/;
const E164 = /^\+[1-9][0-9]{6,14}$/;
const PASSCODE = /^[0-9]{4,12}$/;
const REQUIRED_SECRETS = ['webhookSecret', 'llmKey', 'publicKey'];

export const DEFAULT_PORT = 4131;
export const DEFAULT_MAX_DURATION_SECONDS = 3600;
export const DEFAULT_TIMEOUT_SECONDS = 20;
export const DEFAULT_FILLER_AFTER_SECONDS = 3;
export const DEFAULT_HAND_OFF_AFTER_SECONDS = 12;

const fail = (message) => {
  throw new Error(`plugin-vapi: ${message}`);
};

const parsePublicUrl = (value) => {
  let url;
  try {
    url = new URL(value);
  } catch {
    fail(`publicUrl must be the https address Vapi reaches this listener at, like https://voice.example.com (got ${JSON.stringify(value)}).`);
  }
  if (url.protocol !== 'https:') {
    fail('publicUrl must use https: Vapi refuses a custom LLM URL that does not.');
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    fail('publicUrl must be an origin only, like https://voice.example.com, with no path, query or credentials. The plugin serves /vapi/events and /vapi/llm/chat/completions under it.');
  }
  return url.origin;
};

const numberRange = (value, fallback, min, max, where) => {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    fail(`${where} must be a number from ${min} to ${max}.`);
  }
  return value;
};

const optional = (value, type, where) => {
  if (value === undefined) {
    return undefined;
  }
  const ok = type === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value) : typeof value === type;
  if (!ok) {
    fail(`${where} must be ${type === 'object' ? 'an object' : `a ${type}`}.`);
  }
  return value;
};

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** The voice layer's endpoint and model: https, or http to a model server on this machine. */
const voiceLayerOf = (value, where) => {
  if (value === undefined) {
    return undefined;
  }
  const shape = `${where} must be { "url": "<an OpenAI-compatible chat completions URL>", "model": "<model name>" }`;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${shape}.`);
  }
  const extra = Object.keys(value).filter((key) => !['url', 'model'].includes(key));
  if (extra.length > 0) {
    fail(`${where} takes url and model only (got ${extra.join(', ')}).`);
  }
  let url;
  try {
    url = new URL(value.url);
  } catch {
    fail(`${shape} (url ${JSON.stringify(value.url)} is not a URL).`);
  }
  const local = url.protocol === 'http:' && LOOPBACK.has(url.hostname);
  if ((url.protocol !== 'https:' && !local) || url.username || url.password) {
    fail(`${where}.url must be https, or http only to a model server on this machine, with no credentials in it: the key goes in the voiceKey secret.`);
  }
  if (typeof value.model !== 'string' || value.model.trim().length === 0 || /[\u0000-\u001f]/.test(value.model)) {
    fail(`${where}.model must name the model, like "gpt-4.1-mini".`);
  }
  return { url: value.url, model: value.model.trim(), local };
};

/** Where the agent posts a call's summary: a message.send destination, never another call. */
const summaryToOf = (value, where) => {
  if (value === undefined) {
    return undefined;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${where} must be where the agent posts a summary after a call, like { "channel": "slack", "to": "C0123ABCD" }.`);
  }
  const extra = Object.keys(value).filter((key) => !['channel', 'to', 'thread'].includes(key));
  if (extra.length > 0) {
    fail(`${where} takes channel, to and thread only (got ${extra.join(', ')}).`);
  }
  // Spaces around a value (a paste) are not part of it: message.send needs the exact id.
  const trimmed = (field) => (typeof value[field] === 'string' ? value[field].trim() : undefined);
  const text = (field) => trimmed(field) !== undefined && trimmed(field).length > 0 && !/[\u0000-\u001f]/.test(trimmed(field));
  if (!text('channel') || trimmed('channel') === 'vapi') {
    fail(`${where}.channel must name a text channel the agent can post in, like "slack".`);
  }
  if (!text('to')) {
    fail(`${where}.to must be the conversation the summary goes to, like a Slack channel id.`);
  }
  if (value.thread !== undefined && !text('thread')) {
    fail(`${where}.thread, when given, must be the id of the thread the summary goes under.`);
  }
  return { channel: trimmed('channel'), to: trimmed('to'), ...(value.thread !== undefined ? { thread: trimmed('thread') } : {}) };
};

/**
 * A caller's name: up to 40 letters, digits, spaces, dots, apostrophes and
 * hyphens, with a letter in it, so never a number. The call note gives it
 * instead of the number's last digits, and a text channel that knows the
 * caller by the same name lets the agent text them without their number.
 */
const NAME = /^[\p{L}\p{N}][\p{L}\p{N} .'\u2019-]{0,39}$/u;

/** The numbers that may call, and the names some of them go by. */
const allowFromOf = (value, where) => {
  if (!Array.isArray(value) || value.length === 0) {
    fail(`${where} must list at least one phone number that may call. Without it nobody could get through.`);
  }
  const numbers = new Set();
  const names = new Map();
  const owners = new Map();
  for (const entry of value) {
    const named = entry !== null && typeof entry === 'object' && !Array.isArray(entry);
    if (named && Object.keys(entry).some((key) => key !== 'name' && key !== 'number')) {
      fail(`${where} has an entry with ${Object.keys(entry).map((key) => JSON.stringify(key)).join(', ')}; a named caller has only a "name" and a "number".`);
    }
    const number = named ? entry.number : entry;
    if (typeof number !== 'string' || !E164.test(number)) {
      fail(`${where} has ${JSON.stringify(number ?? null)}, which is not an E.164 number like +14155550123.`);
    }
    numbers.add(number);
    if (!named) {
      continue;
    }
    const name = typeof entry.name === 'string' ? entry.name.trim().replace(/ {2,}/g, ' ') : '';
    if (!NAME.test(name) || !/\p{L}/u.test(name)) {
      fail(`${where} has the name ${JSON.stringify(entry.name)}, which is not a name: up to 40 letters, digits, spaces, dots, apostrophes or hyphens, with at least one letter.`);
    }
    const key = name.toLowerCase();
    const had = names.get(number);
    if (had !== undefined && had.toLowerCase() !== key) {
      fail(`${where} names the number ending ${number.slice(-4)} both ${JSON.stringify(had)} and ${JSON.stringify(name)}.`);
    }
    if (owners.has(key) && owners.get(key) !== number) {
      fail(`${where} gives the name ${JSON.stringify(name)} to two callers; a name is one caller's.`);
    }
    if (had === undefined) {
      names.set(number, name);
      owners.set(key, number);
    }
  }
  return { numbers, names };
};

/** Why an agent's stored secrets can't carry it, or undefined when they can. */
const secretsProblem = (agentId, stored, wantsPasscode) => {
  const set = `stratus channel set vapi --agent ${agentId}`;
  const has = (name) => typeof stored[name] === 'string' && stored[name].length > 0;
  const missing = REQUIRED_SECRETS.filter((name) => !has(name));
  if (missing.length > 0) {
    return `has no ${missing.join(', ')} stored. Store them with \`${set} ${missing.join(' ')}\`.`;
  }
  if (wantsPasscode && !(has('passcode') && PASSCODE.test(stored.passcode))) {
    return `asks for a passcode, and its stored passcode is missing or not 4 to 12 digits. Store one with \`${set} passcode\`.`;
  }
  if (has('accessClientId') !== has('accessClientSecret')) {
    const absent = has('accessClientId') ? 'accessClientSecret' : 'accessClientId';
    return `has half of a Cloudflare Access token: ${absent} is missing. Store both, or neither, with \`${set}\`.`;
  }
  return undefined;
};

export const parseVapiConfig = (config = {}, secrets = {}) => {
  // With no agent there's nothing for Vapi to reach, so enabling the plugin
  // alone loads; a publicUrl that is given is still checked.
  const { agents: overrides = {}, listen: listenConfig, publicUrl: publicUrlConfig, ...defaults } = config;
  const configured = Object.keys(overrides).length > 0;
  const publicUrl = configured || publicUrlConfig !== undefined ? parsePublicUrl(publicUrlConfig) : undefined;
  const listen = {
    host: optional(listenConfig?.host, 'string', 'listen.host') ?? '127.0.0.1',
    port: numberRange(listenConfig?.port, DEFAULT_PORT, 0, 65535, 'listen.port'),
  };
  const agents = new Map();
  const skipped = [];
  const notes = [];
  const numbers = new Map();
  for (const [agentId, override] of Object.entries(overrides)) {
    if (!AGENT_ID.test(agentId)) {
      fail(`${JSON.stringify(agentId)} is not an agent id.`);
    }
    const where = `agents.${agentId}`;
    for (const key of ['listen', 'publicUrl']) {
      if (override?.[key] !== undefined) {
        fail(`${where}.${key} can't be set for one agent: there is one listener, so ${key} is for the whole plugin. Set it at the top of the plugin block.`);
      }
    }
    const entry = { ...defaults, ...(override ?? {}) };
    const phoneNumberId = entry?.phoneNumberId;
    if (typeof phoneNumberId !== 'string' || phoneNumberId.length === 0) {
      fail(`${where}.phoneNumberId must be the id of the Vapi phone number that rings this agent.`);
    }
    if (numbers.has(phoneNumberId)) {
      fail(`${where} has the same phoneNumberId as agents.${numbers.get(phoneNumberId)}. Each agent needs its own number.`);
    }
    numbers.set(phoneNumberId, agentId);
    const { numbers: allowFrom, names: callerNames } = allowFromOf(entry.allowFrom, `${where}.allowFrom`);
    const wantsPasscode = optional(entry.passcode, 'boolean', `${where}.passcode`) ?? false;
    const agent = {
      id: agentId,
      phoneNumberId,
      allowFrom,
      callerNames,
      firstMessage: optional(entry.firstMessage, 'string', `${where}.firstMessage`),
      voice: optional(entry.voice, 'object', `${where}.voice`),
      transcriber: optional(entry.transcriber, 'object', `${where}.transcriber`),
      startSpeakingPlan: optional(entry.startSpeakingPlan, 'object', `${where}.startSpeakingPlan`),
      stopSpeakingPlan: optional(entry.stopSpeakingPlan, 'object', `${where}.stopSpeakingPlan`),
      maxDurationSeconds: numberRange(entry.maxDurationSeconds, DEFAULT_MAX_DURATION_SECONDS, 10, 43200, `${where}.maxDurationSeconds`),
      timeoutSeconds: numberRange(entry.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS, 0, 300, `${where}.timeoutSeconds`),
      vapiLogs: optional(entry.vapiLogs, 'boolean', `${where}.vapiLogs`) ?? false,
      fillerAfterSeconds: numberRange(entry.fillerAfterSeconds, DEFAULT_FILLER_AFTER_SECONDS, 0, 60, `${where}.fillerAfterSeconds`),
      handOffAfterSeconds: numberRange(entry.handOffAfterSeconds, DEFAULT_HAND_OFF_AFTER_SECONDS, 1, 300, `${where}.handOffAfterSeconds`),
      summaryTo: summaryToOf(entry.summaryTo, `${where}.summaryTo`),
    };
    const voiceLayer = voiceLayerOf(entry.voiceLayer, `${where}.voiceLayer`);
    if (agent.fillerAfterSeconds > 0 && agent.fillerAfterSeconds >= agent.handOffAfterSeconds) {
      fail(`${where}.fillerAfterSeconds must be less than handOffAfterSeconds, or 0 for no filler.`);
    }
    // Vapi gives up on a model request that sends nothing for timeoutSeconds
    // (0 is read as Vapi's default, 20): the handoff has to come first.
    if (agent.handOffAfterSeconds >= (agent.timeoutSeconds || DEFAULT_TIMEOUT_SECONDS)) {
      fail(`${where}.handOffAfterSeconds must be less than timeoutSeconds (${agent.timeoutSeconds || DEFAULT_TIMEOUT_SECONDS}), or Vapi gives up on a slow turn before it is handed off.`);
    }
    const stored = secrets[agentId] ?? {};
    const problem = secretsProblem(agentId, stored, wantsPasscode);
    if (problem) {
      skipped.push({ agentId, why: `vapi: ${agentId} ${problem}` });
      continue;
    }
    const voiceKey = typeof stored.voiceKey === 'string' && stored.voiceKey.length > 0 ? stored.voiceKey : undefined;
    if (voiceLayer && !voiceKey && !voiceLayer.local) {
      notes.push({ agentId, why: `vapi: ${agentId} has a voiceLayer but no voiceKey stored, so its callers hear the fixed fillers. Store the key with \`stratus channel set vapi --agent ${agentId} voiceKey\`.` });
    }
    agents.set(agentId, {
      ...agent,
      voiceLayer: voiceLayer && (voiceKey || voiceLayer.local) ? { url: voiceLayer.url, model: voiceLayer.model, ...(voiceKey ? { key: voiceKey } : {}) } : undefined,
      passcode: wantsPasscode ? stored.passcode : undefined,
      secrets: {
        webhookSecret: stored.webhookSecret,
        llmKey: stored.llmKey,
        publicKey: stored.publicKey,
        ...(stored.apiKey ? { apiKey: stored.apiKey } : {}),
        ...(stored.accessClientId ? { accessClientId: stored.accessClientId, accessClientSecret: stored.accessClientSecret } : {}),
      },
    });
  }
  return { publicUrl, listen, agents, skipped, notes };
};
