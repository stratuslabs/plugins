import assert from 'node:assert/strict';
import { mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPlugin } from '../index.js';
import { connectBot } from '../lib/gateway.js';
import { png } from './png.js';
import { BOT, fakeDiscord } from './fake-discord.js';

const until = async (check, what) => {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
};

const OWNER = '222222222222222222';
const STRANGER = '222222222222222223';
const GUILD = '333333333333333333';
const CHANNEL = '444444444444444444';
const DM = '777777777777777777';
const TOKEN = 'bot-token-ava';

/**
 * Enough of the Stratus gateway for an adapter: a bus, the roster and a
 * dispatch the test answers. `turns` holds each dispatch with `emit` (a bus
 * event for its session, while it is the running turn) and `finish(reply)`.
 */
const fakeGateway = (agents = ['ava']) => {
  const listeners = new Set();
  const turns = [];
  let active;
  const bus = {
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit(event) {
      for (const fn of listeners) fn(event);
    },
  };
  return {
    bus,
    turns,
    listeners,
    agents: () => agents.map((id) => ({ id })),
    activeTurnId: () => active,
    dispatch(input) {
      return new Promise((resolve, reject) => {
        const turn = {
          input,
          start() {
            active = input.turnId;
            bus.emit({ type: 'session.updated', sessionId: input.sessionId, status: 'running' });
          },
          emit: (event) => bus.emit({ sessionId: input.sessionId, ...event }),
          // `fields` go on the reply: a silent one's `reaction`, say.
          finish(reply, fields = {}) {
            active = undefined;
            turn.settled = true;
            resolve({
              id: input.sessionId,
              status: 'completed',
              messages: [
                { role: 'user', content: input.userMessage, idempotencyKey: input.idempotencyKey },
                { role: 'assistant', content: reply, ...fields },
              ],
            });
          },
          /** Resolve with this session as it stands: a repeat's, say. */
          finishWith(session) {
            active = undefined;
            turn.settled = true;
            resolve(session);
          },
          reject(error) {
            active = undefined;
            turn.settled = true;
            reject(error);
          },
        };
        turns.push(turn);
      });
    },
    resolutions: [],
    pending: new Set(),
    resolveApproval(input) {
      this.resolutions.push(input);
      if (!this.pending.has(input.requestId)) {
        return false;
      }
      this.pending.delete(input.requestId);
      bus.emit({ type: 'tool.approval-resolved', sessionId: 'any', requestId: input.requestId, answer: input.answer, reason: input.reason ?? 'decided', ...(input.actor ? { actor: input.actor } : {}) });
      return true;
    },
    aborts: [],
    abortTurns(sessionId, reason) {
      this.aborts.push({ sessionId, reason });
      return turns.filter((turn) => turn.input.sessionId === sessionId && !turn.settled).length;
    },
    /** Park a gated call the way the gateway does, and say so on the bus. */
    ask(fields) {
      this.pending.add(fields.requestId);
      bus.emit({ type: 'tool.approval-requested', agentId: 'ava', risk: 'gated', call: { id: 'c1', toolName: 'shell.run', input: { command: 'ls' } }, ...fields });
    },
  };
};

const config = {
  agents: {
    ava: { allowFrom: [OWNER], approvers: [OWNER], guilds: { [GUILD]: {} } },
  },
};

const setUp = async (t, { pluginConfig = config, secrets = { ava: { botToken: TOKEN } }, refuse, options = {}, warns = [] } = {}) => {
  const discord = await fakeDiscord(refuse ? { closeOnIdentify: refuse } : {});
  const registered = [];
  const plugin = createPlugin(pluginConfig, { api: discord.api, cdnHosts: [discord.cdn], drainTimeoutMs: 200, ...options });
  await plugin.setup({
    bus: undefined,
    tools: undefined,
    log: () => {},
    warn: (line) => warns.push(line),
    channels: {
      transportSecrets: async (kind) => {
        assert.equal(kind, 'discord');
        return secrets;
      },
      register: (contribution) => registered.push(contribution),
    },
  });
  const gateway = fakeGateway();
  t.after(async () => {
    for (const { adapter } of registered) await adapter.stop();
    await discord.close();
  });
  return { discord, registered, gateway };
};

const message = (fields) => ({
  id: '600000000000000001', content: 'hello', author: { id: OWNER, username: 'dylan', global_name: 'Dylan' },
  mentions: [], mention_roles: [], mention_everyone: false, ...fields,
});

test('the manifest declares the discord channel and the package exports the entry point', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(pkg.stratus.contributes.channels, [{ name: 'discord' }]);
  assert.equal(pkg.exports, './index.js');
  assert.equal(pkg.stratus.pluginVersion, 1);
});

test('a stored token with no approvers anywhere fails the load, naming the agent', async () => {
  const plugin = createPlugin({ agents: { ava: config.agents.ava } });
  const registered = [];
  await assert.rejects(plugin.setup({
    channels: {
      transportSecrets: async () => ({ ava: { botToken: TOKEN }, cy: { botToken: 'other' } }),
      register: (contribution) => registered.push(contribution),
    },
  }), /cy has no approvers/);
  assert.equal(registered.length, 0, 'nothing half-registered');
});

test('setup registers one discord adapter for the agents that have a token, under the defaults', async (t) => {
  const { registered } = await setUp(t, {
    pluginConfig: { approvers: [OWNER], agents: { ava: config.agents.ava, bo: { allowFrom: [OWNER] } } },
    secrets: { ava: { botToken: TOKEN }, cy: { botToken: 'other' } },
  });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].adapter.name, 'discord');
  assert.deepEqual(registered[0].agents.sort(), ['ava', 'cy'], 'bo has no token; cy is covered by the defaults');
});

test('a host without a channel handle is refused at setup, saying why', async () => {
  await assert.rejects(createPlugin(config).setup({ log() {} }), /PluginContext\.channels/);
});

