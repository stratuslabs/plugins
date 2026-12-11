/**
 * `imessage.effect`: the agent sends its next text in an iMessage
 * conversation with an effect, the way a person picks one by long-pressing
 * send: a bubble or screen effect (slam, confetti, ...), an animated text
 * effect on some of its words (iOS 18 or later), or both.
 *
 * It is `safe` for the reason a reply is: it changes only how the agent's
 * own next text in the conversation it is already answering looks, and
 * nothing goes anywhere else. It is a tool, not a reply syntax, so no
 * answer is misread as asking for one.
 */

export const EFFECT_TOOL = 'imessage.effect';

/** Apple's ids for the bubble and screen effects, by the names Photon gives them. */
export const MESSAGE_EFFECTS = {
  slam: 'com.apple.MobileSMS.expressivesend.impact',
  loud: 'com.apple.MobileSMS.expressivesend.loud',
  gentle: 'com.apple.MobileSMS.expressivesend.gentle',
  invisible: 'com.apple.MobileSMS.expressivesend.invisibleink',
  confetti: 'com.apple.messages.effect.CKConfettiEffect',
  fireworks: 'com.apple.messages.effect.CKFireworksEffect',
  balloons: 'com.apple.messages.effect.CKBalloonEffect',
  heart: 'com.apple.messages.effect.CKHeartEffect',
  lasers: 'com.apple.messages.effect.CKLasersEffect',
  celebration: 'com.apple.messages.effect.CKHappyBirthdayEffect',
  sparkles: 'com.apple.messages.effect.CKSparklesEffect',
  spotlight: 'com.apple.messages.effect.CKSpotlightEffect',
  echo: 'com.apple.messages.effect.CKEchoEffect',
};

/** The animated text effects, as Photon names them. */
export const TEXT_EFFECTS = ['big', 'small', 'shake', 'nod', 'explode', 'ripple', 'bloom', 'jitter'];

const nameOf = (value, names, what) => {
  if (value === undefined) {
    return undefined;
  }
  const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!names.includes(name)) {
    throw new Error(`${what} has to be one of ${names.join(', ')}, not ${JSON.stringify(value)}.`);
  }
  return name;
};

/** The style an `imessage.effect` call asks for, checked: `{ effect?, textEffect?, words? }`. */
export const styleFor = (input) => {
  const effect = nameOf(input?.effect, Object.keys(MESSAGE_EFFECTS), 'effect');
  const textEffect = nameOf(input?.textEffect, TEXT_EFFECTS, 'textEffect');
  if (effect === undefined && textEffect === undefined) {
    throw new Error('Name an effect, a textEffect, or both.');
  }
  const words = typeof input?.words === 'string' && input.words.trim().length > 0 ? input.words.trim() : undefined;
  if (words !== undefined && textEffect === undefined) {
    throw new Error('words picks what a textEffect animates, so name a textEffect too.');
  }
  return { ...(effect ? { effect } : {}), ...(textEffect ? { textEffect } : {}), ...(words ? { words } : {}) };
};

export const createEffectTool = ({ getAdapter }) => ({
  name: EFFECT_TOOL,
  description: [
    'Send your next text in this iMessage conversation with an effect, for a moment that calls for one, like a birthday or good news.',
    'effect is a bubble or screen effect: slam, loud, gentle, invisible (invisible ink), confetti, fireworks, balloons, heart, lasers, celebration, sparkles, spotlight or echo.',
    'textEffect animates words of the text: big, small, shake, nod, explode, ripple, bloom or jitter; words picks which, or leave it out for the whole text.',
    'Call this first, then write the text: the effect goes on the first text you send after it, and on no other.',
    'It works only while you are answering in an iMessage conversation.',
  ].join(' '),
  parameters: {
    type: 'object',
    properties: {
      effect: { type: 'string', enum: Object.keys(MESSAGE_EFFECTS), description: 'A bubble or screen effect for the text.' },
      textEffect: { type: 'string', enum: TEXT_EFFECTS, description: 'An animated effect on words of the text.' },
      words: { type: 'string', description: 'Words of your next text for textEffect to animate. Leave it out for the whole text.' },
    },
    additionalProperties: false,
  },
  risk: 'safe',
  async execute(input, session) {
    const style = styleFor(input);
    const agentId = session?.agent?.id;
    if (typeof agentId !== 'string' || agentId.length === 0) {
      throw new Error('This call names no agent, so there is no text of yours to put it on.');
    }
    const adapter = getAdapter();
    if (typeof adapter?.setEffect !== 'function') {
      throw new Error("iMessage isn't running here, so there is no text to put it on.");
    }
    adapter.setEffect({ agentId, sessionId: session?.id, metadata: session?.metadata, style });
    return { ...style, on: 'your next text here' };
  },
});
