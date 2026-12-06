/**
 * The plugin's config, checked once at load. It lives in the trusted
 * config's `plugins` block, so it is the operator's word.
 *
 * {
 *   listen?: { host?: '0.0.0.0', port?: 8787 },
 *   devices: {
 *     <deviceId>: { tokenSha256: '<64 hex>', agents: ['blair', 'scout'], defaultAgent?: 'blair', owner?: 'Dylan', greetOnWake?: true }
 *   },
 *   principals?: [<deviceId>],        // the operator's devices: turns carry the `user` label
 *   admit?: 'principals' | 'anyone',  // who may start a turn; default principals
 *   approvers?: [<deviceId>],         // who may answer approvals, for every agent
 *   speech?: { stt?: { provider, ... }, tts?: { provider, ... } },
 *   alerts?: { queueLimit?: 50 },
 *   handOffAfterSeconds?: 15,         // a turn this long lets the device go; its answer comes as an alert
 *   timeZone?: 'America/New_York',    // the clock a wake greeting reads; the host's when unset
 *   agents?: {
 *     <agentId>: { epaperAvatar?, avatar?, avatarTuning?, voice?, approvers? }
 *   }
 * }
 *
 * The devices bind the channel: the agents it carries are the ones some
 * device lists. An `agents` entry only adds settings (an avatar, a voice,
 * its own approvers); an agent without one gets the generated tile and the
 * default voice.
 *
 * The host checks every `agents.<id>` entry against the same schema as the
 * top level, so the per-agent keys are top-level schema keys too. Here they
 * are refused at the top level, where they would mean "every agent".
 *
 * A mistake throws, naming the setting: the operator wrote it and should
 * hear at once rather than find a device that never connects.
 */
import { isAbsolute } from 'node:path';
import { DEFAULT_HIGH_PASS_HZ } from './speech/shaping.js';

export const DEFAULT_HOST = '0.0.0.0';
export const DEFAULT_PORT = 8787;
export const DEFAULT_QUEUE_LIMIT = 50;
/** How long a turn holds the device before the answer is sent as an alert instead (0: never). */
export const DEFAULT_HAND_OFF_SECONDS = 15;
export const MAX_QUEUE_LIMIT = 1000;

export const DEVICE_ID = /^[A-Za-z0-9_-]{1,32}$/;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const SHA256_HEX = /^[0-9a-f]{64}$/i;
// A person's display name, as core accepts one for a direct message's `with`.
const OWNER_NAME = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} .'\u2019-]{0,63}$/u;
const PER_AGENT_ONLY = ['epaperAvatar', 'avatar', 'avatarTuning', 'voice', 'fallbackVoice'];
const STT_PROVIDERS = ['local', 'openai', 'fake'];
const TTS_PROVIDERS = ['local', 'openai', 'elevenlabs', 'fake'];

export const DEFAULT_TUNING = Object.freeze({ black: 50, gamma: 0.8, focus: [0.5, 0.4], zoom: 1, smallZoom: 1.8, background: 'black' });

const fail = (message) => {
  throw new Error(`plugin-pager: ${message}`);
};

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const deviceList = (value, where, devices) => {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    fail(`${where} must be a list of device ids.`);
  }
  for (const id of value) {
    if (!devices.has(id)) {
      fail(`${where} names ${JSON.stringify(id)}, which is not under devices.`);
    }
  }
  return new Set(value);
};

const imageSource = (value, where) => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(`${where} must be an https:// or http:// image URL or an absolute path.`);
  }
  const source = value.trim();
  if (/^https?:\/\//i.test(source)) {
    try {
      new URL(source);
    } catch {
      fail(`${where} is not a valid URL: ${JSON.stringify(source)}.`);
    }
    return source;
  }
  if (!isAbsolute(source)) {
    fail(`${where} must be an https:// or http:// URL or an absolute path; got ${JSON.stringify(source)}.`);
  }
  return source;
};

const number = (value, where, { min, max, exclusiveMin = false }) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || (exclusiveMin ? value <= min : value < min) || value > max) {
    fail(`${where} must be a number ${exclusiveMin ? 'above' : 'from'} ${min}${max === Infinity ? '' : ` to ${max}`}; got ${JSON.stringify(value)}.`);
  }
  return value;
};