test('a DM from an allowed user becomes a turn, streams into the DM and ends with the reply', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  const adapter = registered[0].adapter;
  await adapter.start(gateway);
  discord.dispatch('MESSAGE_CREATE', message({ channel_id: DM }));
  await until(() => gateway.turns.length === 1, 'a dispatch');
  const [turn] = gateway.turns;
  assert.equal(turn.input.sessionId, `discord:ava:@dm:${DM}`);
  assert.equal(turn.input.agentId, 'ava');
  assert.equal(turn.input.userMessage, 'hello', 'a DM is not prefixed with a name');
  assert.equal(turn.input.idempotencyKey, 'discord:600000000000000001');
  assert.equal(turn.input.metadata.channel, 'discord');
  assert.equal(turn.input.metadata.senderTrust, 'user');
  assert.deepEqual(turn.input.metadata.conversation, { kind: 'direct', with: 'Dylan' });
  assert.equal(turn.input.metadata.discordChannel, DM);
  assert.ok(!JSON.stringify(turn.input).includes(TOKEN), 'the bot token never reaches the turn');

  turn.start();
  await until(() => discord.state.typing.length >= 1, 'typing');
  turn.emit({ type: 'provider.delta', delta: { type: 'text', text: 'Hi' } });
  await until(() => discord.state.posts.length === 1, 'the first words');
  assert.equal(discord.state.posts[0].channelId, DM);
  assert.equal(discord.state.posts[0].body.content, 'Hi');
  assert.equal(discord.state.posts[0].authorization, `Bot ${TOKEN}`);
  turn.emit({ type: 'provider.delta', delta: { type: 'text', text: ' there' } });
  turn.finish('Hi there, Dylan.');
  await until(() => discord.state.patches.some((patch) => patch.body.content === 'Hi there, Dylan.'), 'the final edit');
  assert.equal(discord.state.posts.length, 1, 'the reply edits the streamed message, not a second one');
});

test('a mention in a guild channel opens a thread on it and answers there, naming who spoke', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  discord.dispatch('MESSAGE_CREATE', message({
    id: '600000000000000002', guild_id: GUILD, channel_id: CHANNEL, content: `<@${BOT}> what's up?`,
    author: { id: STRANGER, username: 'sam' }, mentions: [{ id: BOT }],
  }));
  await until(() => gateway.turns.length === 1, 'a dispatch');
  const [turn] = gateway.turns;
  assert.equal(turn.input.sessionId, `discord:ava:${GUILD}:${CHANNEL}:600000000000000002`);
  assert.equal(turn.input.userMessage, "sam: what's up?", 'the bot mention is dropped and the speaker named');
  assert.equal(turn.input.metadata.senderTrust, 'unknown', 'not a principal');
  assert.equal(turn.input.metadata.conversation, undefined, 'a guild channel is not described as public or private without knowing');
  assert.equal(discord.state.threads.length, 1);
  assert.equal(discord.state.threads[0].messageId, '600000000000000002');
  const thread = discord.state.threads[0].id;
  assert.equal(turn.input.metadata.discordChannel, thread);
  turn.start();
  turn.finish('Not much.');
  await until(() => discord.state.posts.length === 1, 'the reply');
  assert.equal(discord.state.posts[0].channelId, thread);
  assert.deepEqual(discord.state.posts[0].body.allowed_mentions, { parse: [], replied_user: false });
});

test('a message whose thread already exists is answered in that thread', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  // Opened by an earlier run that stopped before answering, or by someone else.
  discord.state.channels['600000000000000003'] = { id: '600000000000000003', type: 11, parent_id: CHANNEL };
  discord.dispatch('MESSAGE_CREATE', message({
    id: '600000000000000003', guild_id: GUILD, channel_id: CHANNEL, content: `<@${BOT}> again?`, mentions: [{ id: BOT }],
  }));
  await until(() => gateway.turns.length === 1, 'a dispatch');
  const [turn] = gateway.turns;
  assert.equal(turn.input.metadata.discordChannel, '600000000000000003');
  turn.start();
  turn.finish('Yes.');
  await until(() => discord.state.posts.length === 1, 'the reply');
  assert.equal(discord.state.posts[0].channelId, '600000000000000003', 'in the thread, not the channel');
  assert.equal(discord.state.posts[0].body.message_reference, undefined);
});

test('in the thread a mention opened, a reply with no mention continues it; one aimed at someone else does not', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  discord.dispatch('MESSAGE_CREATE', message({
    id: '600000000000000010', guild_id: GUILD, channel_id: CHANNEL, content: `<@${BOT}> start`, mentions: [{ id: BOT }],
  }));
  await until(() => gateway.turns.length === 1, 'the first dispatch');
  gateway.turns[0].start();
  gateway.turns[0].finish('Started.');
  await until(() => discord.state.posts.length === 1, 'the first reply');
  const thread = discord.state.threads[0].id;
  // Discord doesn't name a thread's parent on its messages; this fake sends no THREAD_CREATE either.
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000011', guild_id: GUILD, channel_id: thread, content: 'for sam', mentions: [{ id: STRANGER }] }));
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000012', guild_id: GUILD, channel_id: thread, content: 'and then?' }));
  await until(() => gateway.turns.length === 2, 'the follow-up dispatched');
  assert.equal(gateway.turns[1].input.sessionId, gateway.turns[0].input.sessionId, 'the same conversation');
  assert.equal(gateway.turns[1].input.userMessage, 'Dylan: and then?');
  assert.equal(gateway.turns[1].input.metadata.discordChannel, thread);
});

test('a thread the agent has not answered in still needs a mention, and needs none once it has', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  const thread = '600000000000000020';
  discord.dispatch('THREAD_CREATE', { id: thread, type: 11, guild_id: GUILD, parent_id: CHANNEL, owner_id: OWNER });
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000021', guild_id: GUILD, channel_id: thread, content: 'just us here' }));
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000022', guild_id: GUILD, channel_id: thread, content: `<@${BOT}> now you`, mentions: [{ id: BOT }] }));
  await until(() => gateway.turns.length === 1, 'the mention dispatched');
  assert.equal(gateway.turns[0].input.userMessage, 'Dylan: now you');
  gateway.turns[0].start();
  gateway.turns[0].finish('Here.');
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000023', guild_id: GUILD, channel_id: thread, content: 'and this' }));
  await until(() => gateway.turns.length === 2, 'the follow-up dispatched');
  assert.equal(gateway.turns[1].input.userMessage, 'Dylan: and this');
});

