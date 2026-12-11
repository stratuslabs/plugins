import { maskHandle, normalizeHandle } from './handles.js';

/**
 * The plugin's config, checked once at load, in the host's plugin-block
 * shape: settings at the top are every agent's defaults, and
 * `agents.<id>` says what differs for one agent. A key in an agent's entry
 * replaces the default whole; lists are not merged.
 *
 * {
 *   approvers: [person],         // who may answer its approvals, by text
 *   principals?: [person],       // trusted senders; defaults to the approvers
 *   admit?: 'principals' | 'anyone',  // default 'principals': anyone can text a number
 *   replayCapHours?: 24,         // a message caught up later than this after it was sent is not answered
 *   linkPreviews?: true,         // false: the agent's links go out without Messages' preview
 *   agents?: { <agentId>: { ...any of the above } }
 * }
 *
 * A person is a handle, an Apple ID email or a phone number in E.164
 * form, or `{ name, handle }`. A named person is texted by name
 * (`message.send`, schedules, `imessage.send_file`), and the agent sees
 * the name where it would see their number, so the number never has to
 * reach its prompt, memory or another channel.
 *
 * What binds an agent to the channel is its Photon project, stored as the
 * channel's transport secrets (`stratus channel set imessage-photon
 * --agent <id> projectId projectSecret`). An agent with secrets but no
 * approvers is refused, with the reason: nobody could answer its approvals.
 */

const AGENT_ID = /^[a-z0-9][a-z0-9_-]*$/;
const KNOWN = new Set(['approvers', 'principals', 'admit', 'replayCapHours', 'linkPreviews']);

/**
 * A person's name: up to 40 letters, digits, spaces, dots, apostrophes and
 * hyphens, with a letter in it. Never an email or a phone number, so a
 * `to` is a name or a handle and can't be both.
 */
const NAME = /^[\p{L}\p{N}][\p{L}\p{N} .'\u2019-]{0,39}$/u;

/** How a name is matched: any case, runs of whitespace as one space. */
export const nameKey = (name) => name.trim().replace(/\s+/g, ' ').toLowerCase();

/** Records `handle`'s name in `naming`, refusing one that isn't a name or that two people would share. */
const nameHandle = (naming, handle, raw, where) => {
  const name = typeof raw === 'string' ? raw.trim().replace(/ {2,}/g, ' ') : '';
  if (!NAME.test(name) || !/\p{L}/u.test(name)) {
    throw new Error(`plugin-imessage-photon: ${where} has the name ${JSON.stringify(raw)}, which is not a name: up to 40 letters, digits, spaces, dots, apostrophes or hyphens, with at least one letter, and never an email or a phone number.`);
  }
  const key = nameKey(name);
  const had = naming.names.get(handle);
  if (had !== undefined && nameKey(had) !== key) {
    throw new Error(`plugin-imessage-photon: ${where} names ${maskHandle(handle)} both ${JSON.stringify(had)} and ${JSON.stringify(name)}.`);
  }
  const owner = naming.byName.get(key);
  if (owner !== undefined && owner !== handle) {
    throw new Error(`plugin-imessage-photon: ${where} gives the name ${JSON.stringify(name)} to two people; a name is one person's.`);
  }
  if (had === undefined) {
    naming.names.set(handle, name);
    naming.byName.set(key, handle);
  }
};

const handles = (value, where, naming) => {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error(`plugin-imessage-photon: ${where} must be a list of Apple IDs (emails) or phone numbers.`);
  }
  const out = new Set();
  for (const raw of value) {
    const named = raw !== null && typeof raw === 'object' && !Array.isArray(raw);
    if (named && Object.keys(raw).some((key) => key !== 'name' && key !== 'handle')) {
      throw new Error(`plugin-imessage-photon: ${where} has an entry with ${Object.keys(raw).map((key) => JSON.stringify(key)).join(', ')}; a named person has only a "name" and a "handle".`);
    }
    const handle = normalizeHandle(named ? raw.handle : raw);
    if (handle === null) {
      throw new Error(`plugin-imessage-photon: ${where} has ${JSON.stringify(named ? raw.handle ?? null : raw)}, which is not an email or a phone number in E.164 form (like +15551234567).`);
    }
    out.add(handle);
    if (named) {
      nameHandle(naming, handle, raw.name, where);
    }
  }
  return out;
};

