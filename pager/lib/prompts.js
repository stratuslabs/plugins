/**
 * What the device's small screen shows for an approval, and how its answer
 * is recorded.
 *
 * The device already draws the agent's avatar and name above the prompt,
 * so the title is the question alone: a plain one for the tools an agent
 * asks about most ("Send a message?", "Run a command?"), "Use <tool>?" for
 * the rest. The 100-character detail leads with the argument a person
 * decides on (a message's text, a command, a path) and then the others.
 *
 * Core records a yes as the person's own for the call only when they saw
 * all of it (`shownInFull`), which here means every argument fit,
 * unchanged, in the detail line. That is rare, and it is the honest
 * answer: a cut or transliterated prompt still settles the call, it just
 * never vouches for it.
 */
import { clip, toAscii } from './text.js';

export const TITLE_LIMIT = 40;
export const DETAIL_LIMIT = 100;
export const LABEL_LIMIT = 12;

/** The question for a tool, and the arguments that go first, in order. */
export const QUESTIONS = {
  'message.send': { question: 'Send a message?', lead: ['text'] },
  'message.read': { question: 'Read a conversation?', lead: ['source'] },
  'shell.run': { question: 'Run a command?', lead: ['command'] },
  'fs.write': { question: 'Write a file?', lead: ['path'] },
  'fs.move': { question: 'Move a file?', lead: ['from', 'to'] },
  'web.fetch': { question: 'Open a web page?', lead: ['url'] },
  'browser.goto': { question: 'Open a web page?', lead: ['url'] },
  'browser.act': { question: 'Act on a web page?', lead: ['action', 'selector'] },
  'schedule.every': { question: 'Set a repeating job?', lead: ['prompt'] },
  'schedule.at': { question: 'Schedule a job?', lead: ['prompt', 'at'] },
  'schedule.on': { question: 'Set an event trigger?', lead: ['prompt'] },
  'schedule.cancel': { question: 'Cancel a schedule?', lead: ['id'] },
  'channel.create': { question: 'Create a channel?', lead: ['name'] },
  'channel.join': { question: 'Join a channel?', lead: ['conversation'] },
  'channel.invite': { question: 'Invite people?', lead: ['invite'] },
  'channel.archive': { question: 'Archive a channel?', lead: ['conversation'] },
  'agent.delegate': { question: 'Hand off a task?', lead: ['agent', 'task'] },
};

/**
 * A value as words: a string as it is, a flat object (a destination) as
 * its values, a flat list joined with commas, anything else as JSON.
 */
const valueText = (value) => {
  if (typeof value === 'string') return value;
  const scalar = (entry) => entry === null || ['string', 'number', 'boolean'].includes(typeof entry);
  if (Array.isArray(value) && value.every(scalar)) return value.map(String).join(', ');
  if (value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(scalar)) {
    return Object.values(value).map(String).join(' ');
  }
  return JSON.stringify(value);
};

/**
 * The call's arguments on one line: the lead ones first, by value alone,
 * then the rest as `key: value`, in the call's own order.
 */
export const argumentsLine = (input, lead = []) => {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return input === undefined ? '' : valueText(input);
  }
  const first = lead.filter((key) => key in input).map((key) => valueText(input[key]));
  const rest = Object.entries(input).filter(([key]) => !lead.includes(key)).map(([key, value]) => `${key}: ${valueText(value)}`);
  return [...first, ...rest].join('; ');
};

/**
 * The prompt's text: `{ title, detail, approveLabel, denyLabel,
 * shownInFull }`. `askedBy` names the agent making the call when it is not
 * the agent whose avatar the device shows (a delegated call); the title
 * then says whose it is.
 */
export const approvalPrompt = ({ toolName, input, origin, askedBy }) => {
  const known = QUESTIONS[toolName];
  const question = known?.question ?? `Use ${toolName}?`;
  const title = clip(askedBy ? `${askedBy}: ${question}` : question, TITLE_LIMIT);
  const args = argumentsLine(input, known?.lead);
  const full = origin ? `${origin}${args ? `; ${args}` : ''}` : args;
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
