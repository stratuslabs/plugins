import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Request authentication, before anything reads a body as JSON.
 *
 * `/vapi/events` is signed by the HMAC credential on the phone number's
 * Server URL, with Vapi's defaults: SHA256, hex, over `{timestamp}.{body}`,
 * in `x-signature` and `x-timestamp`. `/vapi/llm/chat/completions` carries
 * the per-agent `llmKey` that the assistant handed Vapi as its custom-llm
 * credential, as `Authorization: Bearer`.
 */

export const SIGNATURE_HEADER = 'x-signature';
export const TIMESTAMP_HEADER = 'x-timestamp';

/** How far a signed timestamp may be from now, either way. */
export const MAX_SKEW_MS = 5 * 60 * 1000;

/** Equal-length digests, so neither the comparison nor its length leaks. */
const same = (a, b) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

/**
 * The timestamp in milliseconds. Vapi's docs don't say whether it sends
 * seconds or milliseconds, so a value too large to be seconds is read as
 * milliseconds.
 */
const timestampMs = (value) => {
  if (typeof value !== 'string' || !/^[0-9]{1,16}$/.test(value)) {
    return undefined;
  }
  const number = Number(value);
  return number >= 1e12 ? number : number * 1000;
};

export const signatureValid = ({ secret, signature, timestamp, body, now = Date.now() }) => {
  if (typeof secret !== 'string' || secret.length === 0 || typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature)) {
    return false;
  }
  const at = timestampMs(timestamp);
  if (at === undefined || Math.abs(now - at) > MAX_SKEW_MS) {
    return false;
  }
  const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex');
  return same(expected, signature.toLowerCase());
};

export const bearerMatches = (header, key) => {
  if (typeof header !== 'string' || typeof key !== 'string' || key.length === 0) {
    return false;
  }
  const given = header.replace(/^bearer\s+/i, '');
  return given.length > 0 && same(given, key);
};