/** Avatar tuning over the defaults; every key optional. */
export const parseTuning = (value, where) => {
  if (value === undefined) {
    return { ...DEFAULT_TUNING };
  }
  if (!isObject(value)) {
    fail(`${where} must be an object.`);
  }
  const known = new Set(['black', 'gamma', 'focus', 'zoom', 'smallZoom', 'background']);
  for (const key of Object.keys(value)) {
    if (!known.has(key)) {
      fail(`${where} has no setting named ${JSON.stringify(key)}.`);
    }
  }
  const tuning = { ...DEFAULT_TUNING };
  if (value.black !== undefined) tuning.black = number(value.black, `${where}.black`, { min: 0, max: 254 });
  if (value.gamma !== undefined) tuning.gamma = number(value.gamma, `${where}.gamma`, { min: 0, max: 10, exclusiveMin: true });
  if (value.zoom !== undefined) tuning.zoom = number(value.zoom, `${where}.zoom`, { min: 1, max: 10 });
  if (value.smallZoom !== undefined) tuning.smallZoom = number(value.smallZoom, `${where}.smallZoom`, { min: 1, max: 10 });
  if (value.background !== undefined) {
    if (value.background !== 'black' && value.background !== 'white') {
      fail(`${where}.background must be "black" or "white"; got ${JSON.stringify(value.background)}.`);
    }
    tuning.background = value.background;
  }
  if (value.focus !== undefined) {
    if (!Array.isArray(value.focus) || value.focus.length !== 2) {
      fail(`${where}.focus must be [x, y], each a fraction from 0 to 1.`);
    }
    tuning.focus = value.focus.map((entry, index) => number(entry, `${where}.focus[${index}]`, { min: 0, max: 1 }));
  }
  return tuning;
};

const parseSpeech = (value, platform) => {
  if (value !== undefined && !isObject(value)) {
    fail('speech must be an object with stt and tts.');
  }
  const side = (raw, which, providers) => {
    if (raw !== undefined && !isObject(raw)) {
      fail(`speech.${which} must be an object like { "provider": "local" }.`);
    }
    const entry = { provider: 'local', ...(raw ?? {}) };
    if (!providers.includes(entry.provider)) {
      fail(`speech.${which}.provider must be one of ${providers.join(', ')}; got ${JSON.stringify(entry.provider)}.`);
    }
    for (const key of ['model', 'binary', 'language', 'voice', 'baseUrl', 'fixtures', 'fallback']) {
      if (entry[key] !== undefined && (typeof entry[key] !== 'string' || entry[key].trim().length === 0)) {
        fail(`speech.${which}.${key} must be a non-empty string.`);
      }
    }
    if (entry.timeoutMs !== undefined) {
      number(entry.timeoutMs, `speech.${which}.timeoutMs`, { min: 1000, max: 600_000 });
    }
    if (entry.fallback !== undefined && !['local', 'none'].includes(entry.fallback)) {
      fail(`speech.${which}.fallback must be "local" or "none"; got ${JSON.stringify(entry.fallback)}.`);
    }
    return entry;
  };
  const stt = side(value?.stt, 'stt', STT_PROVIDERS);
  const tts = side(value?.tts, 'tts', TTS_PROVIDERS);
  if (stt.provider === 'local' && stt.model === undefined) {
    fail('speech.stt.model is required for the local provider: the path to a whisper.cpp model, like ~/models/ggml-base.en.bin.');
  }
  if (stt.provider === 'local' && !isAbsolute(stt.model.replace(/^~(?=\/)/, '/'))) {
    fail(`speech.stt.model must be an absolute path (~/ is allowed); got ${JSON.stringify(stt.model)}.`);
  }
  if (tts.provider === 'local' && platform !== 'darwin') {
    fail('speech.tts.provider "local" uses macOS `say`, which this machine does not have. Use "openai" or "elevenlabs" here.');
  }
  if (tts.provider === 'elevenlabs') {
    // Falling back to say keeps the pager talking through an outage; it
    // needs a Mac, so elsewhere a failed turn is a tts_failed.
    tts.fallback ??= platform === 'darwin' ? 'local' : 'none';
    if (tts.fallback === 'local' && platform !== 'darwin') {
      fail('speech.tts.fallback "local" uses macOS `say`, which this machine does not have. Use "none" here.');
    }
  }
  const speaker = { highPassHz: DEFAULT_HIGH_PASS_HZ, compress: true };
  if (value?.speaker !== undefined) {
    if (!isObject(value.speaker)) {
      fail('speech.speaker must be { "highPassHz": 250, "compress": true }.');
    }
    if (value.speaker.highPassHz !== undefined) speaker.highPassHz = number(value.speaker.highPassHz, 'speech.speaker.highPassHz', { min: 0, max: 2000 });
    if (value.speaker.compress !== undefined) {
      if (typeof value.speaker.compress !== 'boolean') fail('speech.speaker.compress must be true or false.');
      speaker.compress = value.speaker.compress;
    }
  }
  return { stt, tts, speaker };
};

