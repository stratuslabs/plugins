import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CODE_NOTE, createSpeakable, LINK } from '../lib/speakable.js';

/** Feeds `deltas` one by one, then flushes; returns every sentence emitted, in order. */
const speakAll = (deltas) => {
  const speech = createSpeakable();
  const out = [];
  for (const delta of deltas) {
    out.push(...speech.push(delta));
  }
  out.push(...speech.flush());
  return out;
};

const spoken = (deltas) => speakAll(deltas).join(' ');

test('plain sentences pass through, each as soon as it ends', () => {
  const speech = createSpeakable();
  assert.deepEqual(speech.push('Hello there. How'), ['Hello there.']);
  assert.deepEqual(speech.push(' are you? Fine'), ['How are you?']);
  assert.deepEqual(speech.flush(), ['Fine.']);
});

test('a sentence split across deltas comes out whole', () => {
  assert.deepEqual(speakAll(['It', "'s sun", 'ny today', '. ']), ["It's sunny today."]);
});

test('emphasis, inline code and strikethrough lose their marks', () => {
  assert.equal(spoken(['**Done**: I moved `card 12` to _Todo_ and ~~left~~ kept *one* open.']), 'Done: I moved card 12 to Todo and left kept one open.');
});

test('a link is said by its text, and a bare address as "a link"', () => {
  assert.equal(spoken(['See [the plan](https://example.com/plan). It is at https://example.com/x/y.']), `See the plan. It is at ${LINK}.`);
  assert.equal(spoken(['Open <https://example.com|the board> or <https://example.com>.']), `Open the board or ${LINK}.`);
});

test('list items and headings become sentences', () => {
  assert.equal(spoken(['## Today\n', '- first thing\n', '* second thing\n', '1. third thing\n', '10) fourth']), 'Today. first thing. second thing. third thing. fourth.');
});

test('a list marker split across deltas is still recognized', () => {
  assert.equal(spoken(['-', ' one\n', '1', '. two']), 'one. two.');
});

test('a code block is left out, said once as a note', () => {
  assert.equal(spoken(['Here:\n```js\nconst a = 1;\n', 'const b = 2;\n```\nThat is it.']), `Here: ${CODE_NOTE} That is it.`);
});

test('an unclosed code block at the end says the note and nothing of the code', () => {
  assert.equal(spoken(['Try this:\n```\nrm -rf /tmp/x']), `Try this: ${CODE_NOTE}`);
});

test('tables and rules are read as plain rows', () => {
  assert.equal(spoken(['| Card | State |\n|---|---|\n| card 12 | Done |\n---\nEnd.']), 'Card, State. card 12, Done. End.');
});

test('a sentence end inside an unfinished link does not split it', () => {
  assert.equal(spoken(['Read [the notes. All of them](https://example.com) now.']), 'Read the notes. All of them now.');
});

test('discard drops what was held and starts a fresh line', () => {
  const speech = createSpeakable();
  assert.deepEqual(speech.push('Half a sent'), []);
  speech.discard();
  assert.deepEqual(speech.push('- New start.\n'), ['New start.']);
});

test('blank text and blank lines say nothing', () => {
  assert.deepEqual(speakAll(['', '\n\n', '   ']), []);
});

test('a key like a card id or model name is said without its hyphen, so the voice never reads "minus"', () => {
  assert.equal(
    spoken(['I moved ABC-123 and `OPS-23` to Done. See [XYZ-12](https://example.com/c/XYZ-12).']),
    'I moved ABC 123 and OPS 23 to Done. See XYZ 12.',
  );
  assert.equal(spoken(['GPT-4, COVID-19 and SHA-256.']), 'GPT 4, COVID 19 and SHA 256.');
  assert.equal(spoken(['Moved ABC', '-1', '23 to Done.']), 'Moved ABC 123 to Done.');
});

test('other hyphens stay: dates, hyphenated words, number ranges and a single capital', () => {
  assert.equal(spoken(['On 2026-12-11 a well-known X-1 flew 3-4 times.']), 'On 2026-12-11 a well-known X-1 flew 3-4 times.');
});
