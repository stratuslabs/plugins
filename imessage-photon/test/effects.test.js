import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createPhotonAdapter } from '../lib/adapter.js';
import { parsePhotonConfig } from '../lib/config.js';
import { createEffectTool, MESSAGE_EFFECTS, TEXT_EFFECTS } from '../lib/effects.js';
import { createFakePhoton, fakeTokenFetch } from './fake-photon.js';

const PROJECT = '0b5c2a52-7a7e-4c1f-9b3e-2f1d6e8a9c10';
const APPROVER = '+15551234821';
const PRINCIPAL = 'ava@example.com';
const CONFETTI = 'com.apple.messages.effect.CKConfettiEffect';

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
  const dir = mkdtempSync(path.join(tmpdir(), 'imessage-photon-effects-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** A gateway whose turn runs `turn(input, gateway)` and says what it returns. */
const fakeGateway = (turn = () => '') => {
  const dispatched = [];
  const listeners = new Set();
  const gateway = {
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
      const text = await turn(input, gateway);
      const messages = [{ role: 'user', content: input.userMessage, idempotencyKey: input.idempotencyKey }];
      messages.push({ role: 'assistant', content: text });
      return { id: input.sessionId, status: 'completed', messages };
    },
  };
  return gateway;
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

const settledAll = async (adapter, photon) => {
  const head = photon.events.at(-1)?.sequence ?? 0;
  await waitFor(() => adapter.status().ava?.[0]?.cursor >= head);
};

const chatOf = (handle) => `any;-;${handle}`;

/** What the person saw: each text with what it went out with besides its words. */
const shown = (photon) => photon.sent.map(({ chat: _chat, clientMessageId: _id, ...rest }) => rest);

// Formatting and link previews.

test('an answer keeps its bold and italics, as iMessage formatting over the plain words', async (t) => {
  const { adapter, photon } = await setup(t, { gateway: fakeGateway(() => '**Done.** The *venue* is booked.') });
  photon.receive({ from: PRINCIPAL, text: 'is it booked?' });
  await waitFor(() => photon.sent.length === 1);
  await settledAll(adapter, photon);
  assert.deepEqual(shown(photon), [{
    text: 'Done. The venue is booked.',
    formatting: [{ type: 'bold', start: 0, length: 5 }, { type: 'italic', start: 10, length: 5 }],
  }]);
});

test('a text of the answer holding a link asks Messages for a preview, and only that text', async (t) => {
  const { adapter, photon } = await setup(t, { gateway: fakeGateway(() => 'Tickets: https://example.com/t/42\n\nSee you there.') });
  photon.receive({ from: PRINCIPAL, text: 'where are the tickets?' });
  await waitFor(() => photon.sent.length === 2);
  await settledAll(adapter, photon);
  assert.deepEqual(shown(photon), [
    { text: 'Tickets: https://example.com/t/42', enableLinkPreview: true },
    { text: 'See you there.' },
  ]);
});

test('linkPreviews: false sends the agent\'s links without a preview', async (t) => {
  const { adapter, photon } = await setup(t, {
    gateway: fakeGateway(() => 'Tickets: https://example.com/t/42'),
    config: { ...CONFIG, linkPreviews: false },
  });
  photon.receive({ from: PRINCIPAL, text: 'where are the tickets?' });
  await waitFor(() => photon.sent.length === 1);
  await settledAll(adapter, photon);
  assert.deepEqual(shown(photon), [{ text: 'Tickets: https://example.com/t/42' }]);
});

test('message.send keeps formatting and previews a link; an approval prompt quoting a link never previews it', async (t) => {
  const { adapter, photon, gateway } = await setup(t);
  const target = await adapter.resolveOutbound({ agentId: 'ava', to: PRINCIPAL });
  await target.post('**Reminder:** https://example.com/agenda');
  gateway.emit({
    type: 'tool.approval-requested',
    agentId: 'ava',
    requestId: 'r1',
    call: { toolName: 'web.fetch', input: { url: 'https://example.com/private?token=abc' } },
    risk: 'gated',
    metadata: { channel: 'imessage-photon', photonTo: PRINCIPAL },
  });
  await waitFor(() => photon.sent.length === 2);
  const [sent, prompt] = photon.sent;
  assert.equal(sent.text, 'Reminder: https://example.com/agenda');
  assert.deepEqual(sent.formatting, [{ type: 'bold', start: 0, length: 9 }]);
  assert.equal(sent.enableLinkPreview, true);
  assert.match(prompt.text, /example\.com\/private/);
  assert.equal(prompt.enableLinkPreview, undefined, 'an approval prompt is never previewed');
});

test('a formatted text Photon refuses goes again as an ordinary text, under the same id, and arrives once', async (t) => {
  const photon = createFakePhoton();
  photon.failSends((_chat, _text, options) => options.formatting !== undefined || options.enableLinkPreview !== undefined);
  const { adapter, logs } = await setup(t, { photon, gateway: fakeGateway(() => '**Booked:** https://example.com/b') });
  photon.receive({ from: PRINCIPAL, text: 'book it' });
  await waitFor(() => photon.sent.length === 1);
  await settledAll(adapter, photon);
  await pause(30);
  assert.deepEqual(shown(photon), [{ text: 'Booked: https://example.com/b' }]);
  assert.ok(logs.some((line) => line.includes('could not send a text with its formatting, effect or link preview')), logs.join('\n'));
});

test('a formatted text Photon took but never confirmed is not doubled by the ordinary one sent after it', async (t) => {
  const photon = createFakePhoton();
  let failed = false;
  photon.failSends((_chat, _text, options) => {
    if (!failed && options.formatting !== undefined) {
      failed = true;
      return 'after';
    }
    return false;
  });
  const { adapter } = await setup(t, { photon, gateway: fakeGateway(() => 'It is **on**.') });
  photon.receive({ from: PRINCIPAL, text: 'still on?' });
  await waitFor(() => photon.sent.length === 1);
  await settledAll(adapter, photon);
  await pause(30);
  assert.deepEqual(shown(photon), [{ text: 'It is on.', formatting: [{ type: 'bold', start: 6, length: 2 }] }]);
});

// imessage.effect.

/** A session for a tool call, as core hands it to the tool in the turn on `sessionId`. */
const sessionOf = (sessionId, metadata = { channel: 'imessage-photon', photonTo: PRINCIPAL, senderTrust: 'user' }) => ({
  id: sessionId,
  agent: { id: 'ava' },
  metadata,
  messages: [],
});

/**
 * A turn that says `before`, calls imessage.effect with `input` (as core
 * does: the response, then tool.called, then the tool runs), and answers
 * `answer`. What the call returned or threw is in `outcome`.
 */
const effectTurn = ({ getTool, input, before = 'One sec.', answer }) => {
  const outcome = {};
  const turn = async (call, gateway) => {
    const parts = [...(before ? [{ type: 'text', text: before }] : []), { type: 'tool-call', call: { id: 'c1', toolName: 'imessage.effect', input } }];
    gateway.emit({ type: 'provider.response', sessionId: call.sessionId, parts });
    gateway.emit({ type: 'tool.called', sessionId: call.sessionId, call: { id: 'c1', toolName: 'imessage.effect', input } });
    try {
      outcome.result = await getTool().execute(input, sessionOf(call.sessionId), { callId: 'c1' });
    } catch (error) {
      outcome.error = error;
    }
    return answer;
  };
  return { turn, outcome };
};

const effectSetup = async (t, { input, before, answer, photon } = {}) => {
  let tool;
  const { turn, outcome } = effectTurn({ getTool: () => tool, input, before, answer });
  const env = await setup(t, { gateway: fakeGateway(turn), ...(photon ? { photon } : {}) });
  tool = createEffectTool({ getAdapter: () => env.adapter });
  return { ...env, tool, outcome };
};

test('the effect names are Photon\'s, with Apple\'s ids', async () => {
  const sdk = await import('@photon-ai/advanced-imessage');
  assert.deepEqual(MESSAGE_EFFECTS, { ...sdk.MessageEffect });
  assert.deepEqual(TEXT_EFFECTS, Object.values(sdk.TextEffect));
});

test('imessage.effect puts confetti and a text effect on the next text, not the words said before the call, and on nothing after', async (t) => {
  const { adapter, photon, outcome } = await effectSetup(t, {
    input: { effect: 'confetti', textEffect: 'bloom', words: 'BIRTHDAY' },
    answer: 'Happy birthday, Ava!\n\nCake is at 7.',
  });
  photon.receive({ from: PRINCIPAL, text: 'it is my birthday' });
  await waitFor(() => photon.sent.length === 3);
  await settledAll(adapter, photon);
  assert.equal(outcome.error, undefined);
  assert.deepEqual(outcome.result, { effect: 'confetti', textEffect: 'bloom', words: 'BIRTHDAY', on: 'your next text here' });
  assert.deepEqual(shown(photon), [
    { text: 'One sec.' },
    { text: 'Happy birthday, Ava!', effect: CONFETTI, formatting: [{ type: 'effect', start: 6, length: 8, effect: 'bloom' }] },
    { text: 'Cake is at 7.' },
  ]);
});

test('words said before a later tool take the effect, and the answer after them doesn\'t', async (t) => {
  let tool;
  const gateway = fakeGateway(async (input, gw) => {
    const call = (id, toolName) => gw.emit({ type: 'tool.called', sessionId: input.sessionId, call: { id, toolName, input: {} } });
    call('c1', 'imessage.effect');
    await tool.execute({ effect: 'gentle' }, sessionOf(input.sessionId), { callId: 'c1' });
    gw.emit({ type: 'provider.response', sessionId: input.sessionId, parts: [{ type: 'text', text: 'Looking now.' }, { type: 'tool-call', call: { id: 'c2', toolName: 'web.fetch', input: {} } }] });
    call('c2', 'web.fetch');
    await waitFor(() => photon.sent.length === 1);
    return 'Found it.';
  });
  const { adapter, photon } = await setup(t, { gateway });
  tool = createEffectTool({ getAdapter: () => adapter });
  photon.receive({ from: PRINCIPAL, text: 'find it' });
  await waitFor(() => photon.sent.length === 2);
  await settledAll(adapter, photon);
  assert.deepEqual(shown(photon), [
    { text: 'Looking now.', effect: 'com.apple.MobileSMS.expressivesend.gentle' },
    { text: 'Found it.' },
  ]);
});

test('a text effect with no words, or words the text doesn\'t say, animates the whole text', async (t) => {
  const { adapter, photon } = await effectSetup(t, { input: { textEffect: 'shake', words: 'not in it' }, before: '', answer: 'Wow.' });
  photon.receive({ from: PRINCIPAL, text: 'guess what' });
  await waitFor(() => photon.sent.length === 1);
  await settledAll(adapter, photon);
  assert.deepEqual(shown(photon), [{ text: 'Wow.', formatting: [{ type: 'effect', start: 0, length: 4, effect: 'shake' }] }]);
});

test('an effect set by a turn that then says nothing is gone by the next turn', async (t) => {
  let tool;
  let calls = 0;
  const gateway = fakeGateway(async (input, gw) => {
    calls += 1;
    if (calls === 1) {
      gw.emit({ type: 'tool.called', sessionId: input.sessionId, call: { id: 'c1', toolName: 'imessage.effect', input: {} } });
      await tool.execute({ effect: 'slam' }, sessionOf(input.sessionId), { callId: 'c1' });
      return '';
    }
    return 'Morning.';
  });
  const { adapter, photon } = await setup(t, { gateway });
  tool = createEffectTool({ getAdapter: () => adapter });
  photon.receive({ from: PRINCIPAL, text: 'night' });
  await waitFor(() => gateway.dispatched.length === 1);
  await settledAll(adapter, photon);
  photon.receive({ from: PRINCIPAL, text: 'morning' });
  await waitFor(() => photon.sent.length === 1);
  await settledAll(adapter, photon);
  assert.deepEqual(shown(photon), [{ text: 'Morning.' }]);
});

test('a text with an effect Photon refuses still arrives, as an ordinary text', async (t) => {
  const photon = createFakePhoton();
  photon.failSends((_chat, _text, options) => options.effect !== undefined);
  const { adapter, logs } = await effectSetup(t, { photon, input: { effect: 'lasers' }, before: '', answer: 'Shipped.' });
  photon.receive({ from: PRINCIPAL, text: 'status?' });
  await waitFor(() => photon.sent.length === 1);
  await settledAll(adapter, photon);
  assert.deepEqual(shown(photon), [{ text: 'Shipped.' }]);
  assert.ok(logs.some((line) => line.includes('could not send a text with its formatting, effect or link preview')));
});

test('imessage.effect refuses outside a running iMessage answer, and checks what it is asked for', async (t) => {
  const { adapter } = await setup(t);
  const tool = createEffectTool({ getAdapter: () => adapter });
  const session = sessionOf(`imessage-photon:ava:${PRINCIPAL}`);
  await assert.rejects(tool.execute({ effect: 'confetti' }, session), /No answer of yours is going out in this iMessage conversation now/);
  await assert.rejects(
    tool.execute({ effect: 'confetti' }, sessionOf('slack:ava:C1', { channel: 'slack' })),
    /only in an iMessage conversation, and this one is on slack/,
  );
  await assert.rejects(tool.execute({}, session), /Name an effect, a textEffect, or both/);
  await assert.rejects(tool.execute({ effect: 'glitter' }, session), /effect has to be one of slam, loud/);
  await assert.rejects(tool.execute({ textEffect: 'spin' }, session), /textEffect has to be one of big, small/);
  await assert.rejects(tool.execute({ effect: 'heart', words: 'you' }, session), /name a textEffect too/);
  await assert.rejects(createEffectTool({ getAdapter: () => undefined }).execute({ effect: 'heart' }, session), /isn't running here/);
});