/**
 * The handle `to` means for `agent`: the person it names (any case), or
 * else `to` as a handle. Null when it is neither. Whether the agent may
 * text that handle is the caller's to check.
 */
export const handleFor = (agent, to) => {
  if (typeof to === 'string') {
    const named = agent.byName.get(nameKey(to));
    if (named !== undefined) {
      return named;
    }
  }
  return normalizeHandle(to);
};

/** One agent's settings, every one checked; `refused` says why the agent can't be carried. */
const settingsFor = (agentId, where, values) => {
  for (const key of Object.keys(values)) {
    if (!KNOWN.has(key)) {
      throw new Error(`plugin-imessage-photon: ${where} has an unknown setting ${JSON.stringify(key)}.`);
    }
  }
  const naming = { names: new Map(), byName: new Map() };
  const approvers = handles(values.approvers, `${where}.approvers`, naming) ?? new Set();
  const principals = handles(values.principals, `${where}.principals`, naming) ?? new Set(approvers);
  const admit = values.admit ?? 'principals';
  if (admit !== 'principals' && admit !== 'anyone') {
    throw new Error(`plugin-imessage-photon: ${where}.admit must be "principals" or "anyone".`);
  }
  const replayCapHours = values.replayCapHours ?? 24;
  if (typeof replayCapHours !== 'number' || !Number.isFinite(replayCapHours) || replayCapHours <= 0) {
    throw new Error(`plugin-imessage-photon: ${where}.replayCapHours must be a number of hours above 0.`);
  }
  const linkPreviews = values.linkPreviews ?? true;
  if (typeof linkPreviews !== 'boolean') {
    throw new Error(`plugin-imessage-photon: ${where}.linkPreviews must be true or false.`);
  }
  if (approvers.size === 0) {
    return { refused: `no approvers, so nobody could answer its approvals by text. List at least one Apple ID or phone number in approvers, at the top of the plugin block or under agents.${agentId}` };
  }
  return { agent: { approvers, principals, names: naming.names, byName: naming.byName, admit, replayCapMs: replayCapHours * 3_600_000, linkPreviews } };
};

/**
 * `withSecrets` names the agents that have a Photon project stored. The
 * result carries each of them that the config lets onto the channel, the
 * ones refused with why, and the configured agents that have no project
 * stored yet.
 */
export const parsePhotonConfig = (config = {}, { withSecrets = [] } = {}) => {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('plugin-imessage-photon: the plugin config must be an object.');
  }
  const { agents: overrides = {}, ...defaults } = config;
  if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new Error('plugin-imessage-photon: agents must map agent ids to their settings.');
  }
  for (const agentId of Object.keys(overrides)) {
    if (!AGENT_ID.test(agentId)) {
      throw new Error(`plugin-imessage-photon: ${JSON.stringify(agentId)} is not an agent id.`);
    }
    const entry = overrides[agentId] ?? {};
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`plugin-imessage-photon: agents.${agentId} must be an object.`);
    }
  }
  // Every setting is checked, even for an agent with no project yet, so a
  // typo fails the load instead of the day a project is stored.
  settingsFor('', 'the plugin block', defaults);
  const agents = new Map();
  const refused = new Map();
  for (const agentId of new Set([...withSecrets, ...Object.keys(overrides)])) {
    const where = Object.hasOwn(overrides, agentId) ? `agents.${agentId}` : 'the plugin block';
    const result = settingsFor(agentId, where, { ...defaults, ...(overrides[agentId] ?? {}) });
    if (!withSecrets.includes(agentId)) {
      continue;
    }
    if (result.refused) {
      refused.set(agentId, result.refused);
    } else {
      agents.set(agentId, result.agent);
    }
  }
  const unbound = Object.keys(overrides).filter((agentId) => !withSecrets.includes(agentId));
  return { agents, refused, unbound };
};
