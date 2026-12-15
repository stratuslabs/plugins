import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';

import { API_VERSION, createPhotonClient, PhotonRefused, PhotonStopped } from '../lib/photon.js';

const PROJECT = 'pho_prj_test';
const KEY = 'pho_sk_secret_test_key';

/** A fetch that records each request and answers from `route(request)`. */
const fakeFetch = (route) => {
  const requests = [];
  const fetch = async (input, init) => {
    const request = new Request(input, init);
    const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : Buffer.from(await request.arrayBuffer());
    const seen = { method: request.method, url: new URL(request.url), headers: request.headers, body, signal: request.signal };
    requests.push(seen);
    const { status = 200, json, bytes, type } = route(seen) ?? {};
    if (bytes !== undefined) {
      return new Response(bytes, { status, headers: { 'content-type': type ?? 'application/octet-stream' } });
    }
    return json === undefined
      ? new Response(null, { status: status === 200 ? 204 : status })
      : new Response(JSON.stringify(json), { status, headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' } });
  };
  return { fetch, requests };
};

const message = (overrides = {}) => ({
  id: 'pho_msg_1', projectId: PROJECT, platform: 'imessage', status: 'dispatched',
  content: { type: 'text', format: 'plain', text: 'hi' }, metadata: {},
  sentBy: { id: 'pho_usr_agent', projectId: PROJECT, platform: 'imessage', kind: 'agent', handle: '+15550000000', details: {}, metadata: {} },
  space: { id: 'pho_spc_1', projectId: PROJECT, platform: 'imessage', kind: 'direct', participantIds: [], details: {}, metadata: {} },
  timestamps: {}, createdAt: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:00:00.000Z', deletedAt: null,
  ...overrides,
});

const user = (overrides) => ({ projectId: PROJECT, platform: 'imessage', details: {}, metadata: {}, createdAt: 'x', updatedAt: 'x', ...overrides });

/** A socket.io-client stand-in: records `io()`'s arguments and the commands emitted. */
const fakeIo = () => {
  const sockets = [];
  const io = (uri, options) => {
    const socket = new EventEmitter();
    socket.uri = uri;
    socket.options = options;
    socket.emitted = [];
    socket.connected = false;
    socket.connect = () => {
      socket.connected = true;
      queueMicrotask(() => EventEmitter.prototype.emit.call(socket, 'connect'));
      return socket;
    };
    socket.disconnect = () => {
      if (socket.connected) {
        socket.connected = false;
        queueMicrotask(() => EventEmitter.prototype.emit.call(socket, 'disconnect', 'io client disconnect'));
      }
      return socket;
    };
    socket.emit = (name, payload, ack) => {
      socket.emitted.push({ name, payload });
      socket.ack = ack;
      return socket;
    };
    // What the server sends.
    socket.serve = (name, ...args) => EventEmitter.prototype.emit.call(socket, name, ...args);
    sockets.push(socket);
    return socket;
  };
  return { io, sockets };
};

const tick = () => new Promise((resolve) => setImmediate(resolve));

const client = (options = {}) => createPhotonClient({ projectId: PROJECT, apiKey: KEY, retry: false, ...options });

describe('the Photon 2.0 client', () => {
  it('sends a message into a space as the agent, with an idempotency key', async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 202, json: message() }));
    const photon = await client({ fetch });
    const sent = await photon.send({
      spaceId: 'pho_spc_1', senderId: 'pho_usr_agent', parentMessageId: 'pho_msg_0',
      content: { type: 'text', format: 'plain', text: 'hi' }, key: 'turn-1:0',
    });
    assert.equal(sent.id, 'pho_msg_1');
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.method, 'POST');
    assert.equal(request.url.href, `https://api.photon.codes/v1/projects/${PROJECT}/messages`);
    assert.equal(request.headers.get('authorization'), `Bearer ${KEY}`);
    assert.equal(request.headers.get('idempotency-key'), 'turn-1:0');
    assert.deepEqual(JSON.parse(request.body), {
      spaceId: 'pho_spc_1', senderId: 'pho_usr_agent', parentMessageId: 'pho_msg_0',
      content: { type: 'text', format: 'plain', text: 'hi' },
    });
  });

  it('leaves parentMessageId out when the message answers nothing in particular', async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 202, json: message() }));
    const photon = await client({ fetch });
    await photon.send({ spaceId: 'pho_spc_1', senderId: 'pho_usr_agent', content: { type: 'typing', active: true }, key: 'k' });
    assert.deepEqual(JSON.parse(requests[0].body), { spaceId: 'pho_spc_1', senderId: 'pho_usr_agent', content: { type: 'typing', active: true } });
  });

  it('marks a space read as the agent', async () => {
    const { fetch, requests } = fakeFetch(() => ({}));
    const photon = await client({ fetch });
    await photon.markRead({ spaceId: 'pho_spc_1', actorId: 'pho_usr_agent' });
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url.pathname, `/v1/projects/${PROJECT}/spaces/pho_spc_1/read`);
    assert.equal(requests[0].url.searchParams.get('actorId'), 'pho_usr_agent');
  });

  it('uploads a file with its name and type, and downloads one as bytes', async () => {
    const { fetch, requests } = fakeFetch((request) => (request.method === 'POST'
      ? { json: { id: 'pho_att_1', projectId: PROJECT, contentType: 'image/png', filename: 'a.png', sizeBytes: 3, createdAt: 'x', updatedAt: 'x' } }
      : { bytes: Buffer.from('png'), type: 'image/png' }));
    const photon = await client({ fetch });
    const uploaded = await photon.upload({ name: 'a.png', type: 'image/png', data: Buffer.from('png'), key: 'file-1' });
    assert.equal(uploaded.id, 'pho_att_1');
    assert.equal(requests[0].url.pathname, `/v1/projects/${PROJECT}/attachments`);
    assert.equal(requests[0].headers.get('idempotency-key'), 'file-1');
    assert.match(requests[0].headers.get('content-type'), /^multipart\/related/);
    const sentBody = requests[0].body.toString('latin1');
    assert.match(sentBody, /"filename":"a\.png"/);
    assert.match(sentBody, /"contentType":"image\/png"/);
    const bytes = await photon.download('pho_att_1');
    assert.ok(Buffer.isBuffer(bytes));
    assert.equal(bytes.toString(), 'png');
    assert.equal(requests[1].url.pathname, `/v1/projects/${PROJECT}/attachments/pho_att_1/content`);
  });

  it('downloads under the signal it is given, so a stop or a deadline ends it', async () => {
    const controller = new AbortController();
    const { fetch, requests } = fakeFetch(() => {
      controller.abort();
      return { bytes: Buffer.from('png'), type: 'image/png' };
    });
    const photon = await client({ fetch });
    await photon.download('pho_att_1', { signal: controller.signal }).catch(() => {});
    assert.equal(requests.length, 1);
    assert.equal(requests[0].signal.aborted, true);
  });

  it('finds a person and a direct space with them on iMessage', async () => {
    const { fetch, requests } = fakeFetch((request) => (request.url.pathname.endsWith('/users')
      ? { json: { id: 'pho_usr_dylan', projectId: PROJECT, platform: 'imessage', kind: 'human', handle: '+15551234567', details: {}, metadata: {}, createdAt: 'x', updatedAt: 'x' } }
      : { json: { id: 'pho_spc_2', projectId: PROJECT, platform: 'imessage', kind: 'direct', participantIds: [], details: {}, metadata: {}, createdAt: 'x', updatedAt: 'x' } }));
    const photon = await client({ fetch });
    const user = await photon.userFor('+15551234567');
    const space = await photon.spaceWith(['pho_usr_agent', user.id]);
    assert.equal(space.id, 'pho_spc_2');
    assert.deepEqual(JSON.parse(requests[0].body), { handle: '+15551234567', platform: 'imessage' });
    assert.deepEqual(JSON.parse(requests[1].body), { participantIds: ['pho_usr_agent', 'pho_usr_dylan'], platform: 'imessage' });
  });

  it('lists the newest messages of a space as the agent sees them', async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { items: [message({ id: 'pho_msg_9' })] } }));
    const photon = await client({ fetch });
    const items = await photon.recent({ spaceId: 'pho_spc_1', userId: 'pho_usr_agent' });
    assert.deepEqual(items.map((item) => item.id), ['pho_msg_9']);
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].url.pathname, `/v1/projects/${PROJECT}/messages`);
    assert.equal(requests[0].url.searchParams.get('spaceId'), 'pho_spc_1');
    assert.equal(requests[0].url.searchParams.get('perspectiveUserId'), 'pho_usr_agent');
    assert.equal(requests[0].url.searchParams.get('pageSize'), '100');
  });

  it("finds the project's agent user on iMessage, the oldest first", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { items: [
      user({ id: 'pho_usr_dylan', kind: 'human', handle: '+15551234567' }),
      user({ id: 'pho_usr_agent', kind: 'agent', handle: '+15550000000' }),
    ] } }));
    const photon = await client({ fetch });
    assert.equal(await photon.agentUser(), 'pho_usr_agent');
    assert.equal(requests[0].url.pathname, `/v1/projects/${PROJECT}/users`);
    assert.equal(requests[0].url.searchParams.get('platform'), 'imessage');
    assert.equal(requests[0].url.searchParams.get('order'), 'asc');
  });

  it("lists the project's shared-line assignments, every page, as handle and line", async () => {
    const row = (handle, assignedPhoneNumber, extra = {}) => ({
      id: `pho_asg_${handle}`, projectId: PROJECT, platform: 'imessage', handle, assignedPhoneNumber,
      optIn: { state: 'received', receivedAt: '2026-12-15T00:00:00.000Z' }, createdAt: 'x', updatedAt: 'x', ...extra,
    });
    const { fetch, requests } = fakeFetch(({ url }) => (url.searchParams.get('pageToken') === 'next'
      ? { json: { assignments: [row('ava@example.com', '+15551110002')] } }
      : { json: { assignments: [row('+15551234567', '+15551110001')], nextPageToken: 'next' } }));
    const photon = await client({ fetch });
    assert.deepEqual(await photon.assignments(), [
      { handle: '+15551234567', line: '+15551110001', released: false },
      { handle: 'ava@example.com', line: '+15551110002', released: false },
    ]);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].url.pathname, `/v1/projects/${PROJECT}/platforms/imessage/assignments`);
    assert.equal(requests[1].url.searchParams.get('pageToken'), 'next');
  });

  it('refuses plainly when the key may not read assignments', async () => {
    const { fetch } = fakeFetch(() => ({ status: 403, json: { type: 'about:blank', title: 'Forbidden', status: 403, code: 'FORBIDDEN', detail: 'missing platforms:read' } }));
    const photon = await client({ fetch });
    await assert.rejects(photon.assignments(), (error) => error instanceof PhotonRefused && error.status === 403);
  });

  it('has no agent user to give when the project has none on iMessage', async () => {
    const { fetch } = fakeFetch(() => ({ json: { items: [user({ id: 'pho_usr_dylan', kind: 'human', handle: '+15551234567' })] } }));
    const photon = await client({ fetch });
    assert.equal(await photon.agentUser(), undefined);
  });

  it('says plainly when Photon refuses the key, without repeating it', async () => {
    const { fetch } = fakeFetch(() => ({ status: 401, json: { type: 'about:blank', title: 'Not Authenticated', status: 401, code: 'NOT_AUTHENTICATED', detail: `bad key ${KEY}` } }));
    const photon = await client({ fetch });
    await assert.rejects(photon.check(), (error) => {
      assert.ok(error instanceof PhotonRefused);
      assert.match(error.message, /refused the API key/);
      assert.equal(error.message.includes(KEY), false);
      return true;
    });
  });

  it('checks the key against its project', async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: PROJECT, name: 'Ava' } }));
    const photon = await client({ fetch });
    await photon.check();
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].url.pathname, `/v1/projects/${PROJECT}`);
  });
});

