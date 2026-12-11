import path from 'node:path';

import { readFileInside } from './files.js';
import { maskHandle } from './handles.js';
import { keyFor } from './send-file.js';
import { isOneEmoji } from './text.js';

/**
 * `imessage.tapback` and `imessage.sticker`: the agent puts a tapback, or
 * an image as a sticker, on a text of the person its iMessage conversation
 * is with, so "ok" can cost a ❤️ rather than a reply.
 *
 * Both are `safe` for the reason a reply is: they reach only the chat the
 * conversation is already in, and only the person the agent is already
 * answering there (`theirText` refuses any other conversation). A tapback
 * carries nothing of the agent's. A sticker carries an image from its
 * workspace, so it goes only to a principal, as `imessage.send_file` does:
 * under `admit: "anyone"` a stranger gets tapbacks, not files. Each call goes out under a key from the call, so the
 * same call run again after a restart puts it on once.
 *
 * Photon limits: Apple's own sticker packs, Memoji and Genmoji can't be
 * sent through Photon. A sticker here is an image the agent has.
 */

export const TAPBACK_TOOL = 'imessage.tapback';
export const STICKER_TOOL = 'imessage.sticker';

const TAPBACKS = ['love', 'like', 'dislike', 'laugh', 'emphasize', 'question'];
const IMAGE_TYPES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.heic', '.heif', '.webp']);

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

export const createStickerTool = ({ getAdapter, workspaces }) => ({
  name: STICKER_TOOL,
  description: [
    'Put an image from your workspace on a text of the person this iMessage conversation is with, as a sticker.',
    'It goes on their latest text unless you name an earlier one by its words.',
    'It works only in an iMessage conversation. Apple\'s own stickers, Memoji and Genmoji can\'t be sent.',
  ].join(' '),
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'The image to place (png, jpeg, gif, heic or webp), absolute or relative to your workspace.',
      },
      text: TEXT_PARAMETER,
    },
    required: ['path'],
    additionalProperties: false,
  },
  risk: 'safe',
  async execute(input, session, context) {
    const agentId = agentOf(session);
    const adapter = adapterOf(getAdapter);
    // Where first: from anywhere else, nothing is read.
    const target = await adapter.theirText({ agentId, metadata: session?.metadata, words: input?.text });
    if (!target.principal) {
      throw new Error(`Stickers go only to your principals in the imessage-photon plugin config, and ${maskHandle(target.handle)} isn't one.`);
    }
    if (typeof input?.path === 'string' && !IMAGE_TYPES.has(path.extname(input.path).toLowerCase())) {
      throw new Error(`Refusing ${input.path}: it isn't an image (png, jpeg, gif, heic or webp).`);
    }
    if (typeof workspaces?.forAgent !== 'function') {
      throw new Error('This host gives plugins no agent workspaces, so there is no workspace to take an image from.');
    }
    const file = await readFileInside(workspaces.forAgent(agentId), input?.path);
    await adapter.placeSticker(target, file, keyFor(session, context?.callId));
    return { placed: file.name, on: target.text };
  },
});
