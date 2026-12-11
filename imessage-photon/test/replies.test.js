import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createPhotonAdapter } from '../lib/adapter.js';
import { parsePhotonConfig } from '../lib/config.js';
import { messageOf } from '../lib/intake.js';
import { createFakePhoton, fakeTokenFetch, pngBytes } from './fake-photon.js';

const PROJECT = '0b5c2a52-7a7e-4c1f-9b3e-2f1d6e8a9c10';
const APPROVER = '+15551234821';
const PRINCIPAL = 'ava@example.com';
const OTHER = 'bea@example.com';

const pause = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (check, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    await pause();
  }
  assert.fail('timed out waiting');
};

const tempDir = (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'imessage-photon-replies-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/**
 * A gateway whose turn says `reply(input)`. Its session records the turn's
 * user message with the keys of the dispatches absorbed into it
 * (`absorbed(input)`), as core's does.
 */
const fakeGateway = (reply = () => '', { absorbed = () => [] } = {}) => {
  const dispatched = [];
  const listeners = new Set();
  return {
    dispatched,
    emit: (event) => {
      for (const listener of listeners) {
        listener(event);
      }
    },
    bus: { subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); } },
    agents: () => [{ id: 'ava', name: 'Ava' }],
    resolveApproval: () => true,
    dispatch: async (input) => {
      dispatched.push(input);
      const text = await reply(input);
      const keys = absorbed(input);
      const user = { role: 'user', content: input.userMessage, idempotencyKey: input.idempotencyKey, ...(keys.length > 0 ? { absorbedKeys: keys } : {}) };
      return { id: input.sessionId, status: 'completed', messages: [user, { role: 'assistant', content: text }] };
    },
  };
};

const CONFIG = { approvers: [APPROVER], principals: [APPROVER, PRINCIPAL] };

const setup = async (t, { photon = createFakePhoton(), gateway = fakeGateway(), config = CONFIG } = {}) => {
  const dir = tempDir(t);
  const logs = [];
  const adapter = createPhotonAdapter({
    config: parsePhotonConfig(config, { withSecrets: ['ava'] }),
    secrets: { ava: { projectId: PROJECT, projectSecret: 'shh-secret' } },
    stateDirectory: path.join(dir, 'state'),
    connect: async () => photon.client,
    fetch: fakeTokenFetch().fetch,
    log: (line) => logs.push(line),
    warn: (line) => logs.push(`WARN ${line}`),
    sendRetryMs: [1],
    startRetryMs: [5],
    retryMs: [5],
  });
  await adapter.start(gateway);
  t.after(() => adapter.stop());
  await waitFor(() => photon.liveCount() > 0 && adapter.status().ava?.[0]?.cursor !== undefined);
  return { adapter, photon, gateway, logs };
};

const chatOf = (handle) => `any;-;${handle}`;

const settledAll = async (adapter, photon) => {
  const head = photon.events.at(-1)?.sequence ?? 0;
  await waitFor(() => adapter.status().ava?.[0]?.cursor >= head);
};

// Inbound: a reply to a particular text says which.

test('messageOf: an inline reply names the text it answers, by either of Photon\'s fields, and never itself', () => {
  const base = {
    type: 'message.received',
    sequence: 4,
    chatGuid: 'any;-;+15551234821',
    occurredAt: new Date(1000),
    message: { guid: 'g', chatGuids: ['any;-;+15551234821'], isFromMe: false, content: { text: 'yes', attachments: [] }, sender: { address: '+15551234821', service: 'iMessage' }, dateCreated: new Date(1000) },
  };
  assert.equal(messageOf(base, 'l').replyTo, undefined);
  assert.equal(messageOf({ ...base, message: { ...base.message, replyTargetGuid: 'older' } }, 'l').replyTo, 'older');
  assert.equal(messageOf({ ...base, message: { ...base.message, threadOriginatorGuid: 'first' } }, 'l').replyTo, 'first');
  assert.equal(messageOf({ ...base, message: { ...base.message, replyTargetGuid: 'older', threadOriginatorGuid: 'first' } }, 'l').replyTo, 'older');
  assert.equal(messageOf({ ...base, message: { ...base.message, replyTargetGuid: 'g' } }, 'l').replyTo, undefined);
  assert.equal(messageOf({ ...base, message: { ...base.message, replyTargetGuid: '' } }, 'l').replyTo, undefined);
});

