import { randomUUID } from 'node:crypto';
import { MODEL_NAME } from './assistant.js';

/**
 * Answering a custom-LLM request with text Vapi speaks: OpenAI-style
 * `chat.completion.chunk` server-sent events ending in `[DONE]` when the
 * request streams (Vapi's do), one `chat.completion` when it doesn't.
 */

const chunk = (id, created, delta, finishReason = null) => `data: ${JSON.stringify({
  id,
  object: 'chat.completion.chunk',
  created,
  model: MODEL_NAME,
  choices: [{ index: 0, delta, finish_reason: finishReason }],
})}\n\n`;

export const speak = (response, text, { stream = true } = {}) => {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  if (!stream) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      id,
      object: 'chat.completion',
      created,
      model: MODEL_NAME,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    }));
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  response.write(chunk(id, created, text ? { role: 'assistant', content: text } : { role: 'assistant' }));
  response.write(chunk(id, created, {}, 'stop'));
  response.end('data: [DONE]\n\n');
};