describe("the Photon 2.0 event stream", () => {
  it('connects to the project over Socket.IO with the key, and subscribes from the cursor it is given', async () => {
    const { io, sockets } = fakeIo();
    const photon = await client({ io });
    const stream = photon.events({ startSeq: 42 });
    await tick();
    const [socket] = sockets;
    assert.equal(socket.uri, 'https://api.photon.codes');
    assert.equal(socket.options.path, `/v1/projects/${PROJECT}/events/ws`);
    assert.equal(socket.options.addTrailingSlash, false);
    assert.deepEqual(socket.options.transports, ['websocket']);
    assert.equal(socket.options.extraHeaders.Authorization, `Bearer ${KEY}`);
    assert.equal(socket.options.reconnection, false);
    assert.deepEqual(socket.emitted, [{ name: 'subscribe', payload: { startSeq: 42, apiVersion: API_VERSION } }]);
    socket.ack({ ok: true, startSeq: 42, connectionId: 'c1' });
    assert.equal(await stream.started, 42);
    await stream.close();
  });

  it('hands deliveries over in order with their cursor, and ends quietly on close', async () => {
    const { io, sockets } = fakeIo();
    const photon = await client({ io });
    const stream = photon.events({ startSeq: 0 });
    await tick();
    sockets[0].ack({ ok: true, startSeq: 7 });
    assert.equal(await stream.started, 7);
    sockets[0].serve('delivery', { id: 'pho_evt_1', type: 'message.received' }, { seq: 8, replyExpected: false });
    sockets[0].serve('delivery', { id: 'pho_evt_2', type: 'message.delivered' }, { seq: 9, replyExpected: false });
    const seen = [];
    for await (const delivery of stream) {
      seen.push([delivery.seq, delivery.event.id]);
      if (seen.length === 2) {
        await stream.close();
      }
    }
    assert.deepEqual(seen, [[8, 'pho_evt_1'], [9, 'pho_evt_2']]);
    assert.equal(sockets[0].connected, false);
  });

  it('ends with an error when the connection drops, so the caller resumes from its cursor', async () => {
    const { io, sockets } = fakeIo();
    const photon = await client({ io });
    const stream = photon.events({ startSeq: 3 });
    await tick();
    sockets[0].ack({ ok: true, startSeq: 3 });
    await stream.started;
    sockets[0].serve('disconnect', 'transport close');
    await assert.rejects(async () => {
      for await (const delivery of stream) {
        assert.fail(`unexpected ${delivery.seq}`);
      }
    }, /Photon closed the event stream \(transport close\)/);
  });

  it('gives the wait Photon asks for when a subscribe is turned down for now', async () => {
    const { io, sockets } = fakeIo();
    const photon = await client({ io });
    const stream = photon.events({ startSeq: 3 });
    await tick();
    sockets[0].ack({ ok: false, error: { code: 'upstream_unavailable', message: 'busy', fatal: false, retryable: true, retryAfterMs: 1500 } });
    await assert.rejects(stream.started, (error) => {
      assert.equal(error.retryAfterMs, 1500);
      assert.ok(!(error instanceof PhotonStopped));
      return true;
    });
    assert.equal(sockets[0].connected, false);
  });

  it('stops for good on an error Photon says retrying will not fix', async () => {
    const { io, sockets } = fakeIo();
    const photon = await client({ io });
    const stream = photon.events({ startSeq: 3 });
    await tick();
    sockets[0].ack({ ok: true, startSeq: 3 });
    await stream.started;
    sockets[0].serve('delivery_error', { code: 'protocol_violation', message: 'api_version_retired', fatal: true, retryable: false });
    await assert.rejects(async () => {
      for await (const delivery of stream) {
        assert.fail(`unexpected ${delivery.seq}`);
      }
    }, (error) => error instanceof PhotonStopped && /protocol_violation/.test(error.message));
  });

  it('carries on after an error that is neither fatal nor about deliveries', async () => {
    const { io, sockets } = fakeIo();
    const photon = await client({ io });
    const stream = photon.events({ startSeq: 1 });
    await tick();
    sockets[0].ack({ ok: true, startSeq: 1 });
    await stream.started;
    sockets[0].serve('delivery_error', { code: 'subscribe_repeated', message: 'already', fatal: false, retryable: false });
    sockets[0].serve('delivery', { id: 'pho_evt_5' }, { seq: 5 });
    for await (const delivery of stream) {
      assert.equal(delivery.seq, 5);
      await stream.close();
    }
  });

  it('ignores a delivery without a usable cursor', async () => {
    const { io, sockets } = fakeIo();
    const photon = await client({ io });
    const stream = photon.events({ startSeq: 1 });
    await tick();
    sockets[0].ack({ ok: true, startSeq: 1 });
    await stream.started;
    sockets[0].serve('delivery', { id: 'pho_evt_x' }, { seq: 'nope' });
    sockets[0].serve('delivery', { id: 'pho_evt_6' }, { seq: 6 });
    for await (const delivery of stream) {
      assert.equal(delivery.seq, 6);
      await stream.close();
    }
  });

  it('fails the start when the connection is refused, and says why', async () => {
    const { io, sockets } = fakeIo();
    const photon = await client({ io });
    const stream = photon.events({ startSeq: 0 });
    await tick();
    sockets[0].serve('connect_error', new Error('websocket error'));
    await assert.rejects(stream.started, /could not connect to Photon's event stream: websocket error/);
  });
});