test('with no permission to open a thread, the answer replies under the message in the channel', async (t) => {
  const warns = [];
  const { discord, registered, gateway } = await setUp(t, { warns });
  await registered[0].adapter.start(gateway);
  discord.state.refuseThreads = true;
  discord.dispatch('MESSAGE_CREATE', message({
    id: '600000000000000004', guild_id: GUILD, channel_id: CHANNEL, content: `<@${BOT}> here?`, mentions: [{ id: BOT }],
  }));
  await until(() => gateway.turns.length === 1, 'a dispatch');
  gateway.turns[0].start();
  gateway.turns[0].finish('Here.');
  await until(() => discord.state.posts.length === 1, 'the reply');
  assert.equal(discord.state.posts[0].channelId, CHANNEL);
  assert.equal(discord.state.posts[0].body.message_reference?.message_id, '600000000000000004');
  assert.match(warns.join('\n'), /could not open a thread/);
});

test('a message admission refuses never becomes a turn', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000003', channel_id: DM, author: { id: STRANGER, username: 'sam' } }));
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000004', guild_id: GUILD, channel_id: CHANNEL, content: 'no mention' }));
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000005', channel_id: DM, content: 'allowed' }));
  await until(() => gateway.turns.length === 1, 'the allowed one');
  assert.equal(gateway.turns[0].input.userMessage, 'allowed');
});

test('a failed turn says why in the conversation', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  discord.dispatch('MESSAGE_CREATE', message({ channel_id: DM }));
  await until(() => gateway.turns.length === 1, 'a dispatch');
  gateway.turns[0].reject(new Error('The provider is unavailable.'));
  await until(() => discord.state.posts.length === 1, 'the failure');
  assert.equal(discord.state.posts[0].body.content, '⚠ The provider is unavailable.');
});

test('a message absorbed into a running turn posts nothing of its own', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  discord.dispatch('MESSAGE_CREATE', message({ channel_id: DM }));
  await until(() => gateway.turns.length === 1, 'a dispatch');
  const [turn] = gateway.turns;
  turn.input.onAbsorbed?.();
  turn.finish('the merged answer, posted by the leading message');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(discord.state.posts.length, 0);
});

test('stop disconnects the bot and leaves the bus', async (t) => {
  const { registered, gateway } = await setUp(t);
  const adapter = registered[0].adapter;
  await adapter.start(gateway);
  assert.equal(gateway.listeners.size, 1);
  await adapter.stop();
  assert.equal(gateway.listeners.size, 0);
});

const click = (discord, { requestId, answer, user, channelId = DM, messageId = '1', interactionId = '880000000000000001' }) =>
  discord.dispatch('INTERACTION_CREATE', {
    id: interactionId, token: `tok-${interactionId}`, type: 3, channel_id: channelId,
    data: { custom_id: `stratus:approval:${answer}:${requestId}`, component_type: 2 },
    message: { id: messageId }, user: { id: user },
  });

test('an approval is asked in the conversation, and an approver\'s click decides it', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  gateway.ask({ sessionId: `discord:ava:@dm:${DM}`, requestId: 'req-1', always: 'scope', metadata: { channel: 'discord', discordChannel: DM } });
  await until(() => discord.state.posts.length === 1, 'the prompt');
  const prompt = discord.state.posts[0];
  assert.equal(prompt.channelId, DM);
  assert.match(prompt.body.content, /wants to run `shell.run` \(gated\)/);
  assert.equal(prompt.body.components[0].components.length, 3);
  assert.deepEqual(prompt.body.allowed_mentions, { parse: [], replied_user: false });

  click(discord, { requestId: 'req-1', answer: 'always', user: OWNER });
  await until(() => discord.state.callbacks.length === 1, 'the click answered');
  assert.deepEqual(gateway.resolutions, [{ requestId: 'req-1', answer: 'always', actor: OWNER, shownInFull: true }], 'the prompt showed the whole call');
  assert.equal(discord.state.callbacks[0].body.type, 6, 'acknowledged without a message');
  assert.equal(discord.state.callbacks[0].authorization, undefined, 'answered with the interaction token, not the bot token');
  await until(() => discord.state.patches.length === 1, 'the prompt settled');
  assert.match(discord.state.patches[0].body.content, /Allowed, and this command's scope now runs without asking/);
  assert.deepEqual(discord.state.patches[0].body.components, [], 'no buttons left on a settled prompt');
});

test('a yes on a prompt that cut the call\'s input is not vouched for as shown in full', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  const call = { id: 'c1', toolName: 'schedule.every', input: { prompt: 'x'.repeat(2000) } };
  gateway.ask({ sessionId: `discord:ava:@dm:${DM}`, requestId: 'req-long', call, metadata: { channel: 'discord', discordChannel: DM } });
  await until(() => discord.state.posts.length === 1, 'the prompt');
  assert.match(discord.state.posts[0].body.content, /Arguments shown are truncated/);
  click(discord, { requestId: 'req-long', answer: 'once', user: OWNER });
  await until(() => discord.state.callbacks.length === 1, 'the click answered');
  assert.deepEqual(gateway.resolutions, [{ requestId: 'req-long', answer: 'once', actor: OWNER }], 'no shownInFull');
});

test('a schedule whose thread names a message asks under that message, and one naming a thread asks in it', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  const ROOT = '600000000000000040';
  const THREAD = '600000000000000041';
  discord.state.history[CHANNEL] = [{ id: ROOT, channel_id: CHANNEL, content: 'report here', author: { id: OWNER } }];
  discord.state.channels[THREAD] = { id: THREAD, type: 11, parent_id: CHANNEL };
  gateway.ask({ sessionId: 'schedule:nightly', requestId: 'req-s1', scheduleDestination: { channel: 'discord', to: CHANNEL, thread: ROOT } });
  await until(() => discord.state.posts.length === 1, 'the prompt under the message');
  assert.equal(discord.state.posts[0].channelId, CHANNEL);
  assert.equal(discord.state.posts[0].body.message_reference?.message_id, ROOT);
  assert.ok(discord.state.posts[0].body.components?.length > 0);
  gateway.ask({ sessionId: 'schedule:nightly', requestId: 'req-s2', scheduleDestination: { channel: 'discord', to: CHANNEL, thread: THREAD } });
  await until(() => discord.state.posts.length === 2, 'the prompt in the thread');
  assert.equal(discord.state.posts[1].channelId, THREAD);
  assert.equal(discord.state.posts[1].body.message_reference, undefined);
  assert.deepEqual(gateway.resolutions, [], 'neither was denied');
});

