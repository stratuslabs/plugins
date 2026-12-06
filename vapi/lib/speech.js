import { randomUUID } from 'node:crypto';
import { MODEL_NAME } from './assistant.js';

/**
 * Answering a custom-LLM request with text Vapi speaks: OpenAI-style
 * `chat.completion.chunk` server-sent events ending in `[DONE]` when the
 * request streams (Vapi's do), one `chat.completion` when it doesn't.
 *
 * `openReply` starts the answer and takes text a piece at a time, spaced;
 * `speak` is a whole answer at once.
 */

const chunk = (id, created, delta, finishReason = null) => `data: ${JSON.stringify({
  id,
  object: 'chat.completion.chunk',
  created,
  model: MODEL_NAME,
  choices: [{ index: 0, delta, finish_reason: finishReason }],
})}\n\n`;

export const openReply = (response, { stream = true } = {}) => {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  let ended = false;
  let spoke = false;
  let text = '';
  if (stream) {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    response.write(chunk(id, created, { role: 'assistant' }));
  }
  const reply = {
    /** Whether text can still go out: not ended here, not closed by Vapi. */
    get open() {
      return !ended && !response.destroyed && !response.writableEnded;
    },
    get spoke() {
      return spoke;
    },
    get ended() {
      return ended;
    },
    write(piece) {
      if (typeof piece !== 'string' || piece.length === 0 || !reply.open) {
        return false;
      }
      const content = spoke ? ` ${piece}` : piece;
      spoke = true;
      if (stream) {
        response.write(chunk(id, created, { content }));
      } else {
        text += content;
      }
      return true;
    },
    end() {
      if (ended) {
        return;
      }
      ended = true;
      if (response.destroyed || response.writableEnded) {
        return;
      }
      if (stream) {
        response.write(chunk(id, created, {}, 'stop'));
        response.end('data: [DONE]\n\n');
        return;
      }
      const raw = JSON.stringify({
        id,
        object: 'chat.completion',
        created,
        model: MODEL_NAME,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      });
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) });
      response.end(raw);
    },
  };
  return reply;
};

export const speak = (response, text, options) => {
  const reply = openReply(response, options);
  reply.write(text);
  reply.end();
};
