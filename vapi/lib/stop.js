/**
 * Whether a caller turn asks the agent to stop: only a stop phrase, in any
 * case, with any punctuation the transcriber added. Anything more ("stop
 * the deploy and tell me why") is an ordinary turn for the agent to read.
 * Who may stop is already settled: only a caller who got through the
 * allowlist (and the passcode, when there is one) reaches this.
 */
const PHRASES = new Set(['stop', 'stop it', 'stop that', 'stop now', 'please stop', 'stop please', 'okay stop', 'ok stop']);

export const isStopPhrase = (text) => typeof text === 'string'
  && PHRASES.has(text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim());
