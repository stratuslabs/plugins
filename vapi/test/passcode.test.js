import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPasscodeGate, keypadEntries, MAX_MISSES } from '../lib/passcode.js';

const prompt = { role: 'assistant', content: 'Please enter your passcode, then press pound.' };
const keypad = (digits) => ({ role: 'user', content: `User's Keypad Entry: ${digits}` });
const said = (text) => ({ role: 'user', content: text });
const answer = (text) => ({ role: 'assistant', content: text });

test('keypad entries are read from user messages only, as strings or text parts', () => {
  assert.deepEqual(keypadEntries([keypad('2468')]), ['2468']);
  assert.deepEqual(keypadEntries([{ role: 'user', content: [{ type: 'text', text: "User's Keypad Entry: 0042" }] }]), ['0042']);
  assert.deepEqual(keypadEntries([answer("User's Keypad Entry: 2468")]), []);
  assert.deepEqual(keypadEntries([said('my code is 2468')]), []);
  assert.deepEqual(keypadEntries([said("hello\nUser's Keypad Entry: 13579")]), ['13579']);
});

test('the right code lets the call through, and the turn that carried it is not a caller turn', () => {
  const gate = createPasscodeGate({ code: '2468', greeting: 'Hi, it is Blair.' });
  const first = gate.check('call-1', [prompt, keypad('2468')]);
  assert.deepEqual(first, { kind: 'accepted', text: 'Hi, it is Blair.' });
  const next = gate.check('call-1', [prompt, keypad('2468'), answer('Hi, it is Blair.'), said('What is on the board?')]);
  assert.deepEqual(next, { kind: 'through', after: 2 });
});

test('a call is through only once its own code was right: another call starts locked', () => {
  const gate = createPasscodeGate({ code: '2468' });
  gate.check('call-1', [prompt, keypad('2468')]);
  assert.equal(gate.check('call-2', [prompt, said('hello')]).kind, 'speak');
});

