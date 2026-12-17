import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sayOnCall } from '../lib/control.js';
import { fixture } from './helpers.js';

const CONTROL_URL = fixture('llm-request').call.monitor.controlUrl;
const coded = (code, message) => Object.assign(new Error(message), { code });

test('a control request that never got an answer says why, not just "fetch failed"', async () => {
  const fetch = async () => { throw new TypeError('fetch failed', { cause: coded('ENOTFOUND', 'getaddrinfo ENOTFOUND phone-call-websocket.vapi.ai') }); };
  const why = await sayOnCall({ fetch, controlUrl: CONTROL_URL, publicKey: 'public-key-1234', content: 'Hi.' });
  assert.equal(why, 'fetch failed: getaddrinfo ENOTFOUND phone-call-websocket.vapi.ai');
});

test('the public key never shows in the reason, which reaches the log and the agent', async () => {
  const publicKey = 'public-key-1234\nrest';
  const why = await sayOnCall({ fetch: globalThis.fetch, controlUrl: CONTROL_URL, publicKey, content: 'Hi.' });
  assert.equal(typeof why, 'string');
  assert.ok(!why.includes('public-key-1234') && !why.includes('rest'), why);
});
