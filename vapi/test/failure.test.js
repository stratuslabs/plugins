import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { describeFailure } from '../lib/failure.js';

/** A loopback port with nothing listening on it any more. */
const closedPort = async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
};

const coded = (code, message) => Object.assign(new Error(message), { code });
const fetchFailed = (cause) => new TypeError('fetch failed', { cause });

test('a real refused connection names the reason fetch keeps in cause, not just "fetch failed"', async () => {
  const port = await closedPort();
  const error = await fetch(`http://127.0.0.1:${port}/`).then(() => assert.fail('nothing listens there'), (thrown) => thrown);
  assert.equal(error.message, 'fetch failed', 'Node reports it this way; the reason is only on cause');
  assert.equal(describeFailure(error), `fetch failed: connect ECONNREFUSED 127.0.0.1:${port}`);
});

test('a name that does not resolve, a certificate error and a closed socket each say which', () => {
  assert.equal(describeFailure(fetchFailed(coded('ENOTFOUND', 'getaddrinfo ENOTFOUND api.vapi.ai'))), 'fetch failed: getaddrinfo ENOTFOUND api.vapi.ai');
  assert.equal(describeFailure(fetchFailed(coded('CERT_HAS_EXPIRED', 'certificate has expired'))), 'fetch failed: CERT_HAS_EXPIRED: certificate has expired');
  assert.equal(describeFailure(fetchFailed(coded('UND_ERR_SOCKET', 'other side closed'))), 'fetch failed: UND_ERR_SOCKET: other side closed');
});

test('a name with several addresses gives each distinct reason once, and an empty AggregateError message is not a reason', () => {
  const v6 = coded('ECONNREFUSED', 'connect ECONNREFUSED ::1:8080');
  const v4 = coded('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:8080');
  const both = Object.assign(new AggregateError([v6, v4, coded('ECONNREFUSED', 'connect ECONNREFUSED ::1:8080')], ''), { code: 'ECONNREFUSED' });
  assert.equal(describeFailure(fetchFailed(both)), 'fetch failed: connect ECONNREFUSED ::1:8080; connect ECONNREFUSED 127.0.0.1:8080');
  // An AggregateError with no inner errors falls back to its own code.
  assert.equal(describeFailure(fetchFailed(Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' }))), 'fetch failed: ECONNREFUSED');
});

test('an error with no cause, a reason already in the message, or a thrown non-error reads as before', () => {
  assert.equal(describeFailure(new Error('The operation was aborted due to timeout')), 'The operation was aborted due to timeout');
  assert.equal(describeFailure(new Error('connect ECONNREFUSED 127.0.0.1:1', { cause: coded('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:1') })), 'connect ECONNREFUSED 127.0.0.1:1');
  assert.equal(describeFailure(new Error('fetch failed', { cause: 'not an error' })), 'fetch failed');
  assert.equal(describeFailure('plain words'), 'plain words');
  assert.equal(describeFailure(fetchFailed(new Error(''))), 'fetch failed');
});

test('the secrets named are taken out of the whole line, the reason included, each piece of a key split by whitespace too', () => {
  const key = 'sk-test-secret\nextra-piece';
  const error = fetchFailed(coded('ERR_X', `refused "Bearer ${key}" and sk-test-secret alone`));
  const line = describeFailure(error, { voiceKey: key });
  assert.ok(!line.includes('sk-test-secret') && !line.includes('extra-piece'), line);
  assert.match(line, /^fetch failed: ERR_X: refused "Bearer \[voiceKey\]" and \[voiceKey\] alone$/);
  assert.equal(describeFailure(new Error('no key here'), { apiKey: undefined }), 'no key here');
});
