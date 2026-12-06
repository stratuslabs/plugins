import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bearerMatches, MAX_SKEW_MS, signatureValid } from '../lib/auth.js';
import { signBody } from './helpers.js';

const secret = 'hmac-secret';
const body = Buffer.from('{"message":{"type":"assistant-request"}}');
const now = 1_796_441_400_000;

test('a body signed with the secret over {timestamp}.{body} is valid, in seconds or milliseconds', () => {
  const seconds = Math.floor(now / 1000);
  assert.equal(signatureValid({ secret, timestamp: String(seconds), signature: signBody(secret, seconds, body), body, now }), true);
  assert.equal(signatureValid({ secret, timestamp: String(now), signature: signBody(secret, now, body), body, now }), true);
});

test('a wrong secret, a changed body or a changed timestamp is refused', () => {
  const ts = Math.floor(now / 1000);
  const signature = signBody(secret, ts, body);
  assert.equal(signatureValid({ secret: 'other', timestamp: String(ts), signature, body, now }), false);
  assert.equal(signatureValid({ secret, timestamp: String(ts), signature, body: Buffer.from(`${body} `), now }), false);
  assert.equal(signatureValid({ secret, timestamp: String(ts + 1), signature, body, now }), false);
});

test('a missing or malformed signature or timestamp is refused, never thrown', () => {
  const ts = Math.floor(now / 1000);
  assert.equal(signatureValid({ secret, timestamp: undefined, signature: signBody(secret, ts, body), body, now }), false);
  assert.equal(signatureValid({ secret, timestamp: String(ts), signature: undefined, body, now }), false);
  assert.equal(signatureValid({ secret, timestamp: String(ts), signature: 'zz', body, now }), false);
  assert.equal(signatureValid({ secret, timestamp: 'yesterday', signature: signBody(secret, 'yesterday', body), body, now }), false);
  assert.equal(signatureValid({ secret, timestamp: [String(ts)], signature: signBody(secret, ts, body), body, now }), false);
});

test('a signature older or newer than the window is refused, so a captured request cannot be replayed later', () => {
  const stale = Math.floor((now - MAX_SKEW_MS - 1000) / 1000);
  const future = Math.floor((now + MAX_SKEW_MS + 1000) / 1000);
  assert.equal(signatureValid({ secret, timestamp: String(stale), signature: signBody(secret, stale, body), body, now }), false);
  assert.equal(signatureValid({ secret, timestamp: String(future), signature: signBody(secret, future, body), body, now }), false);
});

test('the LLM key matches as a Bearer token or bare, and nothing else does', () => {
  assert.equal(bearerMatches('Bearer llm-key', 'llm-key'), true);
  assert.equal(bearerMatches('bearer llm-key', 'llm-key'), true);
  assert.equal(bearerMatches('llm-key', 'llm-key'), true);
  assert.equal(bearerMatches('Bearer llm-key2', 'llm-key'), false);
  assert.equal(bearerMatches('Bearer ', 'llm-key'), false);
  assert.equal(bearerMatches(undefined, 'llm-key'), false);
  assert.equal(bearerMatches('Bearer llm-key', undefined), false);
  assert.equal(bearerMatches('Bearer ', ''), false);
});
