import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bubblesOf, formattedTextsOf, hasLink, splitMessages, toPlainText } from '../lib/text.js';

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

test('code spans and web addresses keep every character; only the backticks go', () => {
  // Code binds tighter than emphasis, so nothing inside backticks is read as formatting.
  assert.equal(toPlainText('Call `__init__` first.'), 'Call __init__ first.');
  assert.equal(toPlainText('Match `*.jpg,*.png` only.'), 'Match *.jpg,*.png only.');
  assert.equal(toPlainText('Run `a **b** c`, `~~x~~` and `[a](b)`'), 'Run a **b** c, ~~x~~ and [a](b)');
  // An address is a different address with a character gone.
  assert.equal(toPlainText('Docs: https://example.com/__data__/page'), 'Docs: https://example.com/__data__/page');
  assert.equal(toPlainText('See [the docs](https://example.com/__data__/page).'), 'See the docs (https://example.com/__data__/page).');
  assert.equal(toPlainText('Sign in at <https://app.example.com/__/auth/*a*>'), 'Sign in at https://app.example.com/__/auth/*a*');
  assert.equal(toPlainText('# `__main__` and https://x.dev/~~a~~'), '__main__ and https://x.dev/~~a~~');
  // Emphasis around one still reads as emphasis, and punctuation after an address isn't part of it.
  assert.equal(toPlainText('**https://example.com/a**, _`b`_ and (see https://example.com/__c__).'), 'https://example.com/a, b and (see https://example.com/__c__).');
  assert.equal(toPlainText('https://en.wikipedia.org/wiki/Foo_(bar)_baz_ ok'), 'https://en.wikipedia.org/wiki/Foo_(bar)_baz_ ok');
  // A ) closing a ( in the address is part of it; one closing a ( before it is not.
  assert.equal(toPlainText('https://x.dev/(a__) and __b__, (**https://x.dev/c**)'), 'https://x.dev/(a__) and b, (https://x.dev/c)');
  // A link's destination is kept whole, and markers that close emphasis right after an address aren't part of it.
  assert.equal(toPlainText('[docs](https://x.dev/__data__) and __bold__, [a](https://x.dev/~~b~~) and ~~gone~~'), 'docs (https://x.dev/__data__) and bold, a (https://x.dev/~~b~~) and gone');
  assert.equal(toPlainText('<https://x.dev/__a__> and __b__, <https://x.dev/__c__>—__d__'), 'https://x.dev/__a__ and b, https://x.dev/__c__—d');
  // A written address is kept whole even past a character a bare one would end at.
  assert.equal(toPlainText('[wiki](https://ja.wikipedia.org/wiki/日本_(__a__)) or <https://ja.wikipedia.org/wiki/東京/__b__>'), 'wiki (https://ja.wikipedia.org/wiki/日本_(__a__)) or https://ja.wikipedia.org/wiki/東京/__b__');
  assert.equal(toPlainText('**https://example.com**—the docs, **see https://example.com/a**—or __https://app.example.com/__/auth__—ok'), 'https://example.com—the docs, see https://example.com/a—or https://app.example.com/__/auth—ok');
  // Markers paired inside an address stay in it, even before sentence punctuation.
  assert.equal(toPlainText('Docs: https://x.dev/__data__. Use __bold__ here, or https://x.dev/~~a~~ and ~~b~~.'), 'Docs: https://x.dev/__data__. Use bold here, or https://x.dev/~~a~~ and b.');
  // Of a run at an address's end, only as many markers as close one left open before it go; each closes once.
  assert.equal(toPlainText('__https://x.dev/a___ and _https://x.dev/__b___'), 'https://x.dev/a_ and https://x.dev/__b__');
  // An address glued to a word is part of it: an underscore between them is inside a word, not emphasis.
  assert.equal(toPlainText('Use _prefix_https://example.com, or _see_ https://x.dev and *a*https://x.dev'), 'Use _prefix_https://example.com, or see https://x.dev and *a*https://x.dev');
  // Code inside a link's address comes back whole too.
  assert.equal(toPlainText('[a](https://x.dev/`__b__`)'), 'a (https://x.dev/__b__)');
  // Code right after an address ends it; neither leaves a placeholder behind.
  assert.equal(toPlainText('https://x.dev/`__a__` and https://x.dev/b`*c*`d'), 'https://x.dev/__a__ and https://x.dev/b*c*d');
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

// Emphasis kept as Photon's formatting ranges.

const textsOf = (markdown, options) => formattedTextsOf(markdown, options).map((piece) => piece.text);

test('bold, italic and strikethrough come through as formatting ranges over the plain text', () => {
  assert.deepEqual(formattedTextsOf('**Bold**, *italic*, _under_, ~~gone~~ and `code`.'), [{
    text: 'Bold, italic, under, gone and code.',
    formatting: [
      { type: 'bold', start: 0, length: 4 },
      { type: 'italic', start: 6, length: 6 },
      { type: 'italic', start: 14, length: 5 },
      { type: 'strikethrough', start: 21, length: 4 },
    ],
  }]);
  assert.deepEqual(formattedTextsOf('***both*** and __also__'), [{
    text: 'both and also',
    formatting: [
      { type: 'bold', start: 0, length: 4 },
      { type: 'italic', start: 0, length: 4 },
      { type: 'bold', start: 9, length: 4 },
    ],
  }]);
  // A heading has no size in a text, so it goes bold.
  assert.deepEqual(formattedTextsOf('# Plan\n\nGo.'), [{ text: 'Plan\n\nGo.', formatting: [{ type: 'bold', start: 0, length: 4 }] }]);
  assert.deepEqual(formattedTextsOf('nothing to mark'), [{ text: 'nothing to mark', formatting: [] }]);
  // Bold inside a heading, which is bold already, keeps the whole heading bold.
  assert.deepEqual(formattedTextsOf('# Hello **world** rest', { bubbles: true }), [{
    text: 'Hello world rest',
    formatting: [{ type: 'bold', start: 0, length: 16 }],
  }]);
  // Ranges in the order they start, whichever closed first.
  assert.deepEqual(formattedTextsOf('*a **b** c*')[0].formatting, [
    { type: 'italic', start: 0, length: 5 },
    { type: 'bold', start: 2, length: 1 },
  ]);
});

test('nothing inside a code span or a web address is formatted, and emphasis around one formats it whole', () => {
  assert.deepEqual(formattedTextsOf('Call `__init__` first.'), [{ text: 'Call __init__ first.', formatting: [] }]);
  assert.deepEqual(formattedTextsOf('Docs: https://example.com/__data__/page'), [{ text: 'Docs: https://example.com/__data__/page', formatting: [] }]);
  assert.deepEqual(formattedTextsOf('**https://example.com/a** and *`x`*'), [{
    text: 'https://example.com/a and x',
    formatting: [{ type: 'bold', start: 0, length: 21 }, { type: 'italic', start: 26, length: 1 }],
  }]);
  assert.deepEqual(formattedTextsOf('**https://example.com**—the docs.'), [{
    text: 'https://example.com—the docs.',
    formatting: [{ type: 'bold', start: 0, length: 19 }],
  }]);
});

test('formatting offsets count UTF-16 code units, so emoji and other surrogate pairs before a range move it right', () => {
  // 👍🏽 is two surrogate pairs (4 units), 🎉 one (2), é one unit.
  const [piece] = formattedTextsOf('👍🏽 **ok** 🎉 *yes* é ~~𝒳~~');
  assert.equal(piece.text, '👍🏽 ok 🎉 yes é 𝒳');
  assert.deepEqual(piece.formatting, [
    { type: 'bold', start: 5, length: 2 },
    { type: 'italic', start: 11, length: 3 },
    { type: 'strikethrough', start: 17, length: 2 },
  ]);
  for (const range of piece.formatting) {
    assert.ok(!/^[\udc00-\udfff]/.test(piece.text.slice(range.start)), 'never starts inside a pair');
  }
  assert.equal(piece.text.slice(5, 7), 'ok');
  assert.equal(piece.text.slice(11, 14), 'yes');
  assert.equal(piece.text.slice(17, 19), '𝒳');
});

test('the texts are exactly the plain ones, formatted or not', () => {
  const samples = [
    '# Plan\n\n**Bold**, *italic*, _under_, ~~gone~~ and `code`.',
    'See [the docs](https://example.com/a_b) or <https://x.dev>.',
    '* one\n+ **two**\n- three',
    'Run:\n```sh\nnpm **test**\n\nnpm run lint\n```\nDone.',
    'snake_case_name and 2*3*4, 2 * 3 * 4, file_name.txt',
    '***x*** **a**_b_ *a*b* __a__b **unclosed and *also',
    '**a***b* and *a*__b__ and **a**_b_ and _a___b__',
    'Top\n\n#  \n\nEnd',
    'Intro:\n\n- a\n- b\n\nNext **para**.\n\n## Head\n\nLast *one*.',
    `${'**word** '.repeat(300)}end`,
    'Call `__init__`, see https://example.com/__data__/page and **https://x.dev/a**.',
  ];
  for (const sample of samples) {
    assert.deepEqual(textsOf(sample), splitMessages(toPlainText(sample)), sample.slice(0, 40));
    assert.deepEqual(textsOf(sample, { bubbles: true }), bubblesOf(sample), sample.slice(0, 40));
    assert.deepEqual(textsOf(sample, { bubbles: true, length: 100 }), bubblesOf(sample, { length: 100 }), sample.slice(0, 40));
  }
});

test('emphasis cut across two texts is formatted in each', () => {
  const pieces = formattedTextsOf(`**${'a'.repeat(60)} ${'b'.repeat(60)}**`, { bubbles: true, length: 100 });
  assert.deepEqual(pieces, [
    { text: 'a'.repeat(60), formatting: [{ type: 'bold', start: 0, length: 60 }] },
    { text: 'b'.repeat(60), formatting: [{ type: 'bold', start: 0, length: 60 }] },
  ]);
});

test('text that already holds the characters used to mark emphasis goes out plain, never garbled', () => {
  const sample = 'odd  char and **bold**';
  assert.deepEqual(formattedTextsOf(sample), [{ text: toPlainText(sample), formatting: [] }]);
});

test('a text says whether it holds a link to preview', () => {
  assert.equal(hasLink('see https://example.com/a'), true);
  assert.equal(hasLink('HTTP://x.dev'), true);
  assert.equal(hasLink('no link, just http:// alone'), false);
  assert.equal(hasLink('example.com'), false);
});
