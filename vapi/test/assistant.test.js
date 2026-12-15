import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assistantFor, PASSCODE_PROMPT } from '../lib/assistant.js';
import { parseVapiConfig } from '../lib/config.js';
import { baseConfig, PUBLIC_URL, SECRETS } from './helpers.js';

const agentWith = (agent = {}, extraSecrets = {}) => parseVapiConfig(baseConfig(agent), { blair: { ...SECRETS, ...extraSecrets } }).agents.get('blair');

test('the transient assistant hands every caller turn to this plugin as a custom LLM', () => {
  const assistant = assistantFor(agentWith(), { publicUrl: PUBLIC_URL });
  assert.deepEqual(assistant.model, {
    provider: 'custom-llm',
    url: 'https://voice.example.com/vapi/llm',
    model: 'stratus-agent',
    metadataSendMode: 'variable',
    timeoutSeconds: 20,
  });
  assert.deepEqual(assistant.credentials, [{ provider: 'custom-llm', apiKey: SECRETS.llmKey }]);
});

test('recording, packet capture, background sound and live listening are off; control needs the public key', () => {
  const assistant = assistantFor(agentWith(), { publicUrl: PUBLIC_URL });
  assert.equal(assistant.backgroundSound, 'off');
  assert.equal(assistant.artifactPlan.recordingEnabled, false);
  assert.equal(assistant.artifactPlan.pcapEnabled, false);
  assert.deepEqual(assistant.monitorPlan, { listenEnabled: false, controlEnabled: true, controlAuthenticationEnabled: true });
  assert.deepEqual(assistant.serverMessages, ['status-update', 'end-of-call-report']);
  assert.equal(assistant.server, undefined, 'an assistant server would outrank the phone number and its credential');
  assert.equal(assistant.maxDurationSeconds, 3600);
});

test("Vapi's call logs and transcript are off unless vapiLogs asks to keep them", () => {
  const off = assistantFor(agentWith(), { publicUrl: PUBLIC_URL });
  assert.equal(off.artifactPlan.loggingEnabled, false);
  assert.deepEqual(off.artifactPlan.transcriptPlan, { enabled: false });
  const on = assistantFor(agentWith({ vapiLogs: true }), { publicUrl: PUBLIC_URL });
  assert.equal(on.artifactPlan.loggingEnabled, true);
  assert.deepEqual(on.artifactPlan.transcriptPlan, { enabled: true });
});

test('a passcode line turns keypad input on and asks for the code first', () => {
  const assistant = assistantFor(agentWith({ passcode: true, firstMessage: 'Hi, it is Blair.' }, { passcode: '2468' }), { publicUrl: PUBLIC_URL });
  assert.deepEqual(assistant.keypadInputPlan, { enabled: true, delimiters: ['#'], timeoutSeconds: 3 });
  assert.equal(assistant.firstMessage, PASSCODE_PROMPT);
  assert.doesNotMatch(JSON.stringify(assistant), /2468/, 'the code never leaves the plugin');
});

test('without a passcode, keypad input stays off and the configured greeting is the first message', () => {
  const assistant = assistantFor(agentWith({ firstMessage: 'Hi, it is Blair.' }), { publicUrl: PUBLIC_URL });
  assert.equal(assistant.keypadInputPlan, undefined);
  assert.equal(assistant.firstMessage, 'Hi, it is Blair.');
  assert.equal(assistantFor(agentWith(), { publicUrl: PUBLIC_URL }).firstMessage, undefined);
});

test('voice and transcriber come from config as given', () => {
  const voice = { provider: '11labs', voiceId: 'voice-id' };
  const transcriber = { provider: 'deepgram' };
  const assistant = assistantFor(agentWith({ voice, transcriber }), { publicUrl: PUBLIC_URL });
  assert.deepEqual(assistant.voice, voice);
  assert.deepEqual(assistant.transcriber, transcriber);
});

test("turn-taking plans come from config as given, and stay Vapi's when unset", () => {
  const startSpeakingPlan = { waitSeconds: 0.6, smartEndpointingPlan: { provider: 'livekit' } };
  const stopSpeakingPlan = { numWords: 2, voiceSeconds: 0.3, backoffSeconds: 1 };
  const assistant = assistantFor(agentWith({ startSpeakingPlan, stopSpeakingPlan }), { publicUrl: PUBLIC_URL });
  assert.deepEqual(assistant.startSpeakingPlan, startSpeakingPlan);
  assert.deepEqual(assistant.stopSpeakingPlan, stopSpeakingPlan);
  const plain = assistantFor(agentWith(), { publicUrl: PUBLIC_URL });
  assert.equal('startSpeakingPlan' in plain, false);
  assert.equal('stopSpeakingPlan' in plain, false);
});

test('with a Cloudflare Access token the model requests carry its two headers', () => {
  const assistant = assistantFor(agentWith({}, { accessClientId: 'id.access', accessClientSecret: 'access-secret' }), { publicUrl: PUBLIC_URL });
  assert.deepEqual(assistant.model.headers, { 'CF-Access-Client-Id': 'id.access', 'CF-Access-Client-Secret': 'access-secret' });
  assert.equal(assistantFor(agentWith(), { publicUrl: PUBLIC_URL }).model.headers, undefined);
});

test('the webhook secret, public key and API key never go into the assistant', () => {
  const assistant = JSON.stringify(assistantFor(agentWith({}, { apiKey: 'private-api-key' }), { publicUrl: PUBLIC_URL }));
  for (const value of [SECRETS.webhookSecret, SECRETS.publicKey, 'private-api-key']) {
    assert.doesNotMatch(assistant, new RegExp(value));
  }
});