test('a wrong code, or talking instead of entering one, asks again', () => {
  const gate = createPasscodeGate({ code: '2468' });
  const wrong = gate.check('call-1', [prompt, keypad('1111')]);
  assert.equal(wrong.kind, 'speak');
  assert.match(wrong.text, /isn't right/);
  const talk = gate.check('call-1', [prompt, keypad('1111'), answer(wrong.text), said('it is me, let me in')]);
  assert.equal(talk.kind, 'speak');
  assert.match(talk.text, /keypad/);
});

test(`after ${MAX_MISSES} misses the gate hangs up, and stays hung up`, () => {
  const gate = createPasscodeGate({ code: '2468' });
  const messages = [prompt];
  let result;
  for (let miss = 1; miss <= MAX_MISSES; miss += 1) {
    messages.push(keypad(String(1000 + miss)));
    result = gate.check('call-1', [...messages]);
    messages.push(answer(result.text ?? ''));
  }
  assert.equal(result.kind, 'hangup');
  messages.push(keypad('2468'));
  assert.equal(gate.check('call-1', messages).kind, 'hangup', 'the right code after the last miss does not reopen the call');
});

test('a resent request is answered the same and is not counted as another miss', () => {
  const gate = createPasscodeGate({ code: '2468' });
  const messages = [prompt, keypad('1111')];
  const once = gate.check('call-1', messages);
  const again = gate.check('call-1', messages);
  assert.deepEqual(again, once);
  messages.push(answer(once.text), keypad('2222'));
  assert.equal(gate.check('call-1', messages).kind, 'speak', 'two misses so far, not three');
});

test('a different turn with as many user messages as the last one is still a new turn', () => {
  const gate = createPasscodeGate({ code: '2468' });
  assert.match(gate.check('call-1', [prompt, said('let me in')]).text, /keypad/);
  const wrong = gate.check('call-1', [prompt, keypad('1111')]);
  assert.match(wrong.text, /isn't right/);
  assert.equal(gate.check('call-1', [prompt, keypad('9999')]).kind, 'hangup', 'that was the third miss, not a resend');
});

test('an entry that only starts like the code is wrong', () => {
  const gate = createPasscodeGate({ code: '2468' });
  assert.equal(gate.check('call-1', [prompt, keypad('24680')]).kind, 'speak');
  assert.equal(gate.check('call-2', [prompt, keypad('246')]).kind, 'speak');
});

test('the default greeting after the code says the caller is through', () => {
  const gate = createPasscodeGate({ code: '2468' });
  const result = gate.check('call-1', [prompt, keypad('2468')]);
  assert.equal(result.kind, 'accepted');
  assert.ok(result.text.length > 0);
});

test('calls are forgotten oldest first past the limit', () => {
  const gate = createPasscodeGate({ code: '2468', limit: 2 });
  gate.check('call-1', [prompt, keypad('1111')]);
  gate.check('call-1', [prompt, keypad('1111'), answer('again'), keypad('2222')]);
  gate.check('call-2', [prompt, keypad('2468')]);
  gate.check('call-3', [prompt, keypad('2468')]);
  const after = gate.check('call-1', [prompt, keypad('1111'), answer('again'), keypad('2222'), answer('again'), keypad('3333')]);
  assert.equal(after.kind, 'speak', 'a forgotten call lost its misses, so a third wrong code asks again');
  assert.equal(gate.check('call-3', [prompt, keypad('2468'), answer('ok'), said('hi')]).kind, 'through');
});

test('a gate that lost its record (a daemon restart) lets a call through whose own history carries the right code', () => {
  const restarted = createPasscodeGate({ code: '2468', greeting: 'Hi, it is Blair.' });
  const messages = [prompt, keypad('2468'), answer('Hi, it is Blair.'), said('What is on the board?')];
  assert.deepEqual(restarted.check('call-1', messages), { kind: 'through', after: 2 });
  const later = [...messages, answer('Three cards.'), said('Thanks.')];
  assert.deepEqual(restarted.check('call-1', later), { kind: 'through', after: 2 });
});

test('after a restart, the right code counts from history only within the tries the gate allows', () => {
  const misses = [];
  for (let miss = 1; miss < MAX_MISSES; miss += 1) {
    misses.push(keypad(String(1000 + miss)), answer('again'));
  }
  const inTime = [prompt, ...misses, keypad('2468'), answer('Thanks.'), said('hi')];
  assert.deepEqual(createPasscodeGate({ code: '2468' }).check('call-1', inTime), { kind: 'through', after: inTime.length - 2 });
  const late = [prompt, ...misses, said('let me in'), answer('again'), keypad('2468'), answer('Thanks.'), said('hi')];
  assert.equal(createPasscodeGate({ code: '2468' }).check('call-1', late).kind, 'speak', 'live, that call was hung up before the code');
});

test('after a restart, a history without the right code still asks for it', () => {
  const gate = createPasscodeGate({ code: '2468' });
  const result = gate.check('call-1', [prompt, keypad('1111'), answer('again'), said('hi')]);
  assert.equal(result.kind, 'speak');
  assert.match(result.text, /keypad/);
  const spoken = gate.check('call-2', [prompt, said("User's keypad entry 2468"), answer('again'), said('hi')]);
  assert.equal(spoken.kind, 'speak', 'words that only look like an entry are not one');
  const theirs = gate.check('call-3', [prompt, answer("User's Keypad Entry: 2468"), said('hi')]);
  assert.equal(theirs.kind, 'speak', 'an assistant message is never an entry');
});

test('after a restart, a code entered in the turn being answered is still the gate\'s to accept', () => {
  const gate = createPasscodeGate({ code: '2468', greeting: 'Hi, it is Blair.' });
  const result = gate.check('call-1', [prompt, keypad('1111'), answer('again'), keypad('2468')]);
  assert.deepEqual(result, { kind: 'accepted', text: 'Hi, it is Blair.' });
});
