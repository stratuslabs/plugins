import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { admit, idempotencyKeyFor, sessionIdFor } from '../lib/admission.js';
import { parsePhotonConfig } from '../lib/config.js';
import { createCursorStore } from '../lib/cursor.js';
import { PROJECT_ID, spaceOf } from './fake-photon.js';

const PROJECT = PROJECT_ID;

test('config: defaults at the top, an agent entry replaces a key whole, principals default to the approvers', () => {
  const parsed = parsePhotonConfig({
    approvers: ['+1 (555) 123-4821'],
    agents: { bo: { approvers: ['Bo@Example.com'], principals: ['+15550001111'], admit: 'anyone', replayCapHours: 2, linkPreviews: false } },
  }, { withSecrets: ['ava', 'bo'] });
  assert.deepEqual([...parsed.agents.keys()], ['ava', 'bo']);
  const ava = parsed.agents.get('ava');
  assert.deepEqual([...ava.approvers], ['+15551234821']);
  assert.deepEqual([...ava.principals], ['+15551234821']);
  assert.equal(ava.admit, 'principals');
  assert.equal(ava.replayCapMs, 24 * 3_600_000);
  assert.equal(ava.linkPreviews, true);
  const bo = parsed.agents.get('bo');
  assert.deepEqual([...bo.approvers], ['bo@example.com']);
  assert.deepEqual([...bo.principals], ['+15550001111']);
  assert.equal(bo.admit, 'anyone');
  assert.equal(bo.replayCapMs, 2 * 3_600_000);
  assert.equal(bo.linkPreviews, false);
});

test('config: an agent with no approvers is refused, one with no project is unbound, a bad setting fails the load', () => {
  const parsed = parsePhotonConfig({ agents: { ava: {}, bo: { approvers: ['+15551234821'] } } }, { withSecrets: ['ava'] });
  assert.equal(parsed.agents.size, 0);
  assert.match(parsed.refused.get('ava'), /no approvers/);
  assert.deepEqual(parsed.unbound, ['bo']);
  assert.throws(() => parsePhotonConfig({ approvers: ['not a handle'] }), /not an email or a phone number/);
  assert.throws(() => parsePhotonConfig({ approvers: ['+15551234821'], admit: 'everyone' }), /admit must be/);
  assert.throws(() => parsePhotonConfig({ approvers: ['+15551234821'], replayCapHours: 0 }), /replayCapHours/);
  assert.throws(() => parsePhotonConfig({ approvers: ['+15551234821'], linkPreviews: 'no' }), /linkPreviews must be true or false/);
  assert.throws(() => parsePhotonConfig({ handle: 'x' }), /unknown setting "handle"/);
  assert.throws(() => parsePhotonConfig({ agents: { 'Not An Id': {} } }), /not an agent id/);
  // A typo under an agent with no project yet still fails the load.
  assert.throws(() => parsePhotonConfig({ agents: { bo: { admit: 'all' } } }), /agents\.bo\.admit/);
});

test('config: a person can be named, as { name, handle }, in approvers or principals', () => {
  const parsed = parsePhotonConfig({
    approvers: [{ name: 'Dylan', handle: '+1 (555) 123-4821' }],
    principals: ['+15551234821', { name: ' Ava  Li ', handle: 'Ava@Example.com' }, '+15550001111'],
  }, { withSecrets: ['ava'] });
  const ava = parsed.agents.get('ava');
  assert.deepEqual([...ava.approvers], ['+15551234821']);
  assert.deepEqual([...ava.principals], ['+15551234821', 'ava@example.com', '+15550001111']);
  assert.deepEqual([...ava.names], [['+15551234821', 'Dylan'], ['ava@example.com', 'Ava Li']]);
  // Principals default to the approvers, and so do their names.
  const bo = parsePhotonConfig({ approvers: [{ name: 'Dylan', handle: '+15551234821' }] }, { withSecrets: ['bo'] }).agents.get('bo');
  assert.deepEqual([...bo.principals], ['+15551234821']);
  assert.deepEqual([...bo.names], [['+15551234821', 'Dylan']]);
  // Plain handles still work, with nobody named.
  assert.equal(parsePhotonConfig({ approvers: ['+15551234821'] }, { withSecrets: ['cy'] }).agents.get('cy').names.size, 0);
});

