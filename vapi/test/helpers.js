import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';

/**
 * Test helpers. The fixtures are written from Vapi's documentation (server
 * events, custom LLM requests, the phone-number API), not recorded from a
 * real account: the live check replaces them with recorded payloads.
 */

export const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));

export const PHONE_NUMBER_ID = '5c1f6a2e-0d3b-4a6e-9b8f-2f4e6c8a0b11';
export const CALL_ID = '8e2b4c6d-1f3a-4b5c-8d7e-9f0a1b2c3d4e';
export const CALLER = '+15555550100';
export const STRANGER = '+15555550199';
export const PUBLIC_URL = 'https://voice.example.com';

export const SECRETS = {
  webhookSecret: 'test-webhook-secret-blair',
  llmKey: 'test-llm-key-blair',
  publicKey: 'test-public-key-blair',
};

/** The signature Vapi's HMAC credential sends with its defaults: SHA256, hex, over `{timestamp}.{body}`. */
export const signBody = (secret, timestamp, body) => createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

/** A plugin config with one agent, blair, and the overrides given. */
export const baseConfig = (agent = {}, top = {}) => ({
  publicUrl: PUBLIC_URL,
  listen: { host: '127.0.0.1', port: 0 },
  ...top,
  agents: {
    blair: {
      phoneNumberId: PHONE_NUMBER_ID,
      allowFrom: [CALLER],
      ...agent,
    },
  },
});

/** POST a body to the plugin's listener; resolves { status, headers, text }. */
export const post = (port, path, body, headers = {}) => new Promise((resolve, reject) => {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw), ...headers } }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
  });
  req.on('error', reject);
  req.end(raw);
});

export const get = (port, path) => new Promise((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
    res.resume();
    res.on('end', () => resolve({ status: res.statusCode }));
  });
  req.on('error', reject);
  req.end();
});

/** POST an event signed with `secret` (seconds by default, like a Unix timestamp). */
export const postEvent = (port, body, { secret = SECRETS.webhookSecret, timestamp = Math.floor(Date.now() / 1000), signature } = {}) => {
  const raw = JSON.stringify(body);
  return post(port, '/vapi/events', raw, { 'x-timestamp': String(timestamp), 'x-signature': signature ?? signBody(secret, timestamp, raw) });
};

/** POST a model request with the agent's LLM key, another key, or (`key: undefined`) none. */
export const postLlm = (port, body, options = {}) => {
  const key = 'key' in options ? options.key : SECRETS.llmKey;
  return post(port, '/vapi/llm/chat/completions', body, key === undefined ? {} : { authorization: `Bearer ${key}` });
};

/** Each piece of text an SSE chat-completions answer streamed, in order. */
export const pieces = (sse) => sse
  .split('\n')
  .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
  .map((line) => JSON.parse(line.slice('data: '.length)).choices?.[0]?.delta?.content ?? '')
  .filter((piece) => piece.length > 0);

/** Vapi's pattern for its flush token, which it acts on and never speaks. */
const FLUSH_TOKEN = /<\s*flush\s*\/?>|<\s*\/\s*flush\s*>/gi;

/** The text an SSE chat-completions answer streamed, joined, as Vapi speaks it: without flush tokens. */
export const spokenText = (sse) => pieces(sse).join('').replace(FLUSH_TOKEN, '');

/** Waits for pending timers and I/O to run. */
export const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A stand-in for the host's gateway, as the channel contract describes it:
 * dispatch with idempotency keys (a repeat of a live key gets `live`, of a
 * finished one `finished` and the session), a bus, abortTurns, stopTasks
 * resolveApproval and sessionRouting. A test drives each started turn:
 * `speak` streams text on the bus, `finish` completes it with a reply,
 * `fail` fails it, stamping the failure on the turn's message as core
 * does. With `autoReply`, every turn says that and finishes at once. With
 * `merge`, a dispatch that opts into merged turns while one runs on its
 * session joins it the way core steers one in: its key goes on the turn's
 * message (`absorbedKeys`), and it settles with the turn, before the
 * turn's own caller. `activeTurnId` names the `turnId` of the turn running
 * on a session (the first one started there and not settled), as the host
 * does, unless `activeTurnIds` is false (a host without it). `notice`
 * starts a turn nobody on the line asked for, the way core dispatches a
 * background task's result: no `turnId`, announced as running.
 */