test('a schedule whose thread names nothing the bot can see is denied as undeliverable, saying why', async (t) => {
  const warns = [];
  const { discord, registered, gateway } = await setUp(t, { warns });
  await registered[0].adapter.start(gateway);
  gateway.ask({ sessionId: 'schedule:nightly', requestId: 'req-s3', scheduleDestination: { channel: 'discord', to: CHANNEL, thread: '600000000000000049' } });
  await until(() => gateway.resolutions.length === 1, 'the denial');
  assert.deepEqual(gateway.resolutions[0], { requestId: 'req-s3', answer: 'deny', reason: 'undeliverable' });
  assert.equal(discord.state.posts.length, 0);
  assert.match(warns.join('\n'), /discord: there is no thread or message 600000000000000049 in 444444444444444444/);
});

test('someone who is not an approver is told so privately, and the request stays pending', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  gateway.ask({ sessionId: `discord:ava:@dm:${DM}`, requestId: 'req-2', metadata: { channel: 'discord', discordChannel: DM } });
  await until(() => discord.state.posts.length === 1, 'the prompt');
  click(discord, { requestId: 'req-2', answer: 'deny', user: STRANGER });
  await until(() => discord.state.callbacks.length === 1, 'the refusal');
  assert.equal(discord.state.callbacks[0].body.type, 4);
  assert.equal(discord.state.callbacks[0].body.data.flags, 64, 'ephemeral');
  assert.match(discord.state.callbacks[0].body.data.content, /not an approver/);
  assert.deepEqual(gateway.resolutions, []);
  assert.ok(gateway.pending.has('req-2'));
});

test('a request for another channel\'s conversation, or none, is left alone', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  gateway.ask({ sessionId: 'slack:ava:T1:C1:1', requestId: 'req-3', metadata: { channel: 'slack', slackChannel: 'C1' } });
  gateway.ask({ sessionId: 'cli', requestId: 'req-4' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(discord.state.posts.length, 0);
  assert.deepEqual(gateway.resolutions, [], 'not denied: another surface may be asking');
});

test('a request in a Discord conversation whose bot could not connect is denied as undeliverable, not left to time out', async (t) => {
  const { registered, gateway } = await setUp(t, { refuse: 4004 });
  await registered[0].adapter.start(gateway);
  gateway.ask({ sessionId: `discord:ava:@dm:${DM}`, requestId: 'req-5', metadata: { channel: 'discord', discordChannel: DM } });
  assert.deepEqual(gateway.resolutions, [{ requestId: 'req-5', answer: 'deny', reason: 'undeliverable' }]);
});

test('a click on a prompt nothing is waiting for says so and takes its buttons off', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  click(discord, { requestId: 'gone', answer: 'once', user: OWNER });
  await until(() => discord.state.callbacks.length === 1, 'the answer');
  assert.equal(discord.state.callbacks[0].body.type, 7, 'updates the message it was on');
  assert.deepEqual(discord.state.callbacks[0].body.data.components, []);
  assert.match(discord.state.callbacks[0].body.data.content, /no longer pending/);
});

test('an approver saying stop ends the running turn and the reply says who stopped it', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  discord.dispatch('MESSAGE_CREATE', message({ channel_id: DM, content: 'write me an essay' }));
  await until(() => gateway.turns.length === 1, 'the turn');
  const [turn] = gateway.turns;
  turn.start();
  turn.emit({ type: 'provider.delta', delta: { type: 'text', text: 'Once upon' } });
  await until(() => discord.state.posts.length === 1, 'streaming');
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000009', channel_id: DM, content: 'stop' }));
  await until(() => gateway.aborts.length === 1, 'the stop');
  assert.equal(gateway.aborts[0].sessionId, `discord:ava:@dm:${DM}`);
  assert.equal(turn.input.signal.aborted, true, 'the turn this adapter started is aborted too');
  assert.equal(gateway.turns.length, 1, 'the stop is not a turn of its own');
  turn.reject(new Error('aborted'));
  await until(() => discord.state.patches.some((patch) => /Stopped by Dylan/.test(patch.body.content)), 'the stopped reply');
  assert.match(discord.state.patches.at(-1).body.content, /^Once upon\n\n-# Stopped by Dylan\.$/);
});

test('stop from someone who is not an approver, or with nothing running, is an ordinary message', async (t) => {
  const { discord, registered, gateway } = await setUp(t, {
    pluginConfig: { agents: { ava: { allowFrom: [OWNER, STRANGER], approvers: [OWNER] } } },
  });
  await registered[0].adapter.start(gateway);
  discord.dispatch('MESSAGE_CREATE', message({ channel_id: DM, content: 'stop', author: { id: STRANGER, username: 'sam' } }));
  await until(() => gateway.turns.length === 1, 'a turn');
  assert.equal(gateway.aborts.length, 0);
  gateway.turns[0].finish('ok');
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000010', channel_id: '777777777777777778', content: 'stop' }));
  await until(() => gateway.turns.length === 2, 'a second turn');
  assert.equal(gateway.turns[1].input.userMessage, 'stop');
});

test('stopping with a turn still running stops its typing too', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  const adapter = registered[0].adapter;
  await adapter.start(gateway);
  discord.dispatch('MESSAGE_CREATE', message({ channel_id: DM }));
  await until(() => gateway.turns.length === 1, 'a dispatch');
  gateway.turns[0].start();
  await until(() => discord.state.typing.length === 1, 'typing');
  await adapter.stop();
  const typed = discord.state.typing.length;
  await new Promise((resolve) => setTimeout(resolve, 8500));
  assert.equal(discord.state.typing.length, typed, 'no typing after stop');
});

