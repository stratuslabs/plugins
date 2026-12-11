import { randomUUID } from 'node:crypto';
import { MODEL_NAME } from './assistant.js';

/**
 * Answering a custom-LLM request with text Vapi speaks: OpenAI-style
 * `chat.completion.chunk` server-sent events ending in `[DONE]` when the
 * request streams (Vapi's do), one `chat.completion` when it doesn't.
 *
 * `openReply` starts the answer and takes text a piece at a time, spaced;
 * `speak` is a whole answer at once.
 *
 * Vapi can hold streamed text back until more of it comes, so a short
 * sentence followed by a wait (the filler, or "Let me check." before a
 * tool runs) would only be heard with what comes after the wait. A
 * streamed answer that `flushes` sends Vapi's flush token after a piece
 * written with `{ flush: true }`, and after any other piece once the
 * answer has gone `quietMs` without a new one, so Vapi speaks what it has.
 * Vapi acts on the token and doesn't speak it, unless its chunking is
 * turned off: then the token would be read out, so don't ask for flushes.
 */

/** Vapi's flush token: the text before it goes to text-to-speech at once (https://docs.vapi.ai/assistants/flush-syntax). */
export const FLUSH = '<flush />';
/** How long a streamed answer goes quiet after a piece before Vapi is told to speak it. */
export const QUIET_MS = 500;

const chunk = (id, created, delta, finishReason = null) => `data: ${JSON.stringify({
  id,
  object: 'chat.completion.chunk',
  created,
  model: MODEL_NAME,
  choices: [{ index: 0, delta, finish_reason: finishReason }],
})}\n\n`;

export const openReply = (response, { stream = true, flushes = true, quietMs = QUIET_MS } = {}) => {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  let ended = false;
  let spoke = false;
  let text = '';
  // A piece Vapi may still be holding: written since the last flush.
  let unflushed = false;
  let quiet;
  const flush = () => {
    clearTimeout(quiet);
    quiet = undefined;
    if (!unflushed || !reply.open) return;
    unflushed = false;
    response.write(chunk(id, created, { content: FLUSH }));
  };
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
    /** Writes `piece`; with `flush`, Vapi is told to speak it at once rather than after `quietMs`. */
    write(piece, { flush: atOnce = false } = {}) {
      if (typeof piece !== 'string' || piece.length === 0 || !reply.open) {
        return false;
      }
      const content = spoke ? ` ${piece}` : piece;
      spoke = true;
      if (!stream) {
        text += content;
        return true;
      }
      response.write(chunk(id, created, { content }));
      if (flushes) {
        unflushed = true;
        clearTimeout(quiet);
        if (atOnce) {
          flush();
        } else {
          quiet = setTimeout(flush, quietMs);
          quiet.unref?.();
        }
      }
      return true;
    },
    end() {
      clearTimeout(quiet);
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
