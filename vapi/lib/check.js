/**
 * The start-up check: with the agent's private Vapi key (`apiKey`, optional),
 * read its phone number and say in plain lines whether Vapi will actually
 * ask this plugin who answers. The plugin never writes Vapi's settings; the
 * person setting it up does, following the README.
 *
 * Never throws and never blocks the channel starting: a check that can't
 * run is a line in the log, not a daemon that won't start.
 */

import { describeFailure } from './failure.js';

export const VAPI_API = 'https://api.vapi.ai';
export const CHECK_TIMEOUT_MS = 10_000;

export const checkPhoneNumber = async ({ agent, publicUrl, fetch = globalThis.fetch, timeoutMs = CHECK_TIMEOUT_MS }) => {
  const apiKey = agent.secrets.apiKey;
  if (!apiKey) {
    return undefined;
  }
  const expected = `${publicUrl}/vapi/events`;
  const who = `vapi: ${agent.id}'s number ${agent.phoneNumberId}`;
  let number;
  try {
    const response = await fetch(`${VAPI_API}/phone-number/${encodeURIComponent(agent.phoneNumberId)}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return { ok: false, lines: [`${who}: couldn't check it, Vapi answered ${response.status}.`] };
    }
    number = await response.json();
  } catch (error) {
    return { ok: false, lines: [`${who}: couldn't check it (${describeFailure(error, { apiKey })}).`] };
  }
  const lines = [];
  const url = number?.server?.url;
  if (url !== expected) {
    lines.push(`${who} sends its calls to ${url ? url : 'no Server URL'}, not ${expected}, so they won't reach ${agent.id}. Set its Server URL in Vapi.`);
  }
  if (number?.assistantId || number?.squadId || number?.workflowId) {
    lines.push(`${who} has a fixed assistant, squad or workflow, so Vapi never asks this plugin who answers. Clear it in Vapi.`);
  }
  if (url && !number?.server?.credentialId) {
    lines.push(`${who} has no credential on its Server URL, so every event is refused (401) until the HMAC credential is attached.`);
  }
  if (lines.length === 0) {
    return { ok: true, lines: [`${who} sends its calls to ${expected}.`] };
  }
  return { ok: false, lines };
};