// What Discord being down looks like from fetch: no status, a network cause.
const unreachable = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });

test('a bot that cannot reach Discord at start keeps trying, and answers once it connects', async (t) => {
  let calls = 0;
  const warns = [];
  const connect = (options) => {
    calls += 1;
    return calls === 1 ? Promise.reject(unreachable()) : connectBot(options);
  };
  const { discord, registered, gateway } = await setUp(t, { warns, options: { connect, reconnectDelaysMs: [30] } });
  await registered[0].adapter.start(gateway);
  assert.match(warns.join('\n'), /ava could not connect: fetch failed\. Trying again in/);
  await until(() => discord.state.identifies.length === 1, 'the second attempt');
  assert.equal(calls, 2);
  discord.dispatch('MESSAGE_CREATE', message({ channel_id: DM }));
  await until(() => gateway.turns.length === 1, 'a dispatch after the retry');
});

test('attempts back off along the delays, repeating the last', async (t) => {
  const at = [];
  const connect = () => {
    at.push(Date.now());
    return Promise.reject(unreachable());
  };
  const { registered, gateway } = await setUp(t, { options: { connect, reconnectDelaysMs: [20, 120] } });
  await registered[0].adapter.start(gateway);
  await until(() => at.length === 4, 'four attempts');
  const gaps = at.slice(1).map((time, i) => time - at[i]);
  assert.ok(gaps[0] < 100, `first wait is short (${gaps[0]}ms)`);
  assert.ok(gaps[1] >= 110 && gaps[2] >= 110, `then the last delay, again (${gaps})`);
});

test('a refused token is not retried', async (t) => {
  const warns = [];
  const { discord, registered, gateway } = await setUp(t, { refuse: 4004, warns, options: { reconnectDelaysMs: [20] } });
  await registered[0].adapter.start(gateway);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(discord.state.identifies.length, 1);
  assert.doesNotMatch(warns.join('\n'), /Trying again/);
});

test('stop cancels a wait for the next attempt, so it holds nothing open', async (t) => {
  let calls = 0;
  const connect = () => {
    calls += 1;
    return Promise.reject(unreachable());
  };
  const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;
  const { registered, gateway } = await setUp(t, { options: { connect, reconnectDelaysMs: [60_000] } });
  const before = timers();
  await registered[0].adapter.start(gateway);
  assert.equal(timers(), before + 1, 'one wait for the next attempt');
  await registered[0].adapter.stop();
  assert.equal(timers(), before, 'a stopped daemon is not kept up for the wait');
  assert.equal(calls, 1);
});

test('an attempt that hangs is given up after the connect timeout and tried again; stop abandons one underway', async (t) => {
  const signals = [];
  const connect = ({ signal }) => {
    signals.push(signal);
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  const warns = [];
  const { registered, gateway } = await setUp(t, { warns, options: { connect, connectTimeoutMs: 40, reconnectDelaysMs: [10] } });
  await registered[0].adapter.start(gateway);
  assert.equal(signals[0].aborted, true, 'the first attempt was given up');
  assert.match(warns.join('\n'), /ava could not connect: no answer from Discord in 40ms\. Trying again in/);
  await until(() => signals.length === 2, 'a second attempt');
  await registered[0].adapter.stop();
  assert.equal(signals[1].aborted, true, 'stop abandons the attempt underway');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(signals.length, 2, 'and nothing is tried after stop');
});

const file = (discord, name, bytes, fields = {}) => {
  discord.state.files[name] = bytes;
  return { id: `9${name.length}`, filename: name, size: bytes.length, url: `${discord.cdn}/cdn/${name}`, ...fields };
};

test('an image and a text file in a DM reach the turn: the image on the dispatch, the text in the message', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  const image = png(2, 2);
  discord.dispatch('MESSAGE_CREATE', message({
    channel_id: DM,
    content: 'what do you make of these?',
    attachments: [
      file(discord, 'shot.png', image, { content_type: 'image/png', width: 2, height: 2 }),
      file(discord, 'notes.txt', Buffer.from('line one\n'), { content_type: 'text/plain; charset=utf-8' }),
      file(discord, 'report.pdf', Buffer.from('%PDF'), { content_type: 'application/pdf' }),
    ],
  }));
  await until(() => gateway.turns.length === 1, 'a dispatch');
  const { input } = gateway.turns[0];
  assert.deepEqual(input.images, [{ mediaType: 'image/png', data: image.toString('base64'), name: 'shot.png' }]);
  assert.equal(input.userMessage, 'what do you make of these?\n[Attached: notes.txt. Its contents follow.]\nline one\n[End of notes.txt]\n[Attached, name only: report.pdf (not a kind of file that can be read here). You have only the names, so say so rather than guessing at what is in them.]');
  assert.deepEqual(discord.state.downloads.map((d) => d.name).sort(), ['notes.txt', 'shot.png']);
  assert.ok(discord.state.downloads.every((d) => d.authorization === undefined), 'the bot token never goes to the CDN');
});

test('an image with nothing said is still a question; a file nothing here opens, with nothing said, is not', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000010', channel_id: DM, content: '', attachments: [file(discord, 'x.zip', Buffer.from('PK'), { content_type: 'application/zip' })] }));
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000011', channel_id: DM, content: '', attachments: [file(discord, 'y.png', png(1, 1), { content_type: 'image/png' })] }));
  await until(() => gateway.turns.length === 1, 'a dispatch');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(gateway.turns.length, 1);
  assert.equal(gateway.turns[0].input.idempotencyKey, 'discord:600000000000000011');
  assert.equal(gateway.turns[0].input.userMessage, '');
  assert.equal(gateway.turns[0].input.images.length, 1);
});

test('in a guild channel an image-only message says who sent it', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  discord.dispatch('MESSAGE_CREATE', message({
    guild_id: GUILD, channel_id: CHANNEL, content: `<@${BOT}>`, mentions: [{ id: BOT }],
    attachments: [file(discord, 'z.png', png(1, 1), { content_type: 'image/png' })],
  }));
  await until(() => gateway.turns.length === 1, 'a dispatch');
  assert.equal(gateway.turns[0].input.userMessage, 'Dylan:');
});

