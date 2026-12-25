import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createPlugin } from '../index.js';

export const until = async (check, what, { tries = 400, every = 10 } = {}) => {
  for (let i = 0; i < tries; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, every));
  }
  assert.fail(`timed out waiting for ${what}`);
};

export const tempDir = () => mkdtemp(path.join(os.tmpdir(), 'pager-test-'));

/** The host's PluginStateDirectory for a path: asked per use, as the daemon's is. */
export const stateDir = (dir) => ({ prepare: () => dir });

export const newToken = () => randomBytes(32).toString('base64url');
export const sha = (text) => createHash('sha256').update(text).digest('hex');

/**
 * Enough of the gateway for the adapter: a bus, the roster, a dispatch the
 * test answers, and the approval and observe seams, each recorded.
 *
 * `reply(input)` decides each dispatch's outcome: a string is the reply,
 * an Error rejects, a function is called with the input. By default it
 * echoes. Sessions keep every turn, so a repeated key finds its own.
 */
export const fakeGateway = ({ agents = [{ id: 'blair', name: 'Blair' }, { id: 'scout', name: 'Scout' }], reply = (input) => `You said: ${input.userMessage.split('\n\n').pop()}` } = {}) => {
  const listeners = new Set();
  const sessions = new Map();
  const live = new Map();
  // sessionId -> the turnIds dispatched there and not yet finished, oldest
  // first: a session runs one turn at a time, so the oldest is the one running.
  const open = new Map();
  const gateway = {
    dispatches: [],
    resolutions: [],
    observed: [],
    pendingApprovals: new Set(),
    roster: agents,
    reply,
    bus: {
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    },
    emit(event) {
      for (const fn of listeners) fn(event);
    },
    agents: () => gateway.roster,
    activeTurnId: (sessionId) => open.get(sessionId)?.[0],
    async dispatch(input) {
      gateway.dispatches.push(input);
      const session = sessions.get(input.sessionId) ?? { id: input.sessionId, status: 'completed', messages: [] };
      sessions.set(input.sessionId, session);
      if (live.has(input.idempotencyKey)) {
        input.onRepeat?.('live');
        return live.get(input.idempotencyKey);
      }
      if (session.messages.some((message) => message.idempotencyKey === input.idempotencyKey)) {
        input.onRepeat?.('finished');
        return session;
      }
      const run = (async () => {
        await new Promise((resolve) => setImmediate(resolve));
        const outcome = typeof gateway.reply === 'function' ? await gateway.reply(input) : gateway.reply;
        if (outcome instanceof Error) {
          throw outcome;
        }
        session.messages.push({ role: 'user', content: input.userMessage, idempotencyKey: input.idempotencyKey });
        if (outcome && typeof outcome === 'object' && outcome.failed) {
          session.messages[session.messages.length - 1].turnError = outcome.failed;
          session.status = 'failed';
        } else {
          session.status = 'completed';
          session.messages.push({ role: 'assistant', content: outcome });
        }
        gateway.emit({ type: 'session.completed', sessionId: input.sessionId });
        return session;
      })();
      live.set(input.idempotencyKey, run);
      const turns = open.get(input.sessionId) ?? [];
      turns.push(input.turnId);
      open.set(input.sessionId, turns);
      try {
        return await run;
      } finally {
        live.delete(input.idempotencyKey);
        turns.splice(turns.indexOf(input.turnId), 1);
        if (turns.length === 0) open.delete(input.sessionId);
      }
    },
    resolveApproval(input) {
      gateway.resolutions.push(input);
      if (!gateway.pendingApprovals.has(input.requestId)) return false;
      gateway.pendingApprovals.delete(input.requestId);
      gateway.emit({ type: 'tool.approval-resolved', sessionId: 's', requestId: input.requestId, answer: input.answer, reason: 'decided', actor: input.actor });
      return true;
    },
    requestApproval(event) {
      gateway.pendingApprovals.add(event.requestId);
      gateway.emit({ type: 'tool.approval-requested', sessionId: 's', risk: 'gated', ...event });
    },
    async observe(input) {
      gateway.observed.push(input);
      return sessions.get(input.sessionId);
    },
    routing: new Map(),
    async sessionRouting(sessionId) {
      return gateway.routing.get(sessionId);
    },
  };
  return gateway;
};

