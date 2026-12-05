import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { authenticate, createFailureLimiter, tokenHash } from '../lib/server.js';
import { createDeviceStore } from '../lib/store.js';
import { connectDevice, startPager, stateDir, tempDir } from './helpers.js';

const alert = (n) => ({ alertId: `a${n}`, agentId: 'blair', title: 'Blair', body: `alert ${n}`, priority: 'normal', at: new Date(0).toISOString() });

test('the alert queue: oldest dropped past the limit, kept across a restart, removed on ack, owner-only on disk', async () => {
  const stateDirectory = await tempDir();
  const store = createDeviceStore({ stateDirectory: stateDir(stateDirectory), queueLimit: 2 });
  assert.deepEqual(await store.enqueue('pager-1', alert(1)), []);
  await store.enqueue('pager-1', alert(2));
  assert.deepEqual((await store.enqueue('pager-1', alert(3))).map((a) => a.alertId), ['a1']);
  await store.setActiveAgent('pager-1', 'scout');
  const file = path.join(stateDirectory, 'devices', 'pager-1.json');
  assert.equal((await stat(file)).mode & 0o777, 0o600);

  const restarted = createDeviceStore({ stateDirectory: stateDir(stateDirectory), queueLimit: 2 });
  const state = await restarted.get('pager-1');
  assert.deepEqual(state.alerts.map((a) => a.alertId), ['a2', 'a3']);
  assert.equal(state.activeAgentId, 'scout');
  assert.equal(await restarted.acknowledge('pager-1', 'a2'), true);
  assert.equal(await restarted.acknowledge('pager-1', 'a2'), false);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).alerts.map((a) => a.alertId), ['a3']);
});

test('a state file that cannot be read starts empty, with a warning', async () => {
  const stateDirectory = await tempDir();
  await mkdir(path.join(stateDirectory, 'devices'), { recursive: true });
  await writeFile(path.join(stateDirectory, 'devices', 'pager-1.json'), '{broken');
  const warnings = [];
  const store = createDeviceStore({ stateDirectory: stateDir(stateDirectory), queueLimit: 5, warn: (line) => warnings.push(line) });
  assert.deepEqual((await store.get('pager-1')).alerts, []);
  assert.match(warnings[0], /pager-1's saved state could not be read/);
});

test('without a state directory, alerts live in memory and say so once', async () => {
  const warnings = [];
  const store = createDeviceStore({ queueLimit: 5, warn: (line) => warnings.push(line) });
  await store.enqueue('pager-1', alert(1));
  await store.enqueue('pager-2', alert(2));
  assert.equal((await store.get('pager-1')).alerts.length, 1);
  assert.equal(warnings.length, 1);
});

test('authenticate: the right token for the device, nothing else', () => {
  const token = 'x'.repeat(43);
  const devices = new Map([['pager-1', { id: 'pager-1', tokenSha256: tokenHash(token) }]]);
  assert.equal(authenticate(devices, 'pager-1', token)?.id, 'pager-1');
  assert.equal(authenticate(devices, 'pager-1', `${token}y`), undefined, 'a longer token');
  assert.equal(authenticate(devices, 'pager-1', 'short'), undefined);
  assert.equal(authenticate(devices, 'pager-2', token), undefined, 'an unknown device');
  assert.equal(authenticate(devices, 'pager-1', undefined), undefined);
  assert.equal(authenticate(devices, undefined, token), undefined);
  // An unknown device is compared against the zero hash, so it costs the
  // same constant-time comparison; the empty token never matches it.
  assert.equal(authenticate(new Map([['p', { id: 'p', tokenSha256: '0'.repeat(64) }]]), 'p', ''), undefined);
});

test('the failure limiter blocks an address for the rest of its window', () => {
  let now = 0;
  const limiter = createFailureLimiter({ limit: 3, windowMs: 1000, now: () => now });
  limiter.fail('10.0.0.5');
  limiter.fail('10.0.0.5');
  assert.equal(limiter.blocked('10.0.0.5'), false);
  limiter.fail('10.0.0.5');
  assert.equal(limiter.blocked('10.0.0.5'), true);
  assert.equal(limiter.blocked('10.0.0.6'), false);
  now = 1000;
  assert.equal(limiter.blocked('10.0.0.5'), false);
});

const upgrade = (url, headers) => new Promise((resolve, reject) => {
  const target = new URL(url.replace('ws://', 'http://'));
  const request = http.request({ host: target.hostname, port: target.port, path: target.pathname, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } });
  request.on('response', (response) => resolve(response.statusCode));
  request.on('upgrade', (response, socket) => {
    socket.destroy();
    resolve(101);
  });
  request.on('error', reject);
  request.end();
});

test('the server: 401 before upgrading for a bad or unknown pair, 404 elsewhere, 426 without an upgrade, 429 once an address keeps failing', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  const good = { authorization: `Bearer ${pager.tokens['pager-1']}`, 'x-pager-device': 'pager-1' };
  assert.equal(await upgrade(pager.url, good), 101);
  assert.equal(await upgrade(pager.url, { ...good, authorization: `Bearer ${pager.tokens['pager-2']}` }), 401, "another device's token");
  assert.equal(await upgrade(pager.url, { ...good, 'x-pager-device': 'pager-9' }), 401);
  assert.equal(await upgrade(pager.url, { 'x-pager-device': 'pager-1' }), 401, 'no token');
  assert.equal(await upgrade(pager.url.replace('/v1/device', '/v2/device'), good), 404);
  const plain = await new Promise((resolve) => http.get(pager.url.replace('ws://', 'http://'), (response) => resolve(response.statusCode)));
  assert.equal(plain, 426);
  for (let i = 0; i < 10; i += 1) {
    await upgrade(pager.url, { ...good, authorization: 'Bearer wrong' });
  }
  assert.equal(await upgrade(pager.url, good), 429, 'even the right pair, until the window passes');
  assert.ok(pager.warnings.some((line) => /refused a device connection from 127\.0\.0\.1/.test(line)));
  assert.ok(pager.warnings.every((line) => !line.includes(pager.tokens['pager-1'])), 'tokens are never logged');
});

test('a device connects with its token and gets its welcome', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-2', pager.tokens['pager-2']);
  assert.equal((await device.next('welcome')).activeAgentId, 'scout');
  await device.close();
});