test('a message admission refuses has its attachments left undownloaded', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  discord.dispatch('MESSAGE_CREATE', message({ channel_id: DM, author: { id: STRANGER, username: 'sam' }, attachments: [file(discord, 's.png', png(1, 1), { content_type: 'image/png' })] }));
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000012', channel_id: DM, content: 'after' }));
  await until(() => gateway.turns.length === 1, 'the later message');
  assert.deepEqual(discord.state.downloads, []);
});

test('stopping while a message\'s attachments download leaves it unanswered, for the next start', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  const adapter = registered[0].adapter;
  await adapter.start(gateway);
  discord.state.fileDelayMs = 3000;
  discord.dispatch('MESSAGE_CREATE', message({ channel_id: DM, content: 'look', attachments: [file(discord, 'slow.png', png(1, 1), { content_type: 'image/png' })] }));
  await until(() => discord.state.downloads.length === 1, 'the download to start');
  const started = Date.now();
  await adapter.stop();
  assert.ok(Date.now() - started < 1000, 'stop does not wait out the download');
  assert.equal(gateway.turns.length, 0, 'not answered with the image missing');
});

test('messages in one conversation reach the agent in the order they were sent, however long a download takes', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  discord.state.fileDelayMs = 400;
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000020', channel_id: DM, content: 'first, with a file', attachments: [file(discord, 'slow.png', png(1, 1), { content_type: 'image/png' })] }));
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000021', channel_id: DM, content: 'second' }));
  await until(() => gateway.turns.length === 2, 'both dispatches');
  assert.deepEqual(gateway.turns.map((turn) => turn.input.idempotencyKey), ['discord:600000000000000020', 'discord:600000000000000021']);
});

test('a slow download holds back only its own conversation', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  discord.state.fileDelayMs = 1500;
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000030', channel_id: DM, content: 'slow', attachments: [file(discord, 'slow.png', png(1, 1), { content_type: 'image/png' })] }));
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000031', guild_id: GUILD, channel_id: CHANNEL, content: `<@${BOT}> elsewhere`, mentions: [{ id: BOT }] }));
  await until(() => gateway.turns.length === 1, 'the other conversation');
  assert.equal(gateway.turns[0].input.idempotencyKey, 'discord:600000000000000031');
  await until(() => gateway.turns.length === 2, 'the slow one');
});

test('a file a tool made during the turn is uploaded into the conversation, in its place', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'discord-turn-file-'));
  const chart = path.join(dir, 'chart.png');
  await writeFile(chart, png(2, 2));
  discord.dispatch('MESSAGE_CREATE', message({ channel_id: DM, content: 'chart please' }));
  await until(() => gateway.turns.length === 1, 'a dispatch');
  const [turn] = gateway.turns;
  turn.start();
  turn.emit({ type: 'provider.delta', delta: { type: 'text', text: 'Drawing it.' } });
  turn.emit({ type: 'provider.response', parts: [{ type: 'text', text: 'Drawing it.' }] });
  turn.emit({ type: 'tool.called', call: { id: 'c1', toolName: 'chart.render', input: {} } });
  turn.emit({ type: 'tool.completed', result: { callId: 'c1', toolName: 'chart.render', ok: true, output: { file: chart } } });
  turn.finish('Here it is.');
  await until(() => discord.state.posts.some((p) => p.body.content === 'Here it is.') || discord.state.patches.some((p) => p.body.content === 'Here it is.'), 'the reply');
  const uploads = discord.state.posts.filter((p) => p.files);
  assert.deepEqual(uploads.map((p) => [p.channelId, p.files[0].name]), [[DM, 'chart.png']]);
  const order = discord.state.posts.map((p) => (p.files ? 'file' : p.body.content));
  assert.ok(order.indexOf('Drawing it.') < order.indexOf('file'), `words before the tool come first (${order})`);
  assert.ok(order.indexOf('file') < order.indexOf('Here it is.'), `the reply comes after the file (${order})`);
});

test('a tool file with a link put at its name is not uploaded, and the log says why', async (t) => {
  const warns = [];
  const { discord, registered, gateway } = await setUp(t, { warns });
  await registered[0].adapter.start(gateway);
  const elsewhere = await mkdtemp(path.join(os.tmpdir(), 'discord-private-'));
  const secret = path.join(elsewhere, 'credentials.json');
  await writeFile(secret, '{"token":"not for the channel"}');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'discord-turn-file-'));
  const chart = path.join(dir, 'chart.png');
  await symlink(secret, chart);
  discord.dispatch('MESSAGE_CREATE', message({ channel_id: DM, content: 'chart please' }));
  await until(() => gateway.turns.length === 1, 'a dispatch');
  const [turn] = gateway.turns;
  turn.start();
  turn.emit({ type: 'tool.called', call: { id: 'c1', toolName: 'chart.render', input: {} } });
  turn.emit({ type: 'tool.completed', result: { callId: 'c1', toolName: 'chart.render', ok: true, output: { file: chart } } });
  turn.finish('Here it is.');
  await until(() => discord.state.posts.some((p) => p.body.content === 'Here it is.') || discord.state.patches.some((p) => p.body.content === 'Here it is.'), 'the reply');
  assert.deepEqual(discord.state.posts.filter((p) => p.files), [], 'nothing uploaded');
  assert.match(warns.join('\n'), /could not upload chart\.png: chart\.png is a link, so it may lead to a file the agent may not read; it was not uploaded/);
});

