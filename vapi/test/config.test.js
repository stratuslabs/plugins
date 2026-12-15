import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseVapiConfig } from '../lib/config.js';
import { baseConfig, CALLER, PHONE_NUMBER_ID, SECRETS } from './helpers.js';

const secrets = (extra = {}) => ({ blair: { ...SECRETS, ...extra } });

test('an agent with its number, allowlist and the three secrets is carried', () => {
  const parsed = parseVapiConfig(baseConfig(), secrets());
  assert.deepEqual([...parsed.agents.keys()], ['blair']);
  const blair = parsed.agents.get('blair');
  assert.equal(blair.phoneNumberId, PHONE_NUMBER_ID);
  assert.deepEqual([...blair.allowFrom], [CALLER]);
  assert.equal(blair.passcode, undefined);
  assert.equal(blair.maxDurationSeconds, 3600);
  assert.equal(blair.timeoutSeconds, 20);
  assert.equal(blair.vapiLogs, false);
  assert.equal(blair.secrets.llmKey, SECRETS.llmKey);
  assert.deepEqual(parsed.skipped, []);
  assert.equal(parsed.publicUrl, 'https://voice.example.com');
  assert.deepEqual(parsed.listen, { host: '127.0.0.1', port: 0 });
});

test('listen defaults to loopback on port 4131', () => {
  const { listen: _listen, ...rest } = baseConfig();
  assert.deepEqual(parseVapiConfig(rest, secrets()).listen, { host: '127.0.0.1', port: 4131 });
});

test('publicUrl must be an https origin with nothing after it', () => {
  for (const publicUrl of [undefined, 'http://voice.example.com', 'https://voice.example.com/voice', 'https://voice.example.com/?a=1', 'https://user:pw@voice.example.com', 'not a url']) {
    assert.throws(() => parseVapiConfig(baseConfig({}, { publicUrl }), secrets()), /publicUrl/, String(publicUrl));
  }
  assert.equal(parseVapiConfig(baseConfig({}, { publicUrl: 'https://voice.example.com/' }), secrets()).publicUrl, 'https://voice.example.com');
});

test('an empty config carries no agent and needs no publicUrl, so enabling the plugin alone loads', () => {
  const parsed = parseVapiConfig({}, {});
  assert.equal(parsed.agents.size, 0);
  assert.equal(parsed.publicUrl, undefined);
  assert.throws(() => parseVapiConfig({ publicUrl: 'http://voice.example.com' }, {}), /publicUrl/, 'a publicUrl that is given is still checked');
});

test('settings at the top are every agent\'s defaults, and an agent\'s entry replaces them whole', () => {
  const config = {
    publicUrl: 'https://voice.example.com',
    allowFrom: [CALLER],
    maxDurationSeconds: 1200,
    agents: {
      blair: { phoneNumberId: PHONE_NUMBER_ID },
      atlas: { phoneNumberId: 'atlas-number', allowFrom: ['+15555550142'] },
    },
  };
  const parsed = parseVapiConfig(config, { blair: { ...SECRETS }, atlas: { ...SECRETS } });
  assert.deepEqual([...parsed.agents.get('blair').allowFrom], [CALLER]);
  assert.equal(parsed.agents.get('blair').maxDurationSeconds, 1200);
  assert.deepEqual([...parsed.agents.get('atlas').allowFrom], ['+15555550142'], 'a list is replaced, never merged');
});

test('listen and publicUrl are the whole plugin\'s, not one agent\'s', () => {
  assert.throws(() => parseVapiConfig(baseConfig({ publicUrl: 'https://other.example.com' }), secrets()), /whole plugin/);
  assert.throws(() => parseVapiConfig(baseConfig({ listen: { port: 1 } }), secrets()), /whole plugin/);
});

test('a caller allowlist is required, and only E.164 numbers are accepted', () => {
  assert.throws(() => parseVapiConfig(baseConfig({ allowFrom: [] }), secrets()), /allowFrom/);
  assert.throws(() => parseVapiConfig(baseConfig({ allowFrom: undefined }), secrets()), /allowFrom/);
  assert.throws(() => parseVapiConfig(baseConfig({ allowFrom: ['555-0100'] }), secrets()), /E\.164/);
  assert.throws(() => parseVapiConfig(baseConfig({ allowFrom: '+15555550100' }), secrets()), /allowFrom/);
});

