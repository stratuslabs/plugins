import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bubblesOf, splitMessages, toPlainText } from '../lib/text.js';

test('markdown becomes text a phone shows as meant', () => {
  assert.equal(toPlainText('# Plan\n\n**Bold**, *italic*, _under_, ~~gone~~ and `code`.'), 'Plan\n\nBold, italic, under, gone and code.');
  assert.equal(toPlainText('See [the docs](https://example.com/a_b) or <https://x.dev>.'), 'See the docs (https://example.com/a_b) or https://x.dev.');
  assert.equal(toPlainText('[https://x.dev](https://x.dev)'), 'https://x.dev');
  assert.equal(toPlainText('* one\n+ two\n- three'), '- one\n- two\n- three');
  assert.equal(toPlainText('Run:\n```sh\nnpm test\n\nnpm run lint\n```\nDone.'), 'Run:\n    npm test\n\n    npm run lint\nDone.');
  assert.equal(toPlainText('a\n\n---\n\nb'), 'a\n\nb');
});

test('markdown conversion leaves words with underscores and math alone', () => {
  assert.equal(toPlainText('snake_case_name and 2*3*4'), 'snake_case_name and 2*3*4');
  assert.equal(toPlainText('file_name.txt'), 'file_name.txt');
});

test('splitMessages keeps short text whole and cuts long text at paragraphs, then lines, then words', () => {
  assert.deepEqual(splitMessages('hi'), ['hi']);
  assert.deepEqual(splitMessages(''), []);
  const paragraphs = `${'a'.repeat(60)}\n\n${'b'.repeat(60)}`;
  assert.deepEqual(splitMessages(paragraphs, 100), ['a'.repeat(60), 'b'.repeat(60)]);
  const lines = `${'a'.repeat(60)}\n${'b'.repeat(60)}`;
  assert.deepEqual(splitMessages(lines, 100), ['a'.repeat(60), 'b'.repeat(60)]);
  const words = `${'a'.repeat(60)} ${'b'.repeat(60)}`;
  assert.deepEqual(splitMessages(words, 100), ['a'.repeat(60), 'b'.repeat(60)]);
  assert.deepEqual(splitMessages('x'.repeat(250), 100).map((piece) => piece.length), [100, 100, 50]);
});

test('splitMessages never cuts an emoji in half', () => {
  const text = `${'x'.repeat(99)}👍🏽${'y'.repeat(10)}`;
  const pieces = splitMessages(text, 100);
  assert.ok(pieces.every((piece) => piece.length <= 100));
  assert.equal(pieces.join(''), text);
  assert.ok(!pieces.some((piece) => /[\ud800-\udbff]$/.test(piece)));
});

test('bubblesOf sends each paragraph as its own text, the way people text', () => {
  assert.deepEqual(bubblesOf('Sure, on it.\n\nThe build passed.\n\nWant me to merge it?'), ['Sure, on it.', 'The build passed.', 'Want me to merge it?']);
  assert.deepEqual(bubblesOf('One line\nand the next line'), ['One line\nand the next line']);
  assert.deepEqual(bubblesOf('**Done.**\n\n\n\nSee [the PR](https://x.dev/1).'), ['Done.', 'See the PR (https://x.dev/1).']);
  assert.deepEqual(bubblesOf(''), []);
  assert.deepEqual(bubblesOf('   \n\n---\n\n'), []);
});

test('bubblesOf keeps a list, a code block or a table in one text, with the line that introduces it', () => {
  const list = 'Three things:\n\n- milk\n\n- eggs\n  (a dozen)\n\n- bread\n\nThat is all.';
  assert.deepEqual(bubblesOf(list), ['Three things:\n\n- milk\n\n- eggs\n  (a dozen)\n\n- bread', 'That is all.']);
  const loose = '- eggs\n\n  the big ones, a dozen\n\n- bread\n\nThat is all.';
  assert.deepEqual(bubblesOf(loose), ['- eggs\n\n  the big ones, a dozen\n\n- bread', 'That is all.']);
  const numbered = 'Steps\n\n1. one\n\n2. two\n\nDone.';
  assert.deepEqual(bubblesOf(numbered), ['Steps', '1. one\n\n2. two', 'Done.']);
  const code = 'Run this:\n\n```sh\nnpm test\n\nnpm run lint\n```\n\nThen tell me.';
  assert.deepEqual(bubblesOf(code), ['Run this:\n\n    npm test\n\n    npm run lint', 'Then tell me.']);
  const table = 'Totals\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nok';
  assert.deepEqual(bubblesOf(table), ['Totals', '| a | b |\n| - | - |\n| 1 | 2 |', 'ok']);
  assert.deepEqual(bubblesOf('# Plan\n\nFirst we test.\n\nThen ship.'), ['Plan\n\nFirst we test.', 'Then ship.']);
});

test('bubblesOf caps the texts at six and joins the rest to the last one', () => {
  const text = Array.from({ length: 9 }, (_, index) => `p${index + 1}`).join('\n\n');
  assert.deepEqual(bubblesOf(text), ['p1', 'p2', 'p3', 'p4', 'p5', 'p6\n\np7\n\np8\n\np9']);
  assert.deepEqual(bubblesOf('a\n\nb\n\nc', { limit: 2 }), ['a', 'b\n\nc']);
});

test('bubblesOf still cuts a text over the length limit', () => {
  const long = `${'a'.repeat(60)} ${'b'.repeat(60)}`;
  assert.deepEqual(bubblesOf(`hi\n\n${long}`, { length: 100 }), ['hi', 'a'.repeat(60), 'b'.repeat(60)]);
});
