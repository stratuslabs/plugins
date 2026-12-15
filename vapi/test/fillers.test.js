import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHECKING_MESSAGES, CHECKING_NOTES, CHECKING_SLACK, FILLER, LOOKING_UP, toolFiller } from '../lib/fillers.js';

const called = (toolName, input = {}) => ({ id: 'call-1', toolName, input });

test('a tool the agent starts is announced in a few words about what it starts', () => {
  assert.equal(toolFiller(called('memory.recall', { query: 'flight' })), CHECKING_NOTES);
  assert.equal(toolFiller(called('web.search', { query: 'weather' })), LOOKING_UP);
  assert.equal(toolFiller(called('web.fetch', { url: 'https://example.com' })), LOOKING_UP);
  assert.equal(toolFiller(called('message.read', { source: { channel: 'slack', to: 'C0123456789' } })), CHECKING_SLACK);
  assert.equal(toolFiller(called('message.read', { source: { channel: 'discord', to: '123' } })), CHECKING_MESSAGES, 'only a Slack read says Slack');
  assert.equal(toolFiller(called('message.read', {})), CHECKING_MESSAGES);
});

test('a tool that is not a lookup, or one it cannot tell, gets the plain filler', () => {
  for (const name of ['memory.remember', 'memory.forget', 'shell.run', 'fs.read', 'agent.delegate', 'websearch', 'memory']) {
    assert.equal(toolFiller(called(name)), FILLER, name);
  }
  assert.equal(toolFiller(undefined), FILLER);
  assert.equal(toolFiller({ id: 'call-1' }), FILLER);
});

test('hanging up gets no filler: the caller hears the goodbye, not a wait', () => {
  assert.equal(toolFiller(called('call.hangup', { goodbye: 'Bye.' })), undefined);
});

test('every filler is a short sentence of its own', () => {
  for (const phrase of [FILLER, CHECKING_NOTES, LOOKING_UP, CHECKING_SLACK, CHECKING_MESSAGES]) {
    assert.match(phrase, /^[A-Z][^.?!]{2,24}\.$/, phrase);
  }
  assert.equal(FILLER, 'Give me a sec.');
});
