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

/** The text an SSE chat-completions answer streamed, joined. */
export const spokenText = (sse) => sse
  .split('\n')
  .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
  .map((line) => JSON.parse(line.slice('data: '.length)).choices?.[0]?.delta?.content ?? '')
  .join('');

/** A gateway that records dispatches. Nothing in this plugin's first step should ever call it. */
export const fakeGateway = () => {
  const dispatched = [];
  return {
    dispatched,
    dispatch: async (input) => {
      dispatched.push(input);
      return { id: input.sessionId, messages: [] };
    },
    agents: () => [{ id: 'blair', name: 'Blair' }],
    resolveApproval: () => true,
    bus: { on: () => () => {}, emit: () => {} },
  };
};

/** A plugin context that hands out the given transport secrets and records what registers. */
export const fakeContext = (secrets = { blair: { ...SECRETS } }) => {
  const logs = [];
  const warnings = [];
  const registered = [];
  return {
    logs,
    warnings,
    registered,
    log: (line) => logs.push(line),
    warn: (line) => warnings.push(line),
    channels: {
      transportSecrets: async (kind) => (kind === 'vapi' ? secrets : {}),
      register: (contribution) => registered.push(contribution),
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