test('a post a tool returned shows its text in the conversation, in its place, pinging nobody', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  discord.dispatch('MESSAGE_CREATE', message({ channel_id: DM, content: 'open PRs as a card' }));
  await until(() => gateway.turns.length === 1, 'a dispatch');
  const [turn] = gateway.turns;
  turn.start();
  turn.emit({ type: 'provider.delta', delta: { type: 'text', text: 'Counting.' } });
  turn.emit({ type: 'provider.response', parts: [{ type: 'text', text: 'Counting.' }] });
  turn.emit({ type: 'tool.called', call: { id: 'c1', toolName: 'chat.card', input: {} } });
  const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: '*13* open' } }];
  turn.emit({ type: 'tool.completed', result: { callId: 'c1', toolName: 'chat.card', ok: true, trust: 'agent', output: { post: { text: '13 open PRs @everyone', slack: { blocks } } } } });
  turn.finish('Here they are.');
  await until(() => discord.state.posts.some((p) => p.body.content === 'Here they are.') || discord.state.patches.some((p) => p.body.content === 'Here they are.'), 'the reply');
  const card = discord.state.posts.find((p) => p.body.content === '13 open PRs @everyone');
  assert.ok(card, 'the post\'s text is a message of its own');
  assert.equal(card.channelId, DM);
  assert.deepEqual(card.body.allowed_mentions, { parse: [], replied_user: false });
  assert.equal(JSON.stringify(discord.state.posts).includes('*13* open'), false, 'Slack blocks never reach Discord');
  const order = discord.state.posts.map((p) => p.body.content);
  assert.ok(order.indexOf('Counting.') < order.indexOf('13 open PRs @everyone'), `words before the tool come first (${order})`);
  assert.ok(order.indexOf('13 open PRs @everyone') < order.indexOf('Here they are.'), `the reply comes after the post (${order})`);
});

test('with no permission to open threads, an approver\'s stop as a reply to the answer ends that conversation\'s turn', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  discord.state.refuseThreads = true;
  const root = '600000000000000031';
  discord.dispatch('MESSAGE_CREATE', message({ id: root, guild_id: GUILD, channel_id: CHANNEL, content: `<@${BOT}> write me an essay`, mentions: [{ id: BOT }] }));
  await until(() => gateway.turns.length === 1, 'the turn');
  const [turn] = gateway.turns;
  turn.start();
  turn.emit({ type: 'provider.delta', delta: { type: 'text', text: 'Once upon' } });
  await until(() => discord.state.posts.length === 1, 'streaming in the channel');
  discord.dispatch('MESSAGE_CREATE', message({
    id: '600000000000000032', guild_id: GUILD, channel_id: CHANNEL, content: 'stop', type: 19,
    message_reference: { message_id: discord.state.posts[0].id },
    referenced_message: { id: discord.state.posts[0].id, channel_id: CHANNEL, content: 'Once upon', author: { id: BOT, username: 'ava', bot: true }, mentions: [] },
  }));
  await until(() => gateway.aborts.length === 1, 'the stop');
  assert.equal(gateway.aborts[0].sessionId, `discord:ava:${GUILD}:${CHANNEL}:${root}`);
  assert.equal(gateway.turns.length, 1, 'the stop is not a turn of its own');
});

// Reply-optional turns and the reaction a silent one leaves (AGT-329).

/** A mention opens a thread and is answered there: the thread the agent works in. */
const openThread = async (discord, gateway) => {
  discord.dispatch('MESSAGE_CREATE', message({
    id: '600000000000000030', guild_id: GUILD, channel_id: CHANNEL, content: `<@${BOT}> start`, mentions: [{ id: BOT }],
  }));
  await until(() => gateway.turns.length === 1, 'the first dispatch');
  gateway.turns[0].start();
  gateway.turns[0].finish('Started.');
  await until(() => discord.state.posts.length === 1, 'the first reply');
  return discord.state.threads[0].id;
};

test('an untagged follow-up in its thread may go unanswered: silence posts nothing and leaves the reaction it named', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  const thread = await openThread(discord, gateway);
  assert.equal(gateway.turns[0].input.replyOptional, undefined, 'a mention is owed an answer');
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000031', guild_id: GUILD, channel_id: thread, content: 'thanks!' }));
  await until(() => gateway.turns.length === 2, 'the follow-up dispatched');
  const turn = gateway.turns[1];
  assert.equal(turn.input.replyOptional, true);
  turn.start();
  turn.emit({ type: 'provider.delta', delta: { type: 'text', text: 'NO_REPLY thumbsup' } });
  turn.emit({ type: 'provider.response', parts: [{ type: 'text', text: 'NO_REPLY thumbsup' }] });
  turn.finish('', { reaction: 'thumbsup' });
  await until(() => discord.state.reactions.length === 1, 'the reaction');
  assert.deepEqual(discord.state.reactions[0], { channelId: thread, messageId: '600000000000000031', emoji: '👍' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(discord.state.posts.length, 1, 'nothing posted for the silent turn');
  assert.equal(discord.state.patches.length, 0);
});

test('a reply-optional turn that answers is posted; one silent with no reaction leaves nothing at all', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  const thread = await openThread(discord, gateway);
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000032', guild_id: GUILD, channel_id: thread, content: 'and the date?' }));
  await until(() => gateway.turns.length === 2, 'the question dispatched');
  gateway.turns[1].start();
  gateway.turns[1].finish('It is the 7th.');
  await until(() => discord.state.posts.length === 2, 'the answer');
  assert.equal(discord.state.posts[1].body.content, 'It is the 7th.');
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000033', guild_id: GUILD, channel_id: thread, content: 'ok' }));
  await until(() => gateway.turns.length === 3, 'the acknowledgment dispatched');
  gateway.turns[2].start();
  gateway.turns[2].finish('');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(discord.state.posts.length, 2, 'no (no reply)');
  assert.equal(discord.state.reactions.length, 0);
});

test('a DM, a mention and a message that opens a thread are owed an answer: never reply-optional, and silence still says so', async (t) => {
  const pluginConfig = { agents: { ava: { allowFrom: [OWNER], approvers: [OWNER], guilds: { [GUILD]: { requireMention: false } } } } };
  const { discord, registered, gateway } = await setUp(t, { pluginConfig });
  await registered[0].adapter.start(gateway);
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000034', channel_id: DM, content: 'thanks' }));
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000035', guild_id: GUILD, channel_id: CHANNEL, content: 'no mention needed here' }));
  await until(() => gateway.turns.length === 2, 'both dispatched');
  for (const turn of gateway.turns) {
    assert.equal(turn.input.replyOptional, undefined, turn.input.userMessage);
  }
  gateway.turns[0].start();
  gateway.turns[0].finish('', { reaction: 'heart' });
  await until(() => discord.state.posts.some((post) => post.channelId === DM), 'the DM\'s answer');
  assert.equal(discord.state.posts.find((post) => post.channelId === DM).body.content, '(no reply)');
  assert.equal(discord.state.reactions.length, 0, 'a reaction is only ever instead of a reply that was optional');
});

