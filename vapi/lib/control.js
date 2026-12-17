/**
 * Live call control: Vapi's per-call control URL, which takes `say` (and
 * `say` with `endCallAfterSpoken` to hang up). With
 * `controlAuthenticationEnabled` it needs the public key as a Bearer token,
 * so the key only ever goes to an https URL on Vapi's own hosts.
 *
 * Vapi ignores the caller while a `say` plays unless `interruptionsEnabled`
 * is set, so every `say` sets it, and the caller can talk over words said
 * this way as over a streamed answer. The last words before a hang-up are
 * the exception: they play out, then the line drops.
 */

import { describeFailure } from './failure.js';

export const CONTROL_TIMEOUT_MS = 5_000;

export const isVapiControlUrl = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && (url.hostname === 'vapi.ai' || url.hostname.endsWith('.vapi.ai'));
  } catch {
    return false;
  }
};

/** Has Vapi say `content` on the call. Resolves undefined when it did, or why it didn't. */
export const sayOnCall = async ({ fetch, controlUrl, publicKey, content, endCall = false }) => {
  if (!isVapiControlUrl(controlUrl)) {
    return 'the call has no Vapi control URL';
  }
  try {
    const response = await fetch(controlUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${publicKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'say', content, ...(endCall ? { endCallAfterSpoken: true } : { interruptionsEnabled: true }) }),
      signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
    });
    return response.ok ? undefined : `Vapi answered ${response.status}`;
  } catch (error) {
    return describeFailure(error, { publicKey });
  }
};