export const scriptedGateway = ({ autoReply, merge = false, activeTurnIds = true } = {}) => {
  const handlers = new Set();
  const turns = new Map();
  const sessions = new Map();
  const settle = (turn) => {
    turn.settled = true;
    for (const part of turn.steered ?? []) part.settled = true;
  };
  const gateway = {
    dispatched: [],
    started: [],
    aborted: [],
    stoppedTasks: [],
    approvals: [],
    bus: {
      subscribe(handler) {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
      async emit(event) {
        for (const handler of handlers) await handler(event);
      },
    },
    agents: () => [{ id: 'blair', name: 'Blair' }],
    dispatch(input) {
      gateway.dispatched.push(input);
      const known = input.idempotencyKey === undefined ? undefined : turns.get(input.idempotencyKey);
      if (known && !known.settled) {
        input.onRepeat?.('live');
        return known.promise;
      }
      if (known) {
        input.onRepeat?.('finished');
        return Promise.resolve(sessions.get(input.sessionId));
      }
      const running = merge && input.onAbsorbed ? gateway.started.find((turn) => turn.input.sessionId === input.sessionId && !turn.settled) : undefined;
      if (running) {
        const session = sessions.get(input.sessionId);
        const opening = session.messages.find((message) => message.idempotencyKey === running.input.idempotencyKey);
        opening.absorbedKeys = [...(opening.absorbedKeys ?? []), input.idempotencyKey];
        session.messages.push({ role: 'user', content: input.userMessage, steered: true });
        const part = { input, settled: false };
        part.promise = new Promise((resolve, reject) => {
          part.resolve = resolve;
          part.reject = reject;
        });
        running.steered.push(part);
        turns.set(input.idempotencyKey, part);
        return part.promise;
      }
      const turn = { input, settled: false, steered: [] };
      turn.promise = new Promise((resolve, reject) => {
        turn.resolve = resolve;
        turn.reject = reject;
      });
      if (input.idempotencyKey !== undefined) turns.set(input.idempotencyKey, turn);
      gateway.started.push(turn);
      const session = sessions.get(input.sessionId) ?? { id: input.sessionId, status: 'running', messages: [] };
      sessions.set(input.sessionId, session);
      session.messages.push({ role: 'user', content: input.userMessage, idempotencyKey: input.idempotencyKey });
      if (autoReply !== undefined) {
        queueMicrotask(() => gateway.finish(turn, autoReply));
      }
      return turn.promise;
    },
    /** Starts a background task's result turn on the session, with no `turnId`; the test finishes it. */
    notice(sessionId, text = '[A background task finished.]') {
      const turn = { input: { sessionId, agentId: 'blair', userMessage: text, idempotencyKey: `task:${gateway.started.length}:outcome` }, settled: false, steered: [] };
      turn.promise = new Promise((resolve, reject) => {
        turn.resolve = resolve;
        turn.reject = reject;
      });
      gateway.started.push(turn);
      const session = sessions.get(sessionId) ?? { id: sessionId, status: 'running', messages: [] };
      sessions.set(sessionId, session);
      session.messages.push({ role: 'user', content: text, idempotencyKey: turn.input.idempotencyKey });
      session.status = 'running';
      return gateway.bus.emit({ type: 'session.updated', sessionId, status: 'running' }).then(() => turn);
    },
    session: (sessionId) => sessions.get(sessionId),
    /** Where a session came from, or undefined when it doesn't exist, like the host's. */
    sessionRouting: async (sessionId) => (sessions.has(sessionId) ? { agentId: 'blair', metadata: { channel: 'vapi' } } : undefined),
    /** A session from before this process started, as after a restart. */
    seed: (sessionId) => sessions.set(sessionId, { id: sessionId, status: 'completed', messages: [] }),
    /** Streams `text` on the bus as the session's next delta. */
    speak: (turnOrSessionId, text) => gateway.bus.emit({ type: 'provider.delta', sessionId: typeof turnOrSessionId === 'string' ? turnOrSessionId : turnOrSessionId.input.sessionId, delta: { type: 'text', text } }),
    /** Ends the turn: streams `reply` unless `streamed`, then completes the session. */
    async finish(turn, reply, { streamed = false } = {}) {
      const { sessionId } = turn.input;
      if (!streamed && reply) await gateway.speak(sessionId, reply);
      await gateway.bus.emit({ type: 'provider.response', sessionId, parts: reply ? [{ type: 'text', text: reply }] : [] });
      const session = sessions.get(sessionId);
      if (reply) session.messages.push({ role: 'assistant', content: reply });
      session.status = 'completed';
      settle(turn);
      await gateway.bus.emit({ type: 'session.completed', sessionId });
      for (const part of turn.steered) part.resolve(session);
      turn.resolve(session);
    },
    async fail(turn, error = 'The model failed.') {
      const { sessionId } = turn.input;
      const session = sessions.get(sessionId);
      session.status = 'failed';
      session.lastError = error;
      const asked = session.messages.findLast((message) => message.role === 'user' && message.idempotencyKey === turn.input.idempotencyKey);
      if (asked) asked.turnError = error;
      settle(turn);
      await gateway.bus.emit({ type: 'session.failed', sessionId, error });
      for (const part of turn.steered) part.resolve(session);
      turn.resolve(session);
    },
    abortTurns(sessionId, reason) {
      gateway.aborted.push({ sessionId, reason });
      return gateway.started.filter((turn) => turn.input.sessionId === sessionId && !turn.settled).length;
    },
    stopTasks(sessionId, stoppedBy) {
      gateway.stoppedTasks.push({ sessionId, stoppedBy });
      return { open: 0, stopped: Promise.resolve([]) };
    },
    resolveApproval(input) {
      gateway.approvals.push(input);
      return true;
    },
  };
  if (activeTurnIds) {
    gateway.activeTurnId = (sessionId) => gateway.started.find((turn) => turn.input.sessionId === sessionId && !turn.settled)?.input.turnId;
  }
  return gateway;
};

/** A gateway that records dispatches and answers every turn with `reply`. */
export const fakeGateway = (reply = 'Agent says hi.') => scriptedGateway({ autoReply: reply });

/**
 * POSTs a model request and reads the answer as it streams. `text()` is
 * what has been spoken so far, `done` resolves with the whole answer, and
 * `close()` hangs up the request the way Vapi does when the caller talks
 * over the reply.
 */
export const openLlm = (port, body, { key = SECRETS.llmKey } = {}) => {
  const raw = JSON.stringify(body);
  let received = '';
  let req;
  const done = new Promise((resolve, reject) => {
    req = request({ host: '127.0.0.1', port, path: '/vapi/llm/chat/completions', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw), authorization: `Bearer ${key}` } }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        received += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: received }));
      res.on('error', () => resolve({ status: res.statusCode, closed: true, text: received }));
      res.on('aborted', () => resolve({ status: res.statusCode, closed: true, text: received }));
    });
    req.on('error', (error) => (req.destroyed ? resolve({ closed: true, text: received }) : reject(error)));
    req.end(raw);
  });
  return {
    done,
    text: () => spokenText(received.slice(0, Math.max(0, received.lastIndexOf('\n\n')))),
    raw: () => received,
    close: () => req.destroy(),
  };
};

/** A plugin context that hands out the given transport secrets and records what registers: channels, then tools. */
export const fakeContext = (secrets = { blair: { ...SECRETS } }) => {
  const logs = [];
  const warnings = [];
  const registered = [];
  const tools = [];
  return {
    logs,
    warnings,
    registered,
    registeredTools: tools,
    log: (line) => logs.push(line),
    warn: (line) => warnings.push(line),
    channels: {
      transportSecrets: async (kind) => (kind === 'vapi' ? secrets : {}),
      register: (contribution) => registered.push(contribution),
    },
    tools: {
      register: (tool) => tools.push(tool),
    },
  };
};

/** A fetch stand-in that records calls and answers from `respond(url, init)`. */
export const fakeFetch = (respond = () => ({ status: 200, body: {} })) => {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const { status = 200, body = {} } = await respond(String(url), init);
    return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return { fetch, calls };
};