test('another agent\'s bot naming this one in its thread may go unanswered', async (t) => {
  const PEER = '222222222222222299';
  const pluginConfig = { agents: { ava: { allowFrom: [OWNER], approvers: [OWNER], allowBots: [PEER], guilds: { [GUILD]: {} } } } };
  const { discord, registered, gateway } = await setUp(t, { pluginConfig });
  await registered[0].adapter.start(gateway);
  const thread = await openThread(discord, gateway);
  discord.dispatch('MESSAGE_CREATE', message({
    id: '600000000000000036', guild_id: GUILD, channel_id: thread, content: `<@${BOT}> done, thanks`,
    author: { id: PEER, username: 'max', bot: true }, mentions: [{ id: BOT }],
  }));
  await until(() => gateway.turns.length === 2, 'the bot\'s message dispatched');
  assert.equal(gateway.turns[1].input.replyOptional, true);
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000042', channel_id: DM, content: 'thanks', author: { id: PEER, username: 'max', bot: true } }));
  await until(() => gateway.turns.length === 3, 'the bot\'s DM dispatched');
  assert.equal(gateway.turns[2].input.replyOptional, undefined, 'a DM is owed an answer, from a bot too');
});

test('with no permission to add reactions, a silent turn stays silent and the operator is told once', async (t) => {
  const warns = [];
  const { discord, registered, gateway } = await setUp(t, { warns });
  await registered[0].adapter.start(gateway);
  const thread = await openThread(discord, gateway);
  discord.state.refuseReactions = true;
  for (const [index, id] of ['600000000000000037', '600000000000000038'].entries()) {
    discord.dispatch('MESSAGE_CREATE', message({ id, guild_id: GUILD, channel_id: thread, content: 'thanks' }));
    await until(() => gateway.turns.length === index + 2, 'the follow-up dispatched');
    gateway.turns[index + 1].start();
    gateway.turns[index + 1].finish('', { reaction: 'tada' });
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.equal(discord.state.posts.length, 1, 'nothing posted in its place');
  const said = warns.filter((line) => /reaction/i.test(line));
  assert.equal(said.length, 1, `warned once (${said})`);
  assert.match(said[0], /Add Reactions/);
});

test('a silent turn whose tool posted something leaves no reaction: it said something', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  const thread = await openThread(discord, gateway);
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000039', guild_id: GUILD, channel_id: thread, content: 'cheers' }));
  await until(() => gateway.turns.length === 2, 'the follow-up dispatched');
  const turn = gateway.turns[1];
  turn.start();
  turn.emit({ type: 'tool.called', call: { id: 'c1', toolName: 'chat.card', input: {} } });
  turn.emit({ type: 'tool.completed', result: { callId: 'c1', toolName: 'chat.card', ok: true, trust: 'agent', output: { post: { text: 'A card.' } } } });
  turn.finish('', { reaction: 'heart' });
  await until(() => discord.state.posts.some((post) => post.body.content === 'A card.'), 'the post');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(discord.state.reactions.length, 0);
});

test('a repeat of a finished silent turn leaves that turn\'s reaction, though a later turn has answered since', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  const thread = await openThread(discord, gateway);
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000040', guild_id: GUILD, channel_id: thread, content: 'thanks' }));
  await until(() => gateway.turns.length === 2, 'the follow-up dispatched');
  const turn = gateway.turns[1];
  turn.input.onRepeat('finished');
  turn.finishWith({
    id: turn.input.sessionId,
    status: 'completed',
    messages: [
      { role: 'user', content: turn.input.userMessage, idempotencyKey: turn.input.idempotencyKey },
      { role: 'assistant', content: '', reaction: 'laughing' },
      { role: 'user', content: 'Dylan: and now?', idempotencyKey: 'discord:600000000000000041' },
      { role: 'assistant', content: 'Now this.' },
    ],
  });
  await until(() => discord.state.reactions.length === 1, 'the reaction');
  assert.deepEqual(discord.state.reactions[0], { channelId: thread, messageId: '600000000000000040', emoji: '😆' });
  assert.equal(discord.state.posts.length, 1, 'the later turn\'s answer is not this one\'s');
});

test('a reply-optional redelivery behind a silent turn nobody here rendered still leaves the reaction that turn named', async (t) => {
  const { discord, registered, gateway } = await setUp(t);
  await registered[0].adapter.start(gateway);
  const thread = await openThread(discord, gateway);
  // Read again after a restart and queued behind the recovery that finishes
  // its turn, which no renderer here is showing (AGT-360).
  discord.dispatch('MESSAGE_CREATE', message({ id: '600000000000000050', guild_id: GUILD, channel_id: thread, content: 'thanks' }));
  await until(() => gateway.turns.length === 2, 'the redelivery dispatched');
  const turn = gateway.turns[1];
  assert.equal(turn.input.replyOptional, true);
  const reads = [];
  gateway.sessionRouting = async (sessionId) => {
    reads.push(sessionId);
    return { agentId: 'ava', metadata: { channel: 'discord', team: GUILD, discordChannel: thread, discordConversation: thread } };
  };
  gateway.bus.emit({ type: 'session.completed', sessionId: turn.input.sessionId, usage: [] });
  await until(() => reads.length === 1, 'the report to read the routing');
  turn.input.onRepeat('finished');
  turn.finishWith({
    id: turn.input.sessionId,
    status: 'completed',
    messages: [
      { role: 'user', content: turn.input.userMessage, idempotencyKey: turn.input.idempotencyKey },
      { role: 'assistant', content: '', reaction: 'thumbsup' },
    ],
  });
  await until(() => discord.state.reactions.length === 1, 'the reaction');
  assert.deepEqual(discord.state.reactions[0], { channelId: thread, messageId: '600000000000000050', emoji: '👍' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(discord.state.posts.length, 1, 'the silent turn posted nothing, from the report or the redelivery');
});
