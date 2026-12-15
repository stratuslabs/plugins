import { createServer } from 'node:http';
import { assistantFor, REFUSAL } from './assistant.js';
import { bearerMatches, signatureValid, SIGNATURE_HEADER, TIMESTAMP_HEADER } from './auth.js';
import { checkPhoneNumber } from './check.js';
import { sayOnCall } from './control.js';
import { createLine, masked, sessionIdFor } from './line.js';
import { CALL_LIMIT, createPasscodeGate, MAX_MISSES } from './passcode.js';
import { speak } from './speech.js';
import { lengthOf, reasonOf, summaryKeyFor, summaryRequest } from './summary.js';
import { turnFailureFor } from './turns.js';

/**
 * The vapi channel adapter: one loopback listener for every agent with a
 * line, serving two POST paths and nothing else.
 *
 * - `/vapi/events`: Vapi's server messages, signed with the agent's
 *   `webhookSecret`. An `assistant-request` is answered with the transient
 *   assistant when the caller is on the agent's `allowFrom`, and with a
 *   spoken refusal otherwise. An `end-of-call-report` for an allowed call
 *   is logged in one line, the call is forgotten, and an agent with
 *   `summaryTo` is asked for a summary (lib/summary.js). Other messages
 *   are acknowledged.
 * - `/vapi/llm/chat/completions`: each caller turn, carrying the agent's
 *   `llmKey`. The caller is checked again, then the passcode gate, and only
 *   then does the turn reach the agent (lib/line.js).
 *
 * `endCall` is the `call.hangup` tool's way in (lib/hangup.js).
 *
 * Every request is authenticated before its body is parsed, and a request
 * authenticated as one agent never reaches another agent's number. How
 * Vapi reaches this listener (a tunnel, a proxy, Fly's edge) is the
 * deployment's business: the listener only ever sees loopback traffic by
 * default.
 */

export const MAX_BODY_BYTES = 4 * 1024 * 1024;
export const EVENTS_PATH = '/vapi/events';
export const MODEL_PATH = '/vapi/llm/chat/completions';
/** Ended calls remembered, so a report Vapi sends again is not logged twice and a late turn is refused. */
export const REPORTED_LIMIT = 200;

/** The one value the given fields agree on, or undefined when they're absent or disagree. */
const agreed = (...values) => {
  const present = values.filter((value) => typeof value === 'string' && value.length > 0);
  return present.length > 0 && present.every((value) => value === present[0]) ? present[0] : undefined;
};

const readBody = (request) => new Promise((resolve, reject) => {
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    reject(Object.assign(new Error('request body too large'), { status: 413 }));
    return;
  }
  const chunks = [];
  let size = 0;
  let over = false;
  request.on('data', (chunk) => {
    if (over) {
      return;
    }
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      over = true;
      reject(Object.assign(new Error('request body too large'), { status: 413 }));
      return;
    }
    chunks.push(chunk);
  });
  request.on('end', () => resolve(Buffer.concat(chunks)));
  request.on('error', reject);
});

const reply = (response, status, body) => {
  if (response.headersSent || response.destroyed) {
    return;
  }
  const raw = JSON.stringify(body ?? {});
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) });
  response.end(raw);
};