/** The speech pair, faked: transcripts by audio length, a tone for every reply. */
export const fakeSpeech = ({ transcript = (pcm) => (pcm.length === 0 ? '' : `heard ${pcm.length} bytes`), speechBytes = 64_000 } = {}) => {
  const calls = { stt: [], tts: [] };
  return {
    calls,
    stt: async (pcm, options) => {
      calls.stt.push({ bytes: pcm.length, options });
      const text = typeof transcript === 'function' ? transcript(pcm) : transcript;
      if (text instanceof Error) throw text;
      return { text };
    },
    tts: async (text, options) => {
      calls.tts.push({ text, options });
      if (speechBytes instanceof Error) throw speechBytes;
      return Buffer.alloc(speechBytes, 1);
    },
  };
};

/**
 * The plugin set up on port 0 with one or two devices and started against
 * a fake gateway. Returns everything a test needs to talk to it.
 */
export const startPager = async ({ config = {}, gateway = fakeGateway(), speech = fakeSpeech(), stateDirectory, fetch, warnings = [], logs = [], secrets = {}, listenTimeoutMs, now } = {}) => {
  const tokens = { 'pager-1': newToken(), 'pager-2': newToken() };
  const block = {
    listen: { host: '127.0.0.1', port: 0 },
    devices: {
      'pager-1': { tokenSha256: sha(tokens['pager-1']), agents: ['blair', 'scout'], defaultAgent: 'blair' },
      'pager-2': { tokenSha256: sha(tokens['pager-2']), agents: ['scout'] },
    },
    principals: ['pager-1'],
    approvers: ['pager-1'],
    speech: { stt: { provider: 'fake' }, tts: { provider: 'fake' } },
    ...config,
  };
  let registered;
  const state = stateDirectory ?? await tempDir();
  const plugin = createPlugin(block, { speech, ...(fetch ? { fetch } : {}), pingIntervalMs: 60_000, ...(listenTimeoutMs ? { listenTimeoutMs } : {}), ...(now ? { now } : {}) });
  await plugin.setup({
    channels: {
      register: (contribution) => {
        registered = contribution;
      },
      transportSecrets: async () => secrets,
    },
    stateDirectory: stateDir(state),
    log: (line) => logs.push(line),
    warn: (line) => warnings.push(line),
  });
  await registered.adapter.start(gateway);
  return { plugin, adapter: registered.adapter, agents: registered.agents, gateway, speech, tokens, stateDirectory: state, warnings, logs, url: `ws://127.0.0.1:${registered.adapter.port}/v1/device` };
};

/**
 * A device on a real WebSocket: `frames` is every JSON frame received,
 * `audio` every binary frame, and `next(type)` waits for the next frame of
 * a type not yet taken.
 */
export const connectDevice = (url, deviceId, token, { hello = true, avatarSizes = [200, 40], headers = {} } = {}) => new Promise((resolve, reject) => {
  const socket = new WebSocket(url, { headers: { ...headers, authorization: `Bearer ${token}`, 'x-pager-device': deviceId } });
  const device = {
    socket,
    frames: [],
    audio: [],
    closed: undefined,
    taken: new Set(),
    send: (frame) => socket.send(JSON.stringify(frame)),
    sendAudio: (bytes) => socket.send(bytes, { binary: true }),
    of: (type) => device.frames.filter((frame) => frame.type === type),
    async next(type, what = type) {
      let found;
      await until(() => {
        found = device.frames.find((frame) => frame.type === type && !device.taken.has(frame));
        return found !== undefined;
      }, what);
      device.taken.add(found);
      return found;
    },
    close: () => new Promise((done) => {
      if (socket.readyState === WebSocket.CLOSED) {
        done();
        return;
      }
      socket.once('close', () => done());
      socket.close(1000);
    }),
  };
  socket.on('message', (data, isBinary) => {
    if (isBinary) device.audio.push(Buffer.from(data));
    else device.frames.push(JSON.parse(data.toString('utf8')));
  });
  socket.on('close', (code) => {
    device.closed = code;
  });
  socket.on('unexpected-response', (request, response) => {
    reject(Object.assign(new Error(`HTTP ${response.statusCode}`), { status: response.statusCode }));
  });
  socket.on('error', (error) => {
    if (socket.readyState !== WebSocket.OPEN) reject(error);
  });
  socket.on('open', () => {
    if (hello) device.send({ type: 'hello', protocol: 1, fw: 'test', screen: { w: 200, h: 200, bpp: 1 }, avatarSizes });
    resolve(device);
  });
});
