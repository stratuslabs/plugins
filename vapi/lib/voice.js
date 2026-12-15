import { spokenKeys } from './speakable.js';

/**
 * The voice layer: an optional fast model, with no tools, that says what
 * the agent is doing while the caller waits. It never answers the caller.
 * Every caller turn still goes to the agent, and the agent's own words are
 * the answer; this only replaces the fixed fillers ("Give me a sec.", the
 * handoff line) with a line made for the moment.
 *
 * It talks to any OpenAI-compatible chat completions endpoint
 * (`voiceLayer.url` and `.model` in the config, the key stored as the
 * channel secret `voiceKey`). It sees the call's recent turns after the
 * passcode gate, what the agent is doing in plain words ("checking notes")
 * and what a background task the call started is doing now, never the
 * agent's memory, notes, tool inputs or results.
 *
 * `askVoice` never throws: a slow, failing or odd answer comes back as
 * `why`, and the caller hears the fixed line instead.
 */

/** The longest line the voice layer may say, in characters. */
export const VOICE_MAX_CHARS = 120;
/** How long a voice request may take before it is cut off. */
export const VOICE_TIMEOUT_MS = 8_000;
/** Turns of the call the voice model sees. */
export const VOICE_TURNS = 6;
const MAX_COMPLETION_TOKENS = 60;

const SYSTEM = [
  "You are the voice of an assistant on a phone call. The assistant is busy working on what the caller just said, and you fill the wait.",
  'You have no tools and know nothing beyond this conversation, so you never answer: no facts, numbers, names, times, dates or results, even ones you think you know, and no guesses.',
  'Say one short, natural spoken sentence in first person, as the assistant, under 15 words. Plain words only: no markdown, lists, emoji or quotes.',
  "Don't greet, don't ask a question, and don't promise anything except that you're working on it.",
].join(' ');

const TASKS = {
  opening: 'Acknowledge what the caller just asked, in your own words, and say you are on it.',
  handoff: "This is taking a while. Say what you're still doing, from the activity below, without any result. Don't say when you'll be done or that you'll get back to them: that is said right after you.",
};

const textOf = (content) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join(' ');
  return '';
};

/**
 * The call's turns from `after` on (where the passcode gate let the call
 * through, so a keypad code is never among them): the caller's words and
 * the agent's replies, the last `limit`, oldest first.
 */
export const recentTurns = (messages, after = 0, limit = VOICE_TURNS) => (Array.isArray(messages) ? messages : [])
  .slice(Math.max(0, after))
  .filter((message) => message?.role === 'user' || message?.role === 'assistant')
  .map((message) => ({ who: message.role === 'user' ? 'Caller' : 'You', text: textOf(message.content).replace(/\s+/g, ' ').trim() }))
  .filter((turn) => turn.text.length > 0)
  .slice(-limit);

/**
 * What a started tool (`{ toolName, input }`, as `tool.called` carries it)
 * is doing, in plain words. Only for a core without the activity feed
 * (before Stratus 0.15.5): a newer core says it in the tool's own words,
 * `session.activity`, and the line uses those.
 */
export const activityOf = (call) => {
  const name = call?.toolName;
  if (typeof name !== 'string' || name.length === 0) return undefined;
  if (name === 'memory.recall') return 'checking notes';
  if (name.startsWith('web.')) return 'searching the web';
  if (name === 'message.read') return call.input?.source?.channel === 'slack' ? 'reading Slack' : 'reading messages';
  return `using ${name}`;
};

/** The model's text as one line to say, or why it can't be said. */
const lineOf = (text) => {
  const plain = spokenKeys(text)
    .replace(/[*_`#>~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'“‘]+|["'”’]+$/g, '')
    .trim();
  if (plain.length === 0) return { why: 'the voice model gave no line' };
  const sentences = plain.match(/[^.!?]+(?:[.!?]+|$)/g).map((sentence) => sentence.trim()).filter(Boolean);
  let line = '';
  for (const sentence of sentences) {
    const next = line ? `${line} ${sentence}` : sentence;
    if (next.length > VOICE_MAX_CHARS) break;
    line = next;
  }
  if (line.length === 0) return { why: `the voice model's line was too long to say (over ${VOICE_MAX_CHARS} characters)` };
  return { line: /[.!?]$/.test(line) ? line : `${line}.` };
};

/**
 * An error's message for the log, with the key taken out: an HTTP client
 * can quote a header it refuses, and may have turned the key's line breaks
 * into spaces, so each piece of it goes too.
 */
const describe = (error, key) => {
  let text = error instanceof Error ? error.message : String(error);
  if (key) {
    const pieces = [key, ...key.split(/\s+/)].filter((piece) => piece.length >= 4).sort((a, b) => b.length - a.length);
    for (const piece of pieces) text = text.split(piece).join('[voiceKey]');
  }
  return text.replace(/\s+/g, ' ').trim();
};

/**
 * One line from the voice model for `moment` ('opening' or 'handoff'),
 * given the call's recent `turns`, the agent's `activity` so far, and what
 * the call's running background tasks are doing (`background`).
 * Resolves `{ line }`, or `{ why }` when there is none to say, with
 * `aborted: true` when `signal` cut it off (not a failure to report).
 */
export const askVoice = async ({ fetch, voice, moment, turns = [], activity = [], background = [], signal, timeoutMs = VOICE_TIMEOUT_MS }) => {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signals = signal ? [signal, timeout] : [timeout];
  const transcript = turns.length > 0 ? turns.map(({ who, text }) => `${who}: ${text}`).join('\n') : '(no words yet)';
  const doing = activity.length > 0 ? `\n\nWhat you're doing so far: ${activity.join(', ')}.` : '';
  const behind = background.length > 0 ? `\n\nStill running in the background: ${background.join(', ')}.` : '';
  const body = {
    model: voice.model,
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: `The call so far:\n${transcript}${doing}${behind}\n\n${TASKS[moment] ?? TASKS.opening}` },
    ],
    max_completion_tokens: MAX_COMPLETION_TOKENS,
    stream: false,
  };
  try {
    const response = await fetch(voice.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(voice.key ? { authorization: `Bearer ${voice.key}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.any(signals),
    });
    if (!response.ok) return { why: `the voice model answered ${response.status}` };
    const answer = await response.json();
    const text = textOf(answer?.choices?.[0]?.message?.content);
    return lineOf(text);
  } catch (error) {
    if (signal?.aborted) return { why: 'cut off', aborted: true };
    if (timeout.aborted) return { why: `the voice model took longer than ${timeoutMs} ms` };
    return { why: `the voice model could not be reached (${describe(error, voice.key)})` };
  }
};
