/**
 * Which macOS `say` voice an agent speaks with when its config names none.
 *
 * `say -v '?'` lists every installed voice as `Name  locale  # sample`. The
 * best ones are the downloadable Premium voices, then Enhanced, then the
 * standard ones; the Eloquence voices (Eddy, Flo, Reed and family) come
 * after those, and the novelty voices (Bells, Zarvox and friends) are never
 * picked. Agents without a voice get different voices from the best tier
 * there is, each chosen from a hash of its id, so an agent keeps its voice
 * as long as the installed voices and the roster stay the same.
 */
import { createHash } from 'node:crypto';

/** Never picked: sound effects, not voices. */
const NOVELTY = new Set([
  'Albert', 'Bad News', 'Bahh', 'Bells', 'Boing', 'Bubbles', 'Cellos', 'Deranged', 'Good News', 'Hysterical',
  'Jester', 'Junior', 'Kathy', 'Fred', 'Organ', 'Pipe Organ', 'Ralph', 'Superstar', 'Trinoids', 'Whisper', 'Wobble', 'Zarvox',
]);
/** Picked only after every better voice: clear, but robotic. */
const ELOQUENCE = new Set(['Eddy', 'Flo', 'Grandma', 'Grandpa', 'Reed', 'Rocko', 'Sandy', 'Shelley']);

export const PREMIUM_HINT = 'System Settings > Accessibility > Spoken Content > System voice > Manage Voices';

const baseName = (name) => name.replace(/\s*\(.*$/, '').trim();

/** `{ name, locale, tier }` for each voice `say -v '?'` lists; tier 3 Premium, 2 Enhanced, 1 standard, 0 Eloquence. */
export const parseSayVoices = (stdout) => {
  const voices = [];
  const seen = new Set();
  for (const line of String(stdout).split('\n')) {
    const match = /^(.*?)\s+([a-z]{2,3}_[A-Za-z0-9]{2,4})\s+#/.exec(line);
    if (!match) continue;
    const name = match[1].trim();
    const base = baseName(name);
    if (NOVELTY.has(base) || seen.has(name)) continue;
    seen.add(name);
    const tier = /\(Premium\)/i.test(name) ? 3 : /\(Enhanced\)/i.test(name) ? 2 : ELOQUENCE.has(base) ? 0 : 1;
    voices.push({ name, locale: match[2], tier });
  }
  return voices;
};

const hashOf = (text) => createHash('sha256').update(text).digest().readUInt32BE(0);

/**
 * Voices for a set of agents, from every voice of `language`'s language.
 * Quality comes before accent: within a tier, the exact locale (like
 * `en_US`) goes first, then the language's other locales (`en_GB`, `en_AU`),
 * and only then the next tier down, so a standard British voice beats a
 * robotic Eloquence American one. Agents are served in the order given (the
 * config's order, so the first device's default agent gets the best voice),
 * and within a group each agent starts at its id's hash and takes the first
 * voice nobody took.
 */
export const assignVoices = (voices, agentIds, language = 'en_US') => {
  const lang = language.split('_')[0];
  // Higher rank is better: the tier, then the exact locale over another of the same language.
  const rank = (voice) => voice.tier * 2 + (voice.locale === language ? 1 : 0);
  const candidates = voices
    .filter((voice) => voice.locale.split('_')[0] === lang)
    .sort((a, b) => rank(b) - rank(a) || a.name.localeCompare(b.name));
  const assigned = new Map();
  if (candidates.length === 0) return assigned;
  const waiting = [...new Set(agentIds)];
  for (const level of [...new Set(candidates.map(rank))]) {
    const group = candidates.filter((voice) => rank(voice) === level);
    const taken = new Set();
    while (waiting.length > 0 && taken.size < group.length) {
      const agentId = waiting.shift();
      const start = hashOf(agentId) % group.length;
      for (let step = 0; step < group.length; step += 1) {
        const voice = group[(start + step) % group.length];
        if (!taken.has(voice.name)) {
          taken.add(voice.name);
          assigned.set(agentId, voice);
          break;
        }
      }
    }
  }
  // More agents than voices: the rest share, from the best group.
  const best = candidates.filter((voice) => rank(voice) === rank(candidates[0]));
  for (const agentId of waiting) {
    assigned.set(agentId, best[hashOf(agentId) % best.length]);
  }
  return assigned;
};

/**
 * `voiceFor(agentId)`: the voice to give `say` for an agent with none set,
 * or undefined (say's own default) when nothing suitable is installed.
 * Reads the installed voices once, logs each agent's pick, and says once
 * how to install a Premium voice when there is none for the language.
 */
export const createVoicePicker = ({ run, agentIds, language = 'en_US', log = () => {}, warn = () => {}, channel = 'speech' }) => {
  let ready;
  const load = async () => {
    let voices = [];
    try {
      voices = parseSayVoices((await run('say', ['-v', '?'], { timeoutMs: 15_000 })).stdout);
    } catch (error) {
      warn(`${channel}: could not list the installed say voices, so say's own default is used: ${error instanceof Error ? error.message : String(error)}`);
    }
    const assigned = assignVoices(voices, agentIds, language);
    for (const [agentId, voice] of assigned) {
      log(`${channel}: ${agentId} speaks with the ${voice.name} voice (${['Eloquence', 'standard', 'Enhanced', 'Premium'][voice.tier]})`);
    }
    const lang = language.split('_')[0];
    if (!voices.some((voice) => voice.tier === 3 && voice.locale.split('_')[0] === lang)) {
      log(`${channel}: no Premium ${language} voice is installed. For a better local voice, add one in ${PREMIUM_HINT}, then restart.`);
    }
    return assigned;
  };
  return {
    voiceFor: async (agentId) => {
      ready ??= load();
      return (await ready).get(agentId)?.name;
    },
  };
};
