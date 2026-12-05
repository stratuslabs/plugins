/**
 * What the device's small screen shows for an approval, and how its answer
 * is recorded.
 *
 * The screen has room for a 40-character title and a 100-character detail,
 * so a prompt names the agent and the tool and shows as much of the call's
 * arguments as fits. Core records a yes as the person's own for the call
 * only when they saw all of it (`shownInFull`), which here means every
 * argument fit, unchanged, in the detail line. That is rare, and it is the
 * honest answer: a cut or transliterated prompt still settles the call, it
 * just never vouches for it.
 */
import { clip, toAscii } from './text.js';

export const TITLE_LIMIT = 40;
export const DETAIL_LIMIT = 100;
export const LABEL_LIMIT = 12;

const valueText = (value) => (typeof value === 'string' ? value : JSON.stringify(value));

/** `key: value; key: value` for a call's input, in its own order. */
export const argumentsLine = (input) => {
  if (input === null || typeof input !== 'object') {
    return input === undefined ? '' : valueText(input);
  }
  return Object.entries(input).map(([key, value]) => `${key}: ${valueText(value)}`).join('; ');
};

/**
 * The prompt's text: `{ title, detail, approveLabel, denyLabel,
 * shownInFull }`. `agentName` is the agent the call is for; `forName`
 * names the agent a delegated call was asked for, when that differs.
 */
export const approvalPrompt = ({ agentName, forName, toolName, input, origin }) => {
  const who = forName && forName !== agentName ? `${agentName} for ${forName}` : agentName;
  const title = clip(`${who}: ${toolName}?`, TITLE_LIMIT);
  const args = argumentsLine(input);
  const full = origin ? `at ${origin}${args ? `; ${args}` : ''}` : args;
  const detail = clip(full, DETAIL_LIMIT);
  return {
    title,
    detail,
    approveLabel: 'Approve',
    denyLabel: 'Deny',
    // Equal only when nothing was cut, collapsed or transliterated.
    shownInFull: detail === full && toAscii(full) === full,
  };
};

/**
 * What the device is told when an approval settles. `approved` and
 * `denied` only for an answer this device gave; one given anywhere else,
 * or by another device, is `elsewhere`; one nobody gave is `expired`.
 */
export const outcomeFor = (event, actor) => {
  if (event.reason === 'decided' && event.actor === actor) {
    return event.answer === 'deny' ? 'denied' : 'approved';
  }
  if (event.reason === 'timeout' || event.reason === 'cancelled') {
    return 'expired';
  }
  return 'elsewhere';
};