test('each agent needs its own phone number id', () => {
  assert.throws(() => parseVapiConfig(baseConfig({ phoneNumberId: undefined }), secrets()), /phoneNumberId/);
  const config = baseConfig();
  config.agents.atlas = { phoneNumberId: PHONE_NUMBER_ID, allowFrom: [CALLER] };
  assert.throws(() => parseVapiConfig(config, { ...secrets(), atlas: { ...SECRETS } }), /same phoneNumberId/);
});

test('an agent id must be an agent id', () => {
  const config = baseConfig();
  config.agents['../blair'] = config.agents.blair;
  delete config.agents.blair;
  assert.throws(() => parseVapiConfig(config, {}), /not an agent id/);
});

test('call length and model timeout stay inside what Vapi accepts', () => {
  assert.throws(() => parseVapiConfig(baseConfig({ maxDurationSeconds: 5 }), secrets()), /maxDurationSeconds/);
  assert.throws(() => parseVapiConfig(baseConfig({ maxDurationSeconds: 50000 }), secrets()), /maxDurationSeconds/);
  assert.throws(() => parseVapiConfig(baseConfig({ timeoutSeconds: 301 }), secrets()), /timeoutSeconds/);
  assert.equal(parseVapiConfig(baseConfig({ maxDurationSeconds: 1800 }), secrets()).agents.get('blair').maxDurationSeconds, 1800);
});

test('voice, transcriber and firstMessage are passed through when they have the right type', () => {
  assert.throws(() => parseVapiConfig(baseConfig({ voice: 'shimmer' }), secrets()), /voice/);
  assert.throws(() => parseVapiConfig(baseConfig({ transcriber: [] }), secrets()), /transcriber/);
  assert.throws(() => parseVapiConfig(baseConfig({ firstMessage: 3 }), secrets()), /firstMessage/);
  assert.throws(() => parseVapiConfig(baseConfig({ passcode: 'yes' }), secrets()), /passcode/);
  assert.throws(() => parseVapiConfig(baseConfig({ vapiLogs: 'no' }), secrets()), /vapiLogs/);
});

test('turn-taking plans must be objects; a top-level plan is the default and an agent entry replaces it whole', () => {
  assert.throws(() => parseVapiConfig(baseConfig({ startSpeakingPlan: 0.6 }), secrets()), /startSpeakingPlan must be an object/);
  assert.throws(() => parseVapiConfig(baseConfig({ stopSpeakingPlan: [2] }), secrets()), /stopSpeakingPlan must be an object/);
  const fromTop = parseVapiConfig(baseConfig({}, { stopSpeakingPlan: { numWords: 2, voiceSeconds: 0.3 } }), secrets()).agents.get('blair');
  assert.deepEqual(fromTop.stopSpeakingPlan, { numWords: 2, voiceSeconds: 0.3 });
  assert.equal(fromTop.startSpeakingPlan, undefined);
  const replaced = parseVapiConfig(baseConfig({ stopSpeakingPlan: { numWords: 1 } }, { stopSpeakingPlan: { numWords: 2, voiceSeconds: 0.3 } }), secrets()).agents.get('blair');
  assert.deepEqual(replaced.stopSpeakingPlan, { numWords: 1 });
});

test('an agent missing a required secret is skipped with a reason that names the secret, not its value', () => {
  const parsed = parseVapiConfig(baseConfig(), { blair: { webhookSecret: SECRETS.webhookSecret, publicKey: SECRETS.publicKey } });
  assert.equal(parsed.agents.size, 0);
  assert.equal(parsed.skipped.length, 1);
  assert.equal(parsed.skipped[0].agentId, 'blair');
  assert.match(parsed.skipped[0].why, /llmKey/);
  assert.match(parsed.skipped[0].why, /stratus channel set vapi --agent blair/);
});

test('an agent with no stored secrets at all is skipped', () => {
  const parsed = parseVapiConfig(baseConfig(), {});
  assert.equal(parsed.agents.size, 0);
  assert.match(parsed.skipped[0].why, /webhookSecret/);
});