export const createVapiAdapter = ({ publicUrl, listen, agents, log = () => {}, warn = () => {}, fetch = globalThis.fetch, now = Date.now, callLimit = CALL_LIMIT, quietMs, pauseMs, questionPauseMs, speakingMs }) => {
  const byNumber = new Map([...agents.values()].map((agent) => [agent.phoneNumberId, agent]));
  const gates = new Map(
    [...agents.values()]
      .filter((agent) => agent.passcode)
      .map((agent) => [agent.id, createPasscodeGate({ code: agent.passcode, greeting: agent.firstMessage, limit: callLimit })]),
  );
  // Calls this line ended, bounded like the passcode record so the two forget the same oldest calls.
  const ended = new Set();
  const markEnded = (callId) => {
    ended.add(callId);
    while (ended.size > callLimit) {
      ended.delete(ended.values().next().value);
    }
  };
  const reported = new Set();
  // End-of-call work between Vapi's 200 and the summary's dispatch: stop() waits for it.
  const starting = new Set();
  let shuttingDown = false;
  let server;
  let line;
  let host;
  let unsubscribe;

  /** Ends a call through its control URL after saying `text`. False when it couldn't. */
  const hangUp = async (agent, callId, controlUrl, text) => {
    const why = await sayOnCall({ fetch, controlUrl, publicKey: agent.secrets.publicKey, content: text, endCall: true });
    if (why !== undefined) {
      warn(`vapi: call ${callId} to ${agent.id} could not be ended from here (${why}). It is told goodbye and every turn stays refused.`);
      return false;
    }
    return true;
  };

  const onAssistantRequest = (response, message, signers) => {
    const numberId = agreed(message.call?.phoneNumberId, message.phoneNumber?.id);
    const agent = numberId === undefined ? undefined : byNumber.get(numberId);
    if (!agent) {
      warn('vapi: refused a call to a phone number no agent here answers. Check the agents\' phoneNumberId.');
      reply(response, 200, { error: REFUSAL });
      return;
    }
    if (!signers.includes(agent)) {
      reply(response, 401);
      return;
    }
    const caller = agreed(message.call?.customer?.number, message.customer?.number);
    const callId = typeof message.call?.id === 'string' ? message.call.id : 'with no id';
    if (shuttingDown) {
      // stop() may still be finishing ended calls: a new one would be cut off when it does.
      log(`vapi: refused call ${callId} to ${agent.id}: the daemon is stopping.`);
      reply(response, 200, { error: REFUSAL });
      return;
    }
    if (caller === undefined || !agent.allowFrom.has(caller)) {
      log(`vapi: refused call ${callId} to ${agent.id} from ${masked(caller)}, which is not on its allowFrom.`);
      reply(response, 200, { error: REFUSAL });
      return;
    }
    log(`vapi: call ${callId} to ${agent.id} from ${masked(caller)}, answering.`);
    reply(response, 200, { assistant: assistantFor(agent, { publicUrl }) });
  };

  /** Whether the call's session exists: some turn of it reached the agent, maybe before a restart. */
  const sessionExists = async (gateway, sessionId, seen) => {
    if (typeof gateway?.sessionRouting === 'function') {
      try {
        return (await gateway.sessionRouting(sessionId)) !== undefined;
      } catch {
        // Fall back on what this process saw.
      }
    }
    return seen !== undefined && seen.turns > 0;
  };

  const summarize = async (gateway, agent, callId, reason, dispatched) => {
    const sessionId = sessionIdFor(agent.id, callId);
    const key = summaryKeyFor(callId);
    try {
      const turn = gateway.dispatch({
        sessionId,
        agentId: agent.id,
        userMessage: summaryRequest({ reason, summaryTo: agent.summaryTo }),
        metadata: { channel: 'vapi', call: callId, senderTrust: 'user', conversation: { kind: 'direct' } },
        idempotencyKey: key,
        replyOptional: true,
      });
      dispatched();
      const session = await turn;
      if (turnFailureFor(session, key) !== undefined) {
        warn(`vapi: the summary turn for call ${callId} to ${agent.id} failed, so no summary was posted. The call is in its session.`);
      }
    } catch (error) {
      warn(`vapi: could not ask ${agent.id} for a summary of call ${callId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /** After the 200: one log line, the call forgotten, and the summary asked for. */
  const afterCall = async (gateway, agent, callId, message, dispatched) => {
    const seen = line?.end({ agent, callId });
    gates.get(agent.id)?.forget(callId);
    ended.delete(callId);
    const exists = await sessionExists(gateway, sessionIdFor(agent.id, callId), seen);
    const reason = reasonOf(message.endedReason ?? message.call?.endedReason);
    const turns = seen !== undefined
      ? `${seen.turns} caller turn${seen.turns === 1 ? '' : 's'}`
      : exists ? 'caller turns not counted (the call began before this daemon did)' : '0 caller turns';
    log(`vapi: call ${callId} to ${agent.id} ended after ${lengthOf(message)} (${reason}), ${turns}.`);
    if (agent.summaryTo && exists && gateway) {
      await summarize(gateway, agent, callId, reason, dispatched);
    }
  };

  const onEndOfCall = (response, message, signers) => {
    const numberId = agreed(message.call?.phoneNumberId, message.phoneNumber?.id);
    const agent = numberId === undefined ? undefined : byNumber.get(numberId);
    if (!agent) {
      reply(response, 200, {});
      return;
    }
    if (!signers.includes(agent)) {
      reply(response, 401);
      return;
    }
    if (shuttingDown || !host) {
      // Too late to do the work, so don't say it was taken.
      reply(response, 503);
      return;
    }
    // Vapi waits on nothing here: answer first, then do the work.
    reply(response, 200, {});
    const callId = message.call?.id;
    const caller = agreed(message.call?.customer?.number, message.customer?.number);
    if (typeof callId !== 'string' || callId.length === 0 || caller === undefined || !agent.allowFrom.has(caller)) {
      // A refused call was logged when it was refused; it has no session.
      return;
    }
    if (reported.has(callId)) {
      return;
    }
    reported.add(callId);
    if (reported.size > REPORTED_LIMIT) {
      reported.delete(reported.values().next().value);
    }
    // Vapi won't send it again, so a stop() that comes now waits until the summary is asked for.
    let dispatched;
    const started = new Promise((resolve) => {
      dispatched = resolve;
    });
    starting.add(started);
    started.then(() => starting.delete(started));
    afterCall(host, agent, callId, message, dispatched)
      .catch((error) => {
        warn(`vapi: the end of call ${callId} to ${agent.id} was not handled: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(dispatched);
  };

  const onEvent = (request, response, raw) => {
    const signers = [...agents.values()].filter((agent) => signatureValid({
      secret: agent.secrets.webhookSecret,
      signature: request.headers[SIGNATURE_HEADER],
      timestamp: request.headers[TIMESTAMP_HEADER],
      body: raw,
      now: now(),
    }));
    if (signers.length === 0) {
      reply(response, 401);
      return;
    }
    let body;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      reply(response, 400);
      return;
    }
    const message = body?.message;
    if (message?.type === 'assistant-request') {
      onAssistantRequest(response, message, signers);
      return;
    }
    if (message?.type === 'end-of-call-report') {
      onEndOfCall(response, message, signers);
      return;
    }
    reply(response, 200, {});
  };

  const onModelRequest = async (request, response, raw, received) => {
    const keyed = [...agents.values()].filter((agent) => bearerMatches(request.headers.authorization, agent.secrets.llmKey));
    if (keyed.length === 0) {
      reply(response, 401);
      return;
    }
    let body;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      reply(response, 400);
      return;
    }
    const numberId = agreed(body?.phoneNumber?.id, body?.call?.phoneNumberId);
    const agent = numberId === undefined ? undefined : byNumber.get(numberId);
    if (!agent || !keyed.includes(agent)) {
      reply(response, 401);
      return;
    }
    const callId = body.call?.id;
    if (typeof callId !== 'string' || callId.length === 0) {
      reply(response, 400);
      return;
    }
    if (reported.has(callId)) {
      // Vapi said this call is over: a request for it now is late, and takes no turn.
      reply(response, 410);
      return;
    }
    const caller = agreed(body.customer?.number, body.call?.customer?.number);
    if (caller === undefined || !agent.allowFrom.has(caller)) {
      log(`vapi: refused a turn on call ${callId} to ${agent.id} from ${masked(caller)}, which is not on its allowFrom.`);
      reply(response, 403);
      return;
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const stream = body.stream !== false;
    let after = 0;
    const gate = gates.get(agent.id);
    if (gate) {
      const result = gate.check(callId, messages);
      if (result.kind === 'speak' || result.kind === 'accepted') {
        speak(response, result.text, { stream });
        return;
      }
      if (result.kind === 'hangup') {
        let ending = false;
        if (!ended.has(callId)) {
          log(`vapi: call ${callId} to ${agent.id} missed the passcode ${MAX_MISSES} times; ending it.`);
          ending = await hangUp(agent, callId, body.call?.monitor?.controlUrl, result.text);
          if (ending) {
            markEnded(callId);
          }
        }
        speak(response, ending || ended.has(callId) ? '' : result.text, { stream });
        return;
      }
      after = result.after;
    }
    if (!line) {
      reply(response, 503);
      return;
    }
    await line.turn({ agent, callId, caller, controlUrl: body.call?.monitor?.controlUrl, messages, after, stream, response, received });
  };

  const handle = async (request, response) => {
    const received = now();
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (path !== EVENTS_PATH && path !== MODEL_PATH) {
      reply(response, 404);
      return;
    }
    if (request.method !== 'POST') {
      response.setHeader('allow', 'POST');
      reply(response, 405);
      return;
    }
    let raw;
    try {
      raw = await readBody(request);
    } catch (error) {
      response.setHeader('connection', 'close');
      reply(response, error.status ?? 400);
      response.once('finish', () => request.destroy());
      return;
    }
    if (path === EVENTS_PATH) {
      onEvent(request, response, raw);
      return;
    }
    await onModelRequest(request, response, raw, received);
  };

  const adapter = {
    name: 'vapi',
    checked: Promise.resolve(),
    address: () => server?.address() ?? undefined,
    /** The agent hangs up the call `sessionId` is on (the `call.hangup` tool). See line.hangUp. */
    async endCall({ sessionId, goodbye }) {
      if (!line) return { result: 'no-line' };
      return line.hangUp({ sessionId, goodbye });
    },
    async start(gateway) {
      if (agents.size === 0) {
        log('vapi: no agent has a phone number and its secrets, so the line is not listening.');
        return;
      }
      host = gateway;
      shuttingDown = false;
      line = createLine({ gateway, fetch, log, warn, now, ...(callLimit ? { callLimit } : {}), ...(quietMs === undefined ? {} : { quietMs }), ...(pauseMs === undefined ? {} : { pauseMs }), ...(questionPauseMs === undefined ? {} : { questionPauseMs }), ...(speakingMs === undefined ? {} : { speakingMs }) });
      unsubscribe = gateway.bus.subscribe(line.onEvent);
      server = createServer((request, response) => {
        handle(request, response).catch((error) => {
          warn(`vapi: a request failed: ${error instanceof Error ? error.message : String(error)}`);
          reply(response, 500, { error: 'internal error' });
        });
      });
      // A slow sender can't hold a connection open: Vapi sends whole requests at once.
      server.headersTimeout = 10_000;
      server.requestTimeout = 30_000;
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(listen.port, listen.host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      const bound = server.address();
      log(`vapi: listening on ${bound.address}:${bound.port} for ${[...agents.keys()].join(', ')}; Vapi reaches it at ${publicUrl}.`);
      adapter.checked = Promise.all([...agents.values()].map(async (agent) => {
        const result = await checkPhoneNumber({ agent, publicUrl, fetch }).catch(() => undefined);
        for (const line of result?.lines ?? []) {
          (result.ok ? log : warn)(line);
        }
      }));
    },
    async stop() {
      // No report is taken from here on; the ones already taken get their summary asked for.
      shuttingDown = true;
      while (starting.size > 0) {
        await Promise.allSettled([...starting]);
      }
      unsubscribe?.();
      unsubscribe = undefined;
      host = undefined;
      const stopping = line;
      line = undefined;
      await stopping?.stop();
      const closing = server;
      server = undefined;
      if (!closing) {
        return;
      }
      const closed = new Promise((resolve) => closing.close(() => resolve()));
      closing.closeAllConnections();
      await closed;
    },
  };
  return adapter;
};