/**
 * `platform` is `process.platform` unless a test says otherwise. Returns
 * `{ listen, devices, agents, settings(agentId), principals, admit,
 * approversFor(agentId), speech, queueLimit }`.
 */
export const parsePagerConfig = (raw = {}, { platform = process.platform } = {}) => {
  if (!isObject(raw)) {
    fail('the config block must be an object.');
  }
  for (const key of PER_AGENT_ONLY) {
    if (raw[key] !== undefined) {
      fail(`${key} is set per agent: put it under agents.<agentId>.${key}.`);
    }
  }

  const listen = { host: DEFAULT_HOST, port: DEFAULT_PORT };
  if (raw.listen !== undefined) {
    if (!isObject(raw.listen)) {
      fail('listen must be { "host": "0.0.0.0", "port": 8787 }.');
    }
    if (raw.listen.host !== undefined) {
      if (typeof raw.listen.host !== 'string' || raw.listen.host.trim().length === 0) {
        fail('listen.host must be an address to listen on, like 0.0.0.0 or 192.168.1.20.');
      }
      listen.host = raw.listen.host.trim();
    }
    if (raw.listen.port !== undefined) {
      if (!Number.isInteger(raw.listen.port) || raw.listen.port < 0 || raw.listen.port > 65535) {
        fail(`listen.port must be a port number; got ${JSON.stringify(raw.listen.port)}.`);
      }
      listen.port = raw.listen.port;
    }
  }

  const devices = new Map();
  if (raw.devices !== undefined && !isObject(raw.devices)) {
    fail('devices must be an object keyed by device id.');
  }
  for (const [id, entry] of Object.entries(raw.devices ?? {})) {
    const where = `devices.${id}`;
    if (!DEVICE_ID.test(id)) {
      fail(`${where}: a device id is 1 to 32 letters, digits, - or _.`);
    }
    if (!isObject(entry)) {
      fail(`${where} must be an object with tokenSha256 and agents.`);
    }
    if (typeof entry.tokenSha256 !== 'string' || !SHA256_HEX.test(entry.tokenSha256)) {
      fail(`${where}.tokenSha256 must be the 64-character hex SHA-256 of the device's token. \`pager-setup token ${id}\` prints it.`);
    }
    if (!Array.isArray(entry.agents) || entry.agents.length === 0 || entry.agents.some((agent) => typeof agent !== 'string' || !AGENT_ID.test(agent))) {
      fail(`${where}.agents must list the agent ids this device may talk to, in the order it cycles them.`);
    }
    if (new Set(entry.agents).size !== entry.agents.length) {
      fail(`${where}.agents lists an agent twice.`);
    }
    const defaultAgent = entry.defaultAgent ?? entry.agents[0];
    if (!entry.agents.includes(defaultAgent)) {
      fail(`${where}.defaultAgent must be one of its agents (${entry.agents.join(', ')}).`);
    }
    if (entry.owner !== undefined && (typeof entry.owner !== 'string' || !OWNER_NAME.test(entry.owner.trim()))) {
      fail(`${where}.owner must be the name of the person who carries it, like "Dylan" (letters, digits, spaces, . ' -, at most 64).`);
    }
    if (entry.greetOnWake !== undefined && typeof entry.greetOnWake !== 'boolean') {
      fail(`${where}.greetOnWake must be true or false: whether its agent greets the owner when the pager is switched on.`);
    }
    const known = new Set(['tokenSha256', 'agents', 'defaultAgent', 'owner', 'greetOnWake']);
    for (const key of Object.keys(entry)) {
      if (!known.has(key)) {
        fail(`${where} has no setting named ${JSON.stringify(key)}.`);
      }
    }
    devices.set(id, {
      id,
      tokenSha256: entry.tokenSha256.toLowerCase(),
      agents: [...entry.agents],
      defaultAgent,
      owner: entry.owner?.trim(),
      greetOnWake: entry.greetOnWake ?? true,
    });
  }

  const principals = deviceList(raw.principals, 'principals', devices) ?? new Set();
  const admit = raw.admit ?? 'principals';
  if (admit !== 'principals' && admit !== 'anyone') {
    fail(`admit must be "principals" or "anyone"; got ${JSON.stringify(admit)}.`);
  }
  const approvers = deviceList(raw.approvers, 'approvers', devices) ?? new Set();

  const agentSettings = new Map();
  if (raw.agents !== undefined && !isObject(raw.agents)) {
    fail('agents must be an object keyed by agent id.');
  }
  for (const [agentId, entry] of Object.entries(raw.agents ?? {})) {
    const where = `agents.${agentId}`;
    if (!isObject(entry)) {
      fail(`${where} must be an object.`);
    }
    for (const key of Object.keys(entry)) {
      if (![...PER_AGENT_ONLY, 'approvers'].includes(key)) {
        fail(`${where}.${key} is not a per-agent setting. An agent may set ${[...PER_AGENT_ONLY, 'approvers'].join(', ')}.`);
      }
    }
    for (const key of ['voice', 'fallbackVoice']) {
      if (entry[key] !== undefined && (typeof entry[key] !== 'string' || entry[key].trim().length === 0)) {
        fail(`${where}.${key} must be a voice name or id.`);
      }
    }
    agentSettings.set(agentId, {
      epaperAvatar: imageSource(entry.epaperAvatar, `${where}.epaperAvatar`),
      avatar: imageSource(entry.avatar, `${where}.avatar`),
      tuning: parseTuning(entry.avatarTuning, `${where}.avatarTuning`),
      voice: entry.voice?.trim(),
      fallbackVoice: entry.fallbackVoice?.trim(),
      approvers: deviceList(entry.approvers, `${where}.approvers`, devices),
    });
  }

  let handOffAfterSeconds = DEFAULT_HAND_OFF_SECONDS;
  if (raw.handOffAfterSeconds !== undefined) {
    handOffAfterSeconds = number(raw.handOffAfterSeconds, 'handOffAfterSeconds', { min: 0, max: 600 });
  }

  let timeZone;
  if (raw.timeZone !== undefined) {
    let valid = typeof raw.timeZone === 'string' && raw.timeZone.trim().length > 0;
    if (valid) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: raw.timeZone.trim() });
      } catch {
        valid = false;
      }
    }
    if (!valid) {
      fail(`timeZone must be an IANA time zone like "America/New_York"; got ${JSON.stringify(raw.timeZone)}.`);
    }
    timeZone = raw.timeZone.trim();
  }

  let queueLimit = DEFAULT_QUEUE_LIMIT;
  if (raw.alerts !== undefined) {
    if (!isObject(raw.alerts)) {
      fail('alerts must be { "queueLimit": 50 }.');
    }
    if (raw.alerts.queueLimit !== undefined) {
      if (!Number.isInteger(raw.alerts.queueLimit) || raw.alerts.queueLimit < 1 || raw.alerts.queueLimit > MAX_QUEUE_LIMIT) {
        fail(`alerts.queueLimit must be a whole number from 1 to ${MAX_QUEUE_LIMIT}.`);
      }
      queueLimit = raw.alerts.queueLimit;
    }
  }

  // Speech is checked only once there is a device to speak to, so an
  // installed plugin with nothing configured yet still loads.
  const speech = devices.size > 0 ? parseSpeech(raw.speech, platform) : undefined;

  const agents = [...new Set([...devices.values()].flatMap((device) => device.agents))];
  const blank = { epaperAvatar: undefined, avatar: undefined, tuning: { ...DEFAULT_TUNING }, voice: undefined, fallbackVoice: undefined, approvers: undefined };

  return {
    listen,
    devices,
    agents,
    principals,
    admit,
    speech,
    queueLimit,
    handOffAfterSeconds,
    timeZone,
    /** One agent's own settings, or the blank ones. */
    settings: (agentId) => agentSettings.get(agentId) ?? blank,
    /** The devices that may answer this agent's approvals: its own list, else the fleet's. */
    approversFor: (agentId) => agentSettings.get(agentId)?.approvers ?? approvers,
    /** The agent ids that have an entry under `agents`, as written. */
    agentEntries: [...agentSettings.keys()],
    /** The policy core's admission helpers read: device ids are this channel's sender ids. */
    senderPolicy: { principals: [...principals], admit },
  };
};
