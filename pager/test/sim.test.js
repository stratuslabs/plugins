import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { pcmFromWav, tone, wavFromPcm } from '@stratusagent/speech';
import { startPager, tempDir } from './helpers.js';

const SIM = fileURLToPath(new URL('../bin/pager-sim.js', import.meta.url));
const CLI = fileURLToPath(new URL('../bin/pager-setup.js', import.meta.url));

const run = (file, args, env = {}) => new Promise((resolve) => {
  execFile(process.execPath, [file, ...args], { env: { ...process.env, ...env }, timeout: 20_000 }, (error, stdout, stderr) => {
    resolve({ code: error ? error.code : 0, stdout, stderr });
  });
});

test('pager-sim streams a WAV as a turn, prints every frame and saves the speech', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  pager.gateway.reply = () => 'Acme has the quote.';
  const dir = await tempDir();
  const wav = path.join(dir, 'question.wav');
  await writeFile(wav, wavFromPcm(tone({ seconds: 1.2 })));
  const result = await run(SIM, ['--url', pager.url, '--device', 'pager-1', '--wav', wav, '--turn-id', 'sim-turn-1', '--out-dir', dir, '--exit-after-turn'], { PAGER_TOKEN: pager.tokens['pager-1'] });
  assert.equal(result.code, 0, result.stderr);
  for (const type of ['welcome', 'transcript', 'state', 'reply', 'speak.start', 'speak.end']) {
    assert.match(result.stdout, new RegExp(`< \\{"type":"${type.replace('.', '\\.')}"`), `printed ${type}`);
  }
  assert.match(result.stdout, /> <38400 bytes of audio>/);
  assert.match(result.stdout, /"screen":"Acme has the quote\."/);
  const saved = pcmFromWav(await readFile(path.join(dir, 'out-sim-turn-1.wav')));
  assert.equal(saved.pcm.length, 64_000, 'the fake speech, all of it');
  assert.equal(pager.gateway.dispatches[0].idempotencyKey, 'pager:pager-1:sim-turn-1');
});

test('pager-sim --wake sends one wake after the welcome and saves the greeting', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  pager.gateway.reply = () => 'Morning.';
  const dir = await tempDir();
  const result = await run(SIM, ['--url', pager.url, '--device', 'pager-1', '--wake', '--out-dir', dir, '--exit-after-turn'], { PAGER_TOKEN: pager.tokens['pager-1'] });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /> \{"type":"wake","turnId":"w[A-Za-z0-9_-]+","agentId":"blair","reason":"power_on"\}/);
  assert.match(result.stdout, /"screen":"Morning\."/);
  assert.equal(pager.gateway.dispatches.length, 1);
  assert.match(pager.gateway.dispatches[0].userMessage, /^\(Not something anyone said: the pager was just switched on\./);
});

test('pager-sim answers an approval and acknowledges alerts', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  const dir = await tempDir();
  const wav = path.join(dir, 'question.wav');
  await writeFile(wav, wavFromPcm(tone({ seconds: 0.4 })));
  pager.gateway.reply = () => new Promise((resolve) => {
    pager.gateway.requestApproval({ requestId: 'req-sim', agentId: 'blair', call: { toolName: 'message.send', input: { to: 'C1' } } });
    const check = setInterval(() => {
      if (!pager.gateway.pendingApprovals.has('req-sim')) {
        clearInterval(check);
        resolve('Sent.');
      }
    }, 10);
  });
  const outbound = await pager.adapter.resolveOutbound({ agentId: 'blair', to: 'pager-1' });
  await outbound.post('Heads up: Sam replied.');
  const result = await run(SIM, ['--url', pager.url, '--device', 'pager-1', '--wav', wav, '--answer', 'approve', '--out-dir', dir, '--exit-after-turn'], { PAGER_TOKEN: pager.tokens['pager-1'] });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /> \{"type":"approval\.answer","approvalId":"req-sim","decision":"approve"\}/);
  assert.match(result.stdout, /"outcome":"approved"/);
  assert.match(result.stdout, /> \{"type":"alert\.ack"/);
  assert.equal(pager.gateway.resolutions[0].actor, 'pager:pager-1');
});

test('pager-sim says so when the token is refused', async (t) => {
  const pager = await startPager();
  t.after(() => pager.adapter.stop());
  const result = await run(SIM, ['--url', pager.url, '--device', 'pager-1'], { PAGER_TOKEN: 'wrong' });
  assert.equal(result.code, 2);
  assert.match(result.stderr, /refused the connection: HTTP 401/);
});

test('pager-setup token prints a 32-byte token once and the config entry with only its hash', async () => {
  const result = await run(CLI, ['token', 'pager-1']);
  assert.equal(result.code, 0, result.stderr);
  const token = /^ {2}([A-Za-z0-9_-]{43})$/m.exec(result.stdout)?.[1];
  assert.ok(token, result.stdout);
  assert.equal(Buffer.from(token, 'base64url').length, 32);
  const entry = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
  const { createHash } = await import('node:crypto');
  assert.equal(entry.devices['pager-1'].tokenSha256, createHash('sha256').update(token).digest('hex'));
  assert.equal(result.stdout.split(token).length, 2, 'the token appears once');
  const bad = await run(CLI, ['token', 'bad id']);
  assert.equal(bad.code, 2);
});

test('pager-setup avatar writes a preview PNG', async () => {
  const sharp = (await import('sharp')).default;
  const dir = await tempDir();
  const source = path.join(dir, 'face.png');
  await sharp({ create: { width: 120, height: 160, channels: 3, background: { r: 90, g: 90, b: 90 } } }).png().toFile(source);
  const out = path.join(dir, 'preview.png');
  const result = await run(CLI, ['avatar', source, '--size', '40', '--focus', '0.47,0.37', '--zoom', '1.8', '--out', out]);
  assert.equal(result.code, 0, result.stderr);
  const meta = await sharp(out).metadata();
  assert.equal(meta.width, 480);
  const refused = await run(CLI, ['avatar', source, '--black', '400', '--out', out]);
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /black must be a number from 0 to 254/);
});