test('a reply to one of the agent\'s texts reaches the agent with that text quoted ahead of the words', async (t) => {
  const { photon, gateway } = await setup(t);
  const mine = photon.mine({ chat: chatOf(PRINCIPAL), text: 'Want me to book the 7pm table?' });
  photon.receive({ from: PRINCIPAL, text: 'yes', replyTo: mine });
  await waitFor(() => gateway.dispatched.length === 1);
  assert.equal(gateway.dispatched[0].userMessage, '[Replying to your text: "Want me to book the 7pm table?"]\nyes');
  assert.equal(gateway.dispatched[0].replyOptional, undefined);
});

test('a reply that Photon marks only by its thread works the same, and a long text is quoted short', async (t) => {
  const { photon, gateway } = await setup(t);
  const long = `${'word '.repeat(80)}end`;
  const mine = photon.mine({ chat: chatOf(PRINCIPAL), text: long });
  photon.receive({ from: PRINCIPAL, text: 'this one', threadOriginator: mine });
  await waitFor(() => gateway.dispatched.length === 1);
  const message = gateway.dispatched[0].userMessage;
  assert.match(message, /^\[Replying to your text: "word word/);
  assert.match(message, /…"\]\nthis one$/);
  assert.ok(message.length < 260, `quoted in full: ${message.length}`);
});

test('a reply to their own earlier text says so', async (t) => {
  const { photon, gateway } = await setup(t);
  const theirs = photon.theirsBefore({ from: PRINCIPAL, text: 'Can you find a flight to Denver?' });
  photon.receive({ from: PRINCIPAL, text: 'never mind this', replyTo: theirs });
  await waitFor(() => gateway.dispatched.length === 1);
  assert.equal(gateway.dispatched[0].userMessage, '[Replying to their own earlier text: "Can you find a flight to Denver?"]\nnever mind this');
});

test('a photo sent as a reply to a photo says which photo, with no empty line', async (t) => {
  const photon = createFakePhoton();
  const photo = photon.file('img-1', { bytes: pngBytes(4, 3), fileName: 'IMG_1.png', mimeType: 'image/png' });
  const { gateway } = await setup(t, { photon });
  const minePhoto = photon.mine({ chat: chatOf(PRINCIPAL), text: '' });
  photon.receive({ from: PRINCIPAL, text: '', attachments: [photo], replyTo: minePhoto });
  await waitFor(() => gateway.dispatched.length === 1);
  assert.equal(gateway.dispatched[0].userMessage, '[Replying to a photo or file you sent.]');
  assert.equal(gateway.dispatched[0].images.length, 1);
  const theirPhoto = photon.theirsBefore({ from: PRINCIPAL, text: '' });
  photon.receive({ from: PRINCIPAL, text: 'this one is better', replyTo: theirPhoto });
  await waitFor(() => gateway.dispatched.length === 2);
  assert.equal(gateway.dispatched[1].userMessage, '[Replying to a photo or file they sent earlier.]\nthis one is better');
});

test('a reply whose text Photon can\'t look up still reaches the agent, marked as a reply', async (t) => {
  const photon = createFakePhoton();
  photon.failGets(() => true);
  const { gateway, logs } = await setup(t, { photon });
  photon.receive({ from: PRINCIPAL, text: 'yes', replyTo: 'gone-1' });
  await waitFor(() => gateway.dispatched.length === 1);
  assert.equal(gateway.dispatched[0].userMessage, '[Replying to an earlier text that couldn\'t be looked up.]\nyes');
  assert.ok(logs.some((line) => line.includes('could not look up the text a reply was to')));
});

test('a reply naming a text from another chat quotes nothing from it', async (t) => {
  const { photon, gateway } = await setup(t);
  const elsewhere = photon.mine({ chat: chatOf(OTHER), text: 'Your test results are in.' });
  photon.receive({ from: PRINCIPAL, text: 'what?', replyTo: elsewhere });
  await waitFor(() => gateway.dispatched.length === 1);
  assert.equal(gateway.dispatched[0].userMessage, '[Replying to an earlier text that couldn\'t be looked up.]\nwhat?');
  assert.doesNotMatch(gateway.dispatched[0].userMessage, /test results/);
});

test('a reply and a text right behind it reach the agent in the order they were sent', async (t) => {
  const { adapter, photon, gateway } = await setup(t);
  const mine = photon.mine({ chat: chatOf(PRINCIPAL), text: 'Table for two?' });
  photon.receive({ from: PRINCIPAL, text: 'yes', replyTo: mine });
  photon.receive({ from: PRINCIPAL, text: 'and a high chair' });
  await settledAll(adapter, photon);
  assert.deepEqual(gateway.dispatched.map((input) => input.userMessage), ['[Replying to your text: "Table for two?"]\nyes', 'and a high chair']);
});

// Outbound: an answer to a text that isn't the newest is attached to it.

/**
 * A gateway where the first text's turn ends only once `release` is
 * called. A later text's turn runs after it, as core runs one turn at a
 * time on a session, and takes a moment.
 */
const heldGateway = (answers, options) => {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  let first = true;
  const gateway = fakeGateway(async (input) => {
    if (first) {
      first = false;
      await held;
    } else {
      await held;
      await pause(50);
    }
    return answers(input);
  }, options);
  return { gateway, release };
};

test('an answer to a text that a newer one came in behind goes out as a reply to it, its first bubble only', async (t) => {
  const { gateway, release } = heldGateway((input) => (input.userMessage === 'is the venue booked?' ? 'Yes, for 7.\n\nI sent the confirmation to your email.' : 'Noted.'));
  const { adapter, photon } = await setup(t, { gateway });
  const first = photon.receive({ from: PRINCIPAL, text: 'is the venue booked?' }).message.guid;
  await waitFor(() => gateway.dispatched.length === 1);
  photon.receive({ from: PRINCIPAL, text: 'also bring the slides' });
  await pause(30);
  release();
  await settledAll(adapter, photon);
  await waitFor(() => photon.sent.length === 3);
  assert.deepEqual(photon.sent.map((entry) => [entry.text, entry.replyTo]), [
    ['Yes, for 7.', first],
    ['I sent the confirmation to your email.', undefined],
    ['Noted.', undefined],
  ]);
});

test('an answer to the newest text goes out as an ordinary text', async (t) => {
  const { adapter, photon } = await setup(t, { gateway: fakeGateway(() => 'Sure.') });
  photon.receive({ from: PRINCIPAL, text: 'one' });
  await settledAll(adapter, photon);
  photon.receive({ from: PRINCIPAL, text: 'two' });
  await settledAll(adapter, photon);
  await waitFor(() => photon.sent.length === 2);
  assert.ok(photon.sent.every((entry) => entry.replyTo === undefined), JSON.stringify(photon.sent));
});

test('on a host that keeps no keys in the session, an answer to the newest text is still an ordinary text', async (t) => {
  const gateway = fakeGateway(() => 'Sure.');
  const dispatch = gateway.dispatch;
  gateway.dispatch = async (input) => {
    const session = await dispatch(input);
    return { ...session, messages: session.messages.map(({ idempotencyKey, ...message }) => message) };
  };
  const { adapter, photon } = await setup(t, { gateway });
  photon.receive({ from: PRINCIPAL, text: 'one' });
  await settledAll(adapter, photon);
  await waitFor(() => photon.sent.length === 1);
  assert.equal(photon.sent[0].replyTo, undefined);
});

test('an answer whose turn took in the newer text too is not attached to either', async (t) => {
  let firstKey;
  const absorbed = [];
  const { gateway, release } = heldGateway(() => 'Booked, and I will bring the slides.', {
    absorbed: (input) => (input.idempotencyKey === firstKey ? absorbed : []),
  });
  // The newer text joins the running turn, as core steers it in: its
  // caller is told so when that turn ends, and posts nothing.
  const dispatch = gateway.dispatch;
  let firstTurn;
  gateway.dispatch = (input) => {
    if (firstKey === undefined) {
      firstKey = input.idempotencyKey;
      firstTurn = dispatch(input);
      return firstTurn;
    }
    absorbed.push(input.idempotencyKey);
    gateway.dispatched.push(input);
    return firstTurn.then((session) => {
      input.onAbsorbed?.();
      return session;
    });
  };
  const { photon } = await setup(t, { gateway });
  photon.receive({ from: PRINCIPAL, text: 'is the venue booked?' });
  await waitFor(() => gateway.dispatched.length === 1);
  photon.receive({ from: PRINCIPAL, text: 'also bring the slides' });
  await waitFor(() => gateway.dispatched.length === 2);
  release();
  await waitFor(() => photon.sent.length === 1);
  await pause(30);
  assert.equal(photon.sent[0].text, 'Booked, and I will bring the slides.');
  assert.equal(photon.sent[0].replyTo, undefined);
});

test('words said before a tool, while a newer text waits, go out as a reply to the text they answer', async (t) => {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  let gateway;
  let photon;
  gateway = fakeGateway(async (input) => {
    if (input.userMessage !== 'what is the weather in Denver?') {
      // Runs after the first turn, as core runs one at a time.
      await held;
      await pause(50);
      return 'Got it.';
    }
    await waitFor(() => photon.events.length === 2);
    await pause(30);
    gateway.emit({
      type: 'provider.response',
      sessionId: input.sessionId,
      parts: [{ type: 'text', text: 'Checking the forecast.' }, { type: 'tool-call', call: { id: 'c1', toolName: 'web.fetch', input: {} } }],
    });
    gateway.emit({ type: 'tool.called', sessionId: input.sessionId, call: { id: 'c1', toolName: 'web.fetch', input: {} } });
    await held;
    return 'Sunny, 60F.';
  });
  photon = createFakePhoton();
  const { adapter } = await setup(t, { gateway, photon });
  const first = photon.receive({ from: PRINCIPAL, text: 'what is the weather in Denver?' }).message.guid;
  await waitFor(() => gateway.dispatched.length === 1);
  photon.receive({ from: PRINCIPAL, text: 'thanks in advance' });
  await waitFor(() => photon.sent.length === 1);
  release();
  await settledAll(adapter, photon);
  await waitFor(() => photon.sent.length === 3);
  assert.deepEqual(photon.sent.map((entry) => [entry.text, entry.replyTo]), [
    ['Checking the forecast.', first],
    ['Sunny, 60F.', undefined],
    ['Got it.', undefined],
  ]);
});

test('texts that queued behind a turn and were answered together go out unattached, words before a tool included', async (t) => {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const keys = [];
  let merged;
  let gateway;
  gateway = fakeGateway(async (input) => {
    if (input.userMessage === 'book dinner for friday') {
      await held;
      return 'Booked.';
    }
    // The two texts that queued run as one turn, the newer one merged in.
    await held;
    await pause(50);
    gateway.emit({
      type: 'provider.response',
      sessionId: input.sessionId,
      parts: [{ type: 'text', text: 'Checking both.' }, { type: 'tool-call', call: { id: 'c1', toolName: 'web.fetch', input: {} } }],
    });
    gateway.emit({ type: 'tool.called', sessionId: input.sessionId, call: { id: 'c1', toolName: 'web.fetch', input: {} } });
    await pause(30);
    return 'Both done.';
  }, { absorbed: (input) => (input.idempotencyKey === keys[1] ? [keys[2]] : []) });
  const dispatch = gateway.dispatch;
  gateway.dispatch = (input) => {
    keys.push(input.idempotencyKey);
    if (keys.length === 3) {
      gateway.dispatched.push(input);
      return merged.then((session) => {
        input.onAbsorbed?.();
        return session;
      });
    }
    const turn = dispatch(input);
    if (keys.length === 2) {
      merged = turn;
    }
    return turn;
  };
  const { adapter, photon } = await setup(t, { gateway });
  const first = photon.receive({ from: PRINCIPAL, text: 'book dinner for friday' }).message.guid;
  await waitFor(() => gateway.dispatched.length === 1);
  photon.receive({ from: PRINCIPAL, text: 'and a cab there' });
  photon.receive({ from: PRINCIPAL, text: 'and back' });
  await waitFor(() => gateway.dispatched.length === 3);
  release();
  await settledAll(adapter, photon);
  await waitFor(() => photon.sent.length === 3);
  assert.deepEqual(photon.sent.map((entry) => [entry.text, entry.replyTo]), [
    ['Booked.', first],
    ['Checking both.', undefined],
    ['Both done.', undefined],
  ]);
});

test('words said after a tool step go out unattached, since the newer text may have joined the turn there', async (t) => {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  let gateway;
  let photon;
  gateway = fakeGateway(async (input) => {
    if (input.userMessage !== 'plan my Saturday') {
      await held;
      await pause(50);
      return 'Got it.';
    }
    // A tool with no words before it; the newer text comes in while it runs.
    gateway.emit({ type: 'provider.response', sessionId: input.sessionId, parts: [{ type: 'tool-call', call: { id: 'c1', toolName: 'calendar.list', input: {} } }] });
    gateway.emit({ type: 'tool.called', sessionId: input.sessionId, call: { id: 'c1', toolName: 'calendar.list', input: {} } });
    await waitFor(() => photon.events.length === 2);
    await pause(30);
    gateway.emit({
      type: 'provider.response',
      sessionId: input.sessionId,
      parts: [{ type: 'text', text: 'Looking at the weather too.' }, { type: 'tool-call', call: { id: 'c2', toolName: 'web.fetch', input: {} } }],
    });
    gateway.emit({ type: 'tool.called', sessionId: input.sessionId, call: { id: 'c2', toolName: 'web.fetch', input: {} } });
    await held;
    return 'Hike in the morning, lunch at noon.';
  });
  photon = createFakePhoton();
  const { adapter } = await setup(t, { gateway, photon });
  photon.receive({ from: PRINCIPAL, text: 'plan my Saturday' });
  await waitFor(() => gateway.dispatched.length === 1);
  photon.receive({ from: PRINCIPAL, text: 'and keep it outdoors' });
  await waitFor(() => photon.sent.length === 1);
  release();
  await settledAll(adapter, photon);
  await waitFor(() => photon.sent.length === 3);
  assert.deepEqual(photon.sent.map((entry) => [entry.text, entry.replyTo]), [
    ['Looking at the weather too.', undefined],
    ['Hike in the morning, lunch at noon.', undefined],
    ['Got it.', undefined],
  ]);
});

test('a reply that Photon refuses goes out as an ordinary text instead, once', async (t) => {
  const photon = createFakePhoton();
  photon.failSends((chat, text, options) => options.replyTo !== undefined);
  const { gateway, release } = heldGateway((input) => (input.userMessage === 'first' ? 'Answer to first.' : 'Answer to second.'));
  const { adapter, logs } = await setup(t, { gateway, photon });
  photon.receive({ from: PRINCIPAL, text: 'first' });
  await waitFor(() => gateway.dispatched.length === 1);
  photon.receive({ from: PRINCIPAL, text: 'second' });
  await pause(30);
  release();
  await settledAll(adapter, photon);
  await waitFor(() => photon.sent.length === 2);
  assert.deepEqual(photon.sent.map((entry) => [entry.text, entry.replyTo]), [
    ['Answer to first.', undefined],
    ['Answer to second.', undefined],
  ]);
  assert.ok(logs.some((line) => line.includes('as an ordinary text')), logs.join('\n'));
});

test('a text over SMS is never answered as a reply: Photon can\'t thread one', async (t) => {
  const { gateway, release } = heldGateway((input) => (input.userMessage === 'first' ? 'Answer to first.' : 'Answer to second.'));
  const { adapter, photon } = await setup(t, { gateway, config: { ...CONFIG, admit: 'anyone' } });
  photon.receive({ from: '+15550007777', service: 'SMS', text: 'first' });
  await waitFor(() => gateway.dispatched.length === 1);
  photon.receive({ from: '+15550007777', service: 'SMS', text: 'second' });
  await pause(30);
  release();
  await settledAll(adapter, photon);
  await waitFor(() => photon.sent.length === 2);
  assert.ok(photon.sent.every((entry) => entry.replyTo === undefined), JSON.stringify(photon.sent));
});
