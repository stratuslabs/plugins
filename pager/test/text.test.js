import assert from 'node:assert/strict';
import test from 'node:test';
import { argumentsLine, approvalPrompt, outcomeFor } from '../lib/prompts.js';
import { clip, screenText, speakable, stripMarkdown, toAscii } from '../lib/text.js';

test('toAscii straightens quotes, makes dashes hyphens, spells the ellipsis, strips accents and drops emoji', () => {
  assert.equal(toAscii('“Café” — it’s ‘done’… 🎉'), '"Cafe" - it\'s \'done\'...');
  assert.equal(toAscii('Señor Øster, naïve façade, Straße, ﬁne'), 'Senor Oster, naive facade, Strasse, fine');
  assert.equal(toAscii('a\n\tb   c'), 'a b c');
  assert.equal(toAscii('only 👍🏽 emoji'), 'only emoji');
  assert.equal(toAscii('2 × 3 → 6, 20°'), '2 x 3 -> 6, 20 deg');
  assert.equal(toAscii(undefined), '');
  assert.match(toAscii('漢字 mixed'), /^[\x20-\x7e]*$/);
});

test('stripMarkdown keeps the words and drops the marks', () => {
  const reply = [
    '# Plan',
    '',
    '- **Send** the [quote](https://example.com/q) to _Acme_',
    '2. Call `Sam` at <https://cal.example|the calendar>',
    '> quoted',
    '---',
    '| Who | When |',
    '| --- | --- |',
    '| Sam | 10am |',
    '```',
    'npm test',
    '```',
  ].join('\n');
  assert.equal(stripMarkdown(reply), ['Plan', 'Send the quote to Acme', 'Call Sam at the calendar', 'quoted', 'Who, When', 'Sam, 10am', 'npm test'].join('\n'));
  assert.equal(stripMarkdown('snake_case_name stays'), 'snake_case_name stays');
});

test('speakable ends each line so a voice pauses, and keeps accents', () => {
  assert.equal(speakable('# Today\n- café at 9\n- **ship it**!'), 'Today. café at 9. ship it!');
});

test('screen text is at most 140 ASCII characters, cut at a sentence or word, with ... only when cut', () => {
  assert.equal(screenText('Short and done.'), 'Short and done.');
  const sentences = 'The quote for Acme went out at nine. Sam confirmed the call for ten tomorrow. I also moved the café review to Friday afternoon, after lunch with the team.';
  const shaped = screenText(sentences);
  assert.ok(shaped.length <= 140);
  assert.equal(shaped, 'The quote for Acme went out at nine. Sam confirmed the call for ten tomorrow...');
  const words = 'word '.repeat(60);
  const cut = screenText(words);
  assert.ok(cut.length <= 140);
  assert.ok(cut.endsWith('word...'));
  const unbroken = 'x'.repeat(300);
  assert.equal(screenText(unbroken), `${'x'.repeat(137)}...`);
  assert.equal(screenText('**Bold** and `code`'), 'Bold and code');
});

test('clip holds tiny limits too', () => {
  assert.equal(clip('Blair Whitfield-Montgomery', 12), 'Blair...');
  assert.equal(clip('abc', 2), '..');
});

test('approval prompts: a plain question, the argument that matters first, shownInFull only when nothing was cut or changed', () => {
  const send = approvalPrompt({ toolName: 'message.send', input: { destination: { channel: 'slack', to: 'C1' }, text: 'Quote is $1,520' } });
  assert.deepEqual(send, { title: 'Send a message?', detail: 'Quote is $1,520; destination: slack C1', approveLabel: 'Approve', denyLabel: 'Deny', shownInFull: true });
  assert.equal(approvalPrompt({ toolName: 'shell.run', input: { cwd: '/tmp', command: 'npm test' } }).detail, 'npm test; cwd: /tmp');
  assert.equal(approvalPrompt({ toolName: 'fs.move', input: { to: '/b', from: '/a' } }).detail, '/a; /b');
  assert.equal(approvalPrompt({ toolName: 'channel.invite', input: { channel: 'slack', conversation: 'C1', invite: ['U1', 'U2'] } }).detail, 'U1, U2; channel: slack; conversation: C1');
  const unknown = approvalPrompt({ toolName: 'mcp.linear.create_issue', input: { title: 'Bug' } });
  assert.equal(unknown.title, 'Use mcp.linear.create_issue?');
  assert.equal(unknown.detail, 'title: Bug');
  const delegated = approvalPrompt({ toolName: 'shell.run', input: { command: 'ls' }, askedBy: 'Scout' });
  assert.equal(delegated.title, 'Scout: Run a command?', 'the device shows the other agent, so the caller is named');
  const accented = approvalPrompt({ toolName: 'message.send', input: { text: 'Café' } });
  assert.equal(accented.detail, 'Cafe');
  assert.equal(accented.shownInFull, false, 'transliterated is not what the agent will send');
  assert.equal(approvalPrompt({ toolName: 'fs.write', input: { path: '/a', content: 'a\nb' } }).shownInFull, false);
  const long = approvalPrompt({ toolName: 'browser.act', input: { selector: '#submit', action: 'type', text: 'x'.repeat(200) }, origin: 'https://shop.example', askedBy: 'Blair Whitfield-Montgomery the Third' });
  assert.ok(long.title.length <= 40);
  assert.ok(long.detail.length <= 100);
  assert.ok(long.detail.startsWith('https://shop.example; type; #submit; text'), long.detail);
  assert.equal(long.shownInFull, false);
  assert.equal(argumentsLine({ n: 3, nested: { a: [1] } }), 'n: 3; nested: {"a":[1]}');
});

test('outcomes: approved or denied only for this device, expired when nobody answered, elsewhere otherwise', () => {
  assert.equal(outcomeFor({ reason: 'decided', answer: 'once', actor: 'pager:pager-1' }, 'pager:pager-1'), 'approved');
  assert.equal(outcomeFor({ reason: 'decided', answer: 'deny', actor: 'pager:pager-1' }, 'pager:pager-1'), 'denied');
  assert.equal(outcomeFor({ reason: 'decided', answer: 'once', actor: 'U123' }, 'pager:pager-1'), 'elsewhere');
  assert.equal(outcomeFor({ reason: 'timeout', answer: 'deny' }, 'pager:pager-1'), 'expired');
  assert.equal(outcomeFor({ reason: 'cancelled', answer: 'deny' }, 'pager:pager-1'), 'expired');
  assert.equal(outcomeFor({ reason: 'undeliverable', answer: 'deny' }, 'pager:pager-1'), 'elsewhere');
});