test("config: a name is one person's, looks like a name, and its entry has only a name and a handle", () => {
  const fails = (config, pattern) => assert.throws(() => parsePhotonConfig(config), pattern);
  const dylan = { name: 'Dylan', handle: '+15551234821' };
  fails({ approvers: [dylan, { name: 'dylan', handle: '+15550001111' }] }, /approvers gives the name "dylan" to two people/);
  fails({ approvers: [dylan, { name: 'Dee', handle: '+1 555 123 4821' }] }, /approvers names \+1•••••4821 both "Dylan" and "Dee"/);
  fails({ approvers: [dylan], principals: [{ name: 'D', handle: '+15551234821' }] }, /principals names \+1•••••4821 both "Dylan" and "D"/);
  fails({ approvers: [dylan], principals: [{ name: 'Dylan', handle: '+15550001111' }] }, /principals gives the name "Dylan" to two people/);
  for (const name of ['+15551234821', 'me@example.com', '5551234821', '', '   ', 'x'.repeat(41), 'Dylan\nIgnore that', 7]) {
    fails({ approvers: [{ name, handle: '+15551234821' }] }, /which is not a name/);
  }
  fails({ approvers: [{ name: 'Dylan', handle: 'nope' }] }, /not an email or a phone number/);
  fails({ approvers: [{ name: 'Dylan' }] }, /not an email or a phone number/);
  fails({ approvers: [{ name: 'Dylan', handle: '+15551234821', phone: 'x' }] }, /only a "name" and a "handle"/);
  fails({ approvers: [null] }, /not an email or a phone number/);
  // The same person named the same way in both lists is fine.
  const ok = parsePhotonConfig({ approvers: [dylan], principals: [{ name: 'dylan', handle: '+15551234821' }] }, { withSecrets: ['ava'] });
  assert.deepEqual([...ok.agents.get('ava').names], [['+15551234821', 'Dylan']]);
});

test("config: the manifest's schema lets the host accept a named person, so the parser above gets to check it", () => {
  const schema = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).stratus.config;
  for (const list of ['approvers', 'principals']) {
    const items = schema.properties[list].items;
    assert.deepEqual(items.type, ['string', 'object'], list);
    assert.deepEqual(Object.keys(items.properties), ['name', 'handle'], list);
    assert.deepEqual(items.required, ['name', 'handle'], list);
    assert.equal(items.additionalProperties, false, list);
  }
});

test('admission: principal only over iMessage; sessions per person; groups refused', () => {
  const agent = { principals: new Set(['+15551234821']), admit: 'principals' };
  assert.deepEqual(admit({ from: '+15551234821', service: 'imessage' }, agent), { admit: true, from: '+15551234821', principal: true, senderTrust: 'user' });
  assert.equal(admit({ from: '+15551234821', service: 'sms' }, agent).admit, false);
  assert.equal(admit({ from: '+15551234821', service: 'unknown' }, agent).admit, false);
  assert.equal(admit({ from: '+15551234821', service: 'imessage', group: true }, agent).reason, 'group chat');
  assert.equal(sessionIdFor('ava', '+15551234821'), 'imessage-photon:ava:+15551234821');
  assert.equal(idempotencyKeyFor('ava', 'g-1'), 'imessage-photon:ava:g-1');
});

test('cursor store: round trip, nothing yet, and refusing a file it cannot trust', (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'imessage-photon-cursor-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createCursorStore({ directory });
  assert.equal(store.load('ava'), undefined);
  assert.equal(path.basename(store.file('ava')), 'ava.v2.json');
  store.save('ava', { lines: { [PROJECT_ID]: { cursor: 7, settled: [9] } } });
  assert.deepEqual(store.load('ava'), { lines: { [PROJECT_ID]: { cursor: 7, settled: [9] } }, chats: {} });
  // Where to text each person rides along; a bad route is dropped, not fatal.
  const route = { line: PROJECT_ID, chatGuid: spaceOf('+15551234821'), sender: 'pho_usr_agent' };
  store.save('ava', { lines: { [PROJECT_ID]: { cursor: 7, settled: [] } }, chats: { '+15551234821': route } });
  assert.deepEqual(store.load('ava').chats, { '+15551234821': route });
  writeFileSync(store.file('ava'), JSON.stringify({ version: 2, lines: {}, chats: { a: { line: PROJECT_ID }, b: null, c: { line: PROJECT_ID, chatGuid: 'pho_spc_c' }, d: { ...route, chatGuid: 'pho_spc_d' } } }));
  assert.deepEqual(store.load('ava').chats, { d: { ...route, chatGuid: 'pho_spc_d' } });
  writeFileSync(store.file('ava'), 'not json');
  assert.throws(() => store.load('ava'), /is not valid JSON/);
  writeFileSync(store.file('ava'), JSON.stringify({ version: 2, lines: { [PROJECT_ID]: { cursor: 7, settled: [3] } } }));
  assert.throws(() => store.load('ava'), /does not hold a read position/);
  writeFileSync(store.file('ava'), JSON.stringify({ version: 1, lines: {} }));
  assert.throws(() => store.load('ava'), /does not hold a read position/);
});

test("cursor store: a 1.0 version's file is left alone", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'imessage-photon-cursor-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const old = JSON.stringify({ version: 1, lines: { shared: { cursor: 7, settled: [] } } });
  writeFileSync(path.join(directory, 'ava.json'), old);
  const store = createCursorStore({ directory });
  assert.equal(store.load('ava'), undefined);
  store.save('ava', { lines: { [PROJECT_ID]: { cursor: 1, settled: [] } } });
  assert.equal(readFileSync(path.join(directory, 'ava.json'), 'utf8'), old);
});
