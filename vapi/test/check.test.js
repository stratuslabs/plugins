import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkPhoneNumber } from '../lib/check.js';
import { parseVapiConfig } from '../lib/config.js';
import { baseConfig, fakeFetch, fixture, PHONE_NUMBER_ID, PUBLIC_URL, SECRETS } from './helpers.js';

const agent = (apiKey = 'private-api-key') => parseVapiConfig(baseConfig(), { blair: { ...SECRETS, ...(apiKey ? { apiKey } : {}) } }).agents.get('blair');

test('it reads the phone number with the private key and says when everything matches', async () => {
  const { fetch, calls } = fakeFetch(() => ({ body: fixture('phone-number') }));
  const result = await checkPhoneNumber({ agent: agent(), publicUrl: PUBLIC_URL, fetch });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://api.vapi.ai/phone-number/${PHONE_NUMBER_ID}`);
  assert.equal(calls[0].init.headers.authorization, 'Bearer private-api-key');
  assert.equal(result.ok, true);
  assert.match(result.lines.join('\n'), /https:\/\/voice\.example\.com\/vapi\/events/);
});

test('a Server URL that points elsewhere is named in a plain line', async () => {
  const number = fixture('phone-number');
  number.server.url = 'https://old.example.com/hook';
  const { fetch } = fakeFetch(() => ({ body: number }));
  const result = await checkPhoneNumber({ agent: agent(), publicUrl: PUBLIC_URL, fetch });
  assert.equal(result.ok, false);
  assert.match(result.lines.join('\n'), /old\.example\.com.*not https:\/\/voice\.example\.com\/vapi\/events/);
});

test('a number with a fixed assistant, or with no credential on its Server URL, is called out', async () => {
  const fixed = fixture('phone-number');
  fixed.assistantId = 'asst-1';
  delete fixed.server.credentialId;
  const { fetch } = fakeFetch(() => ({ body: fixed }));
  const result = await checkPhoneNumber({ agent: agent(), publicUrl: PUBLIC_URL, fetch });
  assert.equal(result.ok, false);
  const text = result.lines.join('\n');
  assert.match(text, /fixed assistant/);
  assert.match(text, /no credential/);
});

test('a refused or unreachable API is a line, never a throw', async () => {
  const refused = await checkPhoneNumber({ agent: agent(), publicUrl: PUBLIC_URL, fetch: fakeFetch(() => ({ status: 401 })).fetch });
  assert.equal(refused.ok, false);
  assert.match(refused.lines.join('\n'), /401/);
  const down = await checkPhoneNumber({ agent: agent(), publicUrl: PUBLIC_URL, fetch: async () => { throw new Error('getaddrinfo ENOTFOUND'); } });
  assert.equal(down.ok, false);
  assert.match(down.lines.join('\n'), /couldn't check/);
});

test('an unreachable API names the reason fetch keeps in cause, not just "fetch failed"', async () => {
  const cause = Object.assign(new Error('getaddrinfo ENOTFOUND api.vapi.ai'), { code: 'ENOTFOUND' });
  const down = await checkPhoneNumber({ agent: agent(), publicUrl: PUBLIC_URL, fetch: async () => { throw new TypeError('fetch failed', { cause }); } });
  assert.equal(down.ok, false);
  assert.match(down.lines.join('\n'), /couldn't check it \(fetch failed: getaddrinfo ENOTFOUND api\.vapi\.ai\)\./);
});

test('a key the HTTP client refuses (a line break in it) never shows in the line', async () => {
  const result = await checkPhoneNumber({ agent: agent('private-api-key\nrest'), publicUrl: PUBLIC_URL, fetch: globalThis.fetch });
  assert.equal(result.ok, false);
  const text = result.lines.join('\n');
  assert.match(text, /couldn't check/);
  assert.ok(!text.includes('private-api-key') && !text.includes('rest'), text);
});

test('without the private key there is nothing to check', async () => {
  const { fetch, calls } = fakeFetch();
  const result = await checkPhoneNumber({ agent: agent(null), publicUrl: PUBLIC_URL, fetch });
  assert.equal(result, undefined);
  assert.equal(calls.length, 0);
});

test('the API key never appears in a line', async () => {
  const { fetch } = fakeFetch(() => ({ status: 500 }));
  const result = await checkPhoneNumber({ agent: agent(), publicUrl: PUBLIC_URL, fetch });
  assert.doesNotMatch(result.lines.join('\n'), /private-api-key/);
});