test('a passcode line needs a stored passcode of 4 to 12 digits', () => {
  assert.equal(parseVapiConfig(baseConfig({ passcode: true }), secrets()).agents.size, 0);
  const bad = parseVapiConfig(baseConfig({ passcode: true }), secrets({ passcode: '12ab' }));
  assert.equal(bad.agents.size, 0);
  assert.match(bad.skipped[0].why, /4 to 12 digits/);
  assert.doesNotMatch(bad.skipped[0].why, /12ab/);
  const good = parseVapiConfig(baseConfig({ passcode: true }), secrets({ passcode: '2468' }));
  assert.equal(good.agents.get('blair').passcode, '2468');
});

test('a stored passcode is ignored unless the config asks for one', () => {
  assert.equal(parseVapiConfig(baseConfig(), secrets({ passcode: '2468' })).agents.get('blair').passcode, undefined);
});

test('the Cloudflare Access pair is all or nothing', () => {
  const half = parseVapiConfig(baseConfig(), secrets({ accessClientId: 'id.access' }));
  assert.equal(half.agents.size, 0);
  assert.match(half.skipped[0].why, /accessClientSecret/);
  const both = parseVapiConfig(baseConfig(), secrets({ accessClientId: 'id.access', accessClientSecret: 'secret' }));
  assert.equal(both.agents.get('blair').secrets.accessClientId, 'id.access');
});

test('secrets for an agent the config does not name carry nothing', () => {
  const parsed = parseVapiConfig(baseConfig(), { ...secrets(), atlas: { ...SECRETS } });
  assert.deepEqual([...parsed.agents.keys()], ['blair']);
});

test('the filler and the handoff default to 3 and 12 seconds, and must come in that order, before Vapi gives up', () => {
  const blair = parseVapiConfig(baseConfig(), secrets()).agents.get('blair');
  assert.equal(blair.fillerAfterSeconds, 3);
  assert.equal(blair.handOffAfterSeconds, 12);
  assert.equal(parseVapiConfig(baseConfig({ fillerAfterSeconds: 0 }), secrets()).agents.get('blair').fillerAfterSeconds, 0, '0 means no filler');
  assert.throws(() => parseVapiConfig(baseConfig({ fillerAfterSeconds: 12 }), secrets()), /fillerAfterSeconds must be less than handOffAfterSeconds/);
  assert.throws(() => parseVapiConfig(baseConfig({ handOffAfterSeconds: 20 }), secrets()), /handOffAfterSeconds must be less than timeoutSeconds \(20\)/);
  assert.throws(() => parseVapiConfig(baseConfig({ handOffAfterSeconds: 25, timeoutSeconds: 0 }), secrets()), /less than timeoutSeconds \(20\)/);
  assert.equal(parseVapiConfig(baseConfig({ handOffAfterSeconds: 25, timeoutSeconds: 40 }), secrets()).agents.get('blair').handOffAfterSeconds, 25);
  assert.throws(() => parseVapiConfig(baseConfig({ handOffAfterSeconds: 0 }), secrets()), /handOffAfterSeconds must be a number from 1 to 300/);
});

const VOICE_LAYER = { url: 'https://llm.example.com/v1/chat/completions', model: 'fast-1' };

test('voiceLayer is off unless set; set, it carries the url, the model and the stored voiceKey', () => {
  assert.equal(parseVapiConfig(baseConfig(), secrets({ voiceKey: 'test-voice-key' })).agents.get('blair').voiceLayer, undefined);
  const parsed = parseVapiConfig(baseConfig({ voiceLayer: VOICE_LAYER }), secrets({ voiceKey: 'test-voice-key' }));
  assert.deepEqual(parsed.agents.get('blair').voiceLayer, { ...VOICE_LAYER, key: 'test-voice-key' });
  assert.deepEqual(parsed.notes, []);
  const top = parseVapiConfig(baseConfig({}, { voiceLayer: VOICE_LAYER }), secrets({ voiceKey: 'test-voice-key' }));
  assert.deepEqual(top.agents.get('blair').voiceLayer, { ...VOICE_LAYER, key: 'test-voice-key' }, 'a top-level voiceLayer is every agent\'s default');
});

