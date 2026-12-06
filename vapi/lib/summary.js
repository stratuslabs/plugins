/**
 * After a call: the one log line and the summary request.
 *
 * Vapi sends `end-of-call-report` once the call is over. The plugin logs
 * one line for it (call id, length, ended reason, caller turns) with no
 * word of what was said, and, for an agent with `summaryTo`, dispatches one
 * more message into the call's session asking the agent to post a summary
 * there with `message.send`. The session already holds every caller turn
 * and every reply, so the report's transcript is never read.
 */

/** The summary's key: a report Vapi sends again resolves to the same turn. */
export const summaryKeyFor = (callId) => `vapi:${callId}:end`;

/** Vapi's ended reason, when it looks like one (`customer-ended-call`); never free text into a log. */
export const reasonOf = (value) => (typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,99}$/i.test(value) ? value : 'no reason given');

const timeOf = (value) => (typeof value === 'string' ? Date.parse(value) : Number.NaN);

/** How long the call lasted, from the report's times: `48s`, `4m 13s`, or `an unknown time`. */
export const lengthOf = (message) => {
  const started = timeOf(message?.startedAt ?? message?.call?.startedAt);
  const ended = timeOf(message?.endedAt ?? message?.call?.endedAt);
  if (!Number.isFinite(started) || !Number.isFinite(ended) || ended < started) {
    return 'an unknown time';
  }
  const seconds = Math.round((ended - started) / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

/** The message that asks the agent for the summary: the plugin's words, with the destination from trusted config. */
export const summaryRequest = ({ reason, summaryTo }) => {
  const { thread, ...destination } = summaryTo;
  const call = JSON.stringify({ destination, ...(thread !== undefined ? { thread } : {}) });
  return [
    `(The phone call has ended: ${reason}. Nothing more can be said on it.`,
    `Post a short written summary of the call with message.send, using ${call}:`,
    'what was discussed, the decisions made, and anything left to do or waiting on someone.',
    'It is read, not heard, so write it as an ordinary text message.)',
  ].join(' ');
};
