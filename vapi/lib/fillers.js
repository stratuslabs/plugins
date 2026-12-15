/**
 * What the caller hears while the agent works and hasn't said a word yet.
 *
 * A tool the agent starts says what's starting: "Checking my notes." for a
 * memory lookup, "Looking that up." on the web, "Checking Slack." for a
 * Slack read. Anything else, and a wait with no tool in it (the silence
 * timer's filler), gets the plain one. Hanging up gets none: the caller
 * hears the goodbye next, not a wait.
 */

export const FILLER = 'Give me a sec.';
export const CHECKING_NOTES = 'Checking my notes.';
export const LOOKING_UP = 'Looking that up.';
export const CHECKING_SLACK = 'Checking Slack.';
export const CHECKING_MESSAGES = 'Checking messages.';

const HANGUP = 'call.hangup';

/** The filler for a tool call (`{ toolName, input }`, as `tool.called` carries it), or undefined for none. */
export const toolFiller = (call) => {
  const name = call?.toolName;
  if (typeof name !== 'string') return FILLER;
  if (name === HANGUP) return undefined;
  if (name === 'memory.recall') return CHECKING_NOTES;
  if (name.startsWith('web.')) return LOOKING_UP;
  if (name === 'message.read') return call.input?.source?.channel === 'slack' ? CHECKING_SLACK : CHECKING_MESSAGES;
  return FILLER;
};
