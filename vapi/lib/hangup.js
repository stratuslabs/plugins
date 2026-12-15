import { createSpeakable } from './speakable.js';

/**
 * `call.hangup`: the agent ends the phone call it is on.
 *
 * The tool only ever acts on the call whose session runs it (the line keys
 * calls by session id), so no turn can end someone else's call. It is
 * `safe` because nothing on a call can be approved, and ending your own
 * call is no riskier than going quiet. Outside a call's session, on a call
 * that has ended, or when Vapi won't take the request, it throws, so the
 * agent is told plainly that it did not hang up.
 */

export const HANGUP_TOOL = 'call.hangup';
export const DEFAULT_GOODBYE = 'Goodbye.';

const DESCRIPTION = [
  'End the phone call this conversation is on, when the caller asks you to hang up or the call is clearly over.',
  '`goodbye` is the last thing said on the call, after anything you have already said; then the line drops.',
  'Nothing you write after this is said on the call, but your turn goes on, so you can still use other tools, such as message.send.',
  'It works only in a phone call\'s own conversation.',
].join(' ');

/** The goodbye as words to speak: markdown read as plain words, and the default for none. */
const spokenGoodbye = (value) => {
  if (typeof value !== 'string') return DEFAULT_GOODBYE;
  const speech = createSpeakable();
  const words = [...speech.push(value), ...speech.flush()].join(' ').trim();
  return words.length > 0 ? words : DEFAULT_GOODBYE;
};

/** The tool, reading the adapter at call time: it registers at setup, before the line starts. */
export const createHangUpTool = (getAdapter) => ({
  name: HANGUP_TOOL,
  description: DESCRIPTION,
  parameters: {
    type: 'object',
    properties: {
      goodbye: {
        type: 'string',
        description: `What you say last, in one or two short spoken sentences. Defaults to "${DEFAULT_GOODBYE}"`,
      },
    },
    additionalProperties: false,
  },
  risk: 'safe',
  // What a core with the activity feed shows while it runs. Older cores ignore it.
  activity: 'ending the call',
  async execute(input, session) {
    const sessionId = typeof session?.id === 'string' ? session.id : '';
    if (!sessionId.startsWith('vapi:')) {
      throw new Error('This conversation is not a phone call, so there is no call to hang up.');
    }
    const adapter = getAdapter();
    if (typeof adapter?.endCall !== 'function') {
      throw new Error('The phone line isn\'t running, so the call can\'t be ended from here.');
    }
    const goodbye = spokenGoodbye(input?.goodbye);
    const outcome = await adapter.endCall({ sessionId, goodbye });
    switch (outcome.result) {
      case 'hung-up':
        return { hungUp: true, said: goodbye };
      case 'already':
        throw new Error('You already hung up this call.');
      case 'failed':
        throw new Error(`You did not hang up: Vapi would not end the call (${outcome.why}). The call is still on.`);
      case 'no-line':
        throw new Error('The phone line isn\'t running, so the call can\'t be ended from here.');
      default:
        throw new Error('This call has already ended.');
    }
  },
});
