import { keyFor } from './send-file.js';
import { isOneEmoji } from './text.js';

/**
 * `imessage.tapback`: the agent puts a tapback on a text of the person its
 * iMessage conversation is with, so "ok" can cost a ❤️ rather than a reply.
 *
 * It is `safe` for the reason a reply is: it reaches only the chat the
 * conversation is already in, and only the person the agent is already
 * answering there (`theirText` refuses any other conversation), and it
 * carries nothing of the agent's. Each call goes out under a key from the
 * call, so the same call run again after a restart puts it on once.
 *
 * There is no sticker tool: Photon 2.0 refuses a sticker sent on iMessage
 * (422 UNSUPPORTED_CONTENT, checked on a live line).
 */

export const TAPBACK_TOOL = 'imessage.tapback';

const TAPBACKS = ['love', 'like', 'dislike', 'laugh', 'emphasize', 'question'];

const TEXT_PARAMETER = {
  type: 'string',
  description: 'Words from the text of theirs to put it on. Leave it out for their latest text.',
};

/** `reaction` as Photon takes it: a tapback by name, or one emoji. */
export const reactionFor = (value) => {
  const said = typeof value === 'string' ? value.trim() : '';
  if (TAPBACKS.includes(said.toLowerCase())) {
    return { kind: said.toLowerCase() };
  }
  if (isOneEmoji(said)) {
    return { kind: 'emoji', emoji: said };
  }
  throw new Error(`reaction has to be ${TAPBACKS.join(', ')}, or one emoji, not ${JSON.stringify(value ?? '')}.`);
};

const agentOf = (session) => {
  const agentId = session?.agent?.id;
  if (typeof agentId !== 'string' || agentId.length === 0) {
    throw new Error('This call names no agent, so there is no one to put it on as.');
  }
  return agentId;
};

const adapterOf = (getAdapter) => {
  const adapter = getAdapter();
  if (typeof adapter?.theirText !== 'function') {
    throw new Error("iMessage isn't running here, so nothing was put on.");
  }
  return adapter;
};

export const createTapbackTool = ({ getAdapter }) => ({
  name: TAPBACK_TOOL,
  description: [
    'Put a tapback on a text of the person this iMessage conversation is with, instead of or as well as replying: love, like, dislike, laugh, emphasize, question, or any one emoji.',
    'It goes on their latest text unless you name an earlier one by its words.',
    'It works only in an iMessage conversation.',
  ].join(' '),
  parameters: {
    type: 'object',
    properties: {
      reaction: {
        type: 'string',
        description: 'love, like, dislike, laugh, emphasize, question, or one emoji such as 🎉.',
      },
      text: TEXT_PARAMETER,
    },
    required: ['reaction'],
    additionalProperties: false,
  },
  risk: 'safe',
  async execute(input, session, context) {
    const agentId = agentOf(session);
    const reaction = reactionFor(input?.reaction);
    const adapter = adapterOf(getAdapter);
    const target = await adapter.theirText({ agentId, metadata: session?.metadata, words: input?.text });
    await adapter.setTapback(target, reaction, keyFor(session, context?.callId));
    return { reacted: reaction.emoji ?? reaction.kind, on: target.text };
  },
});
