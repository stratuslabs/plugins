import { randomUUID } from 'node:crypto';

import { readFileInside } from './files.js';
import { maskHandle } from './handles.js';

/**
 * `imessage.send_file`: the agent texts a file from its workspace, such as
 * an image it made, to one of its principals over iMessage, from any
 * conversation. A turn on another channel (a phone call) has no iMessage
 * chat of its own to answer in, and `message.send` carries text only.
 *
 * It is `safe` for the reason a reply is: it reaches only the agent's
 * principals (the people its owner listed in this plugin's config, whom
 * it already answers as `user`), with only what is in its own workspace,
 * which it could already put in a reply to them. A `gated` tool couldn't
 * run on a phone call at all, since nothing on a call can be approved.
 * Anyone else, approvers who aren't principals included, is refused, and
 * so is any path outside the workspace (lib/files.js).
 */

export const SEND_FILE_TOOL = 'imessage.send_file';

const DESCRIPTION = [
  'Text a file from your workspace, such as an image you made, to one of your principals over iMessage.',
  'It works from any conversation, a phone call included.',
  '`to` is their name, phone number or Apple ID email. Leave it out to send it to the person this iMessage conversation is with, or to your only principal.',
  'It sends only to your principals, and only files inside your workspace.',
].join(' ');

/**
 * The key one call's send goes out under: the session, the call id, and
 * the assistant message carrying the call, since a provider may reuse a
 * call id across responses (`ExecutionContext.callId`). The same call run
 * again, as a recovery after a restart runs it, gets the same key, so
 * Photon keeps one copy. Without a call id the key is fresh, and a repeat
 * of the call is a second send.
 */
export const keyFor = (session, callId) => {
  if (typeof callId !== 'string' || callId.length === 0) {
    return `tool:${randomUUID()}`;
  }
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  const carrier = messages.findLastIndex((message) => message?.role === 'assistant' && Array.isArray(message.toolCalls) && message.toolCalls.some((call) => call?.id === callId));
  return `tool:${session?.id}:${callId}:${carrier}`;
};

/** The tool, reading the adapter at call time; `workspaces` is the host's seam (PluginContext.workspaces). */
export const createSendFileTool = ({ getAdapter, workspaces }) => ({
  name: SEND_FILE_TOOL,
  description: DESCRIPTION,
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'The file to send, absolute or relative to your workspace.',
      },
      to: {
        type: 'string',
        description: 'The principal to send it to: their name, or a phone number like +15551234567 or an Apple ID email.',
      },
    },
    required: ['path'],
    additionalProperties: false,
  },
  risk: 'safe',
  async execute(input, session, context) {
    const agentId = session?.agent?.id;
    if (typeof agentId !== 'string' || agentId.length === 0) {
      throw new Error('This call names no agent, so there is no one to send the file as.');
    }
    const adapter = getAdapter();
    if (typeof adapter?.fileRecipient !== 'function') {
      throw new Error("iMessage isn't running here, so nothing was sent.");
    }
    // Whom first: a refused recipient reads nothing.
    const to = adapter.fileRecipient({ agentId, to: input?.to, metadata: session?.metadata });
    if (typeof workspaces?.forAgent !== 'function') {
      throw new Error('This host gives plugins no agent workspaces, so there is no workspace to send a file from.');
    }
    const file = await readFileInside(workspaces.forAgent(agentId), input?.path);
    try {
      await adapter.sendFile({ agentId, to, file, key: keyFor(session, context?.callId) });
    } catch (error) {
      throw new Error(`${file.name} didn't go out: ${error.message}`);
    }
    // No `file` key: the channel this turn is on would send it again.
    return { sent: true, name: file.name, bytes: file.data.length, to: maskHandle(to) };
  },
});