test('voiceLayer with no stored voiceKey still carries the agent, with the fixed lines and a note on how to store it', () => {
  const parsed = parseVapiConfig(baseConfig({ voiceLayer: VOICE_LAYER }), secrets());
  const blair = parsed.agents.get('blair');
  assert.ok(blair, 'the phone line itself does not depend on the voice layer');
  assert.equal(blair.voiceLayer, undefined);
  assert.equal(parsed.notes.length, 1);
  assert.match(parsed.notes[0].why, /voiceKey/);
  assert.match(parsed.notes[0].why, /stratus channel set vapi --agent blair voiceKey/);
  const local = parseVapiConfig(baseConfig({ voiceLayer: { url: 'http://127.0.0.1:8080/v1/chat/completions', model: 'local' } }), secrets());
  assert.deepEqual(local.agents.get('blair').voiceLayer, { url: 'http://127.0.0.1:8080/v1/chat/completions', model: 'local' }, 'a model server on this machine needs no key');
  assert.deepEqual(local.notes, []);
});

test('voiceLayer takes an https url, or http only on this machine, and a model name, and nothing else', () => {
  const bad = [
    'fast',
    { model: 'fast-1' },
    { url: 'http://llm.example.com/v1/chat/completions', model: 'fast-1' },
    { url: 'https://user:pw@llm.example.com/v1/chat/completions', model: 'fast-1' },
    { url: 'not a url', model: 'fast-1' },
    { url: VOICE_LAYER.url },
    { url: VOICE_LAYER.url, model: '' },
    { url: VOICE_LAYER.url, model: 'fast\n1' },
    { ...VOICE_LAYER, temperature: 0.2 },
  ];
  for (const voiceLayer of bad) {
    assert.throws(() => parseVapiConfig(baseConfig({ voiceLayer }), secrets({ voiceKey: 'k' })), /voiceLayer/, JSON.stringify(voiceLayer));
  }
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    const url = `http://${host}:8080/v1/chat/completions`;
    assert.equal(parseVapiConfig(baseConfig({ voiceLayer: { url, model: 'm' } }), secrets()).agents.get('blair').voiceLayer.url, url);
  }
});

test("allowFrom can name a caller as { name, number }, and a name is one caller's", () => {
  const blair = parseVapiConfig(baseConfig({ allowFrom: [{ name: ' Dylan ', number: CALLER }, '+15555550142'] }), secrets()).agents.get('blair');
  assert.deepEqual([...blair.allowFrom], [CALLER, '+15555550142']);
  assert.deepEqual([...blair.callerNames], [[CALLER, 'Dylan']]);
  assert.equal(parseVapiConfig(baseConfig(), secrets()).agents.get('blair').callerNames.size, 0);
  const fails = (allowFrom, pattern) => assert.throws(() => parseVapiConfig(baseConfig({ allowFrom }), secrets()), pattern);
  fails([{ name: 'Dylan', number: CALLER }, { name: 'dylan', number: '+15555550142' }], /allowFrom gives the name "dylan" to two callers/);
  fails([{ name: 'Dylan', number: CALLER }, { name: 'Dee', number: CALLER }], /allowFrom names the number ending 0100 both "Dylan" and "Dee"/);
  for (const name of ['', '   ', '+15555550142', 'me@example.com', '5550142', 'x'.repeat(41), 'Dylan\nsays hi', 7]) {
    fails([{ name, number: CALLER }], /which is not a name/);
  }
  fails([{ name: 'Dylan', number: '555-0100' }], /E\.164/);
  fails([{ name: 'Dylan' }], /E\.164/);
  fails([{ name: 'Dylan', number: CALLER, handle: CALLER }], /only a "name" and a "number"/);
});

test("the manifest's schema lets the host accept a named caller, so the parser gets to check it", () => {
  const items = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).stratus.config.properties.allowFrom.items;
  assert.deepEqual(items.type, ['string', 'object']);
  assert.deepEqual(Object.keys(items.properties), ['name', 'number']);
  assert.deepEqual(items.required, ['name', 'number']);
  assert.equal(items.additionalProperties, false);
});
