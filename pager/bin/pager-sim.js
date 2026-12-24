#!/usr/bin/env node
/**
 * pager-sim: a pager device in a terminal, speaking protocol v1
 * (PROTOCOL.md) to the real plugin. The firmware is checked against what
 * this does, so it follows the document and nothing else.
 *
 *   PAGER_TOKEN=<token> pager-sim --device pager-1 [--url ws://127.0.0.1:8787/v1/device]
 *     [--wav question.wav] [--agent blair] [--turn-id <id>] [--out-dir .]
 *     [--sizes 200,40] [--answer approve|deny] [--wake] [--exit-after-turn] [--raw]
 *
 * It connects with the token (PAGER_TOKEN, or --token-file <path>; --token
 * works too but lands in shell history), sends `hello`, prints every JSON
 * frame it gets (`<`), and acknowledges each alert. With --wav it streams
 * that WAV file (16 kHz, mono, 16-bit) as one push-to-talk turn and saves
 * the reply's speech to out-<turnId>.wav. Approvals are answered from the
 * keyboard (`a` approves, `d` denies the newest), or with --answer. With
 * --wake it sends `wake` after the welcome, as a pager just switched on
 * does, and saves the greeting's speech the same way.
 *
 * At the prompt: `talk <file.wav> [agentId]`, `select <agentId>`, `a`,
 * `d`, `quit`.
 */
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import WebSocket from 'ws';
import { pcmFromWav, SAMPLE_RATE, wavFromPcm } from '@stratusagent/speech';

const FRAME_BYTES = 640; // 20 ms of 16 kHz 16-bit mono, as the device sends

const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const has = (name) => args.includes(name);

const die = (message) => {
  process.stderr.write(`pager-sim: ${message}\n`);
  process.exit(2);
};

const url = flag('--url') ?? 'ws://127.0.0.1:8787/v1/device';
const deviceId = flag('--device') ?? die('--device <id> is required.');
const token = process.env.PAGER_TOKEN
  ?? (flag('--token-file') ? (await readFile(flag('--token-file'), 'utf8')).trim() : undefined)
  ?? flag('--token')
  ?? die('set PAGER_TOKEN, or pass --token-file <path>.');
const outDir = flag('--out-dir') ?? '.';
const sizes = (flag('--sizes') ?? '200,40').split(',').map(Number).filter((size) => Number.isInteger(size) && size > 0);
const answerWith = flag('--answer');
const exitAfterTurn = has('--exit-after-turn');
const raw = has('--raw');

const newTurnId = () => randomBytes(8).toString('base64url');
const send = (frame) => {
  process.stdout.write(`> ${JSON.stringify(frame)}\n`);
  socket.send(JSON.stringify(frame));
};

/** A frame for printing: avatar bitmaps shown as their size unless --raw. */
const printable = (frame) => {
  if (raw || !Array.isArray(frame.agents)) return frame;
  return {
    ...frame,
    agents: frame.agents.map((agent) => ({
      ...agent,
      avatar: agent.avatar?.bitmaps
        ? { ...agent.avatar, bitmaps: Object.fromEntries(Object.entries(agent.avatar.bitmaps).map(([size, b64]) => [size, `<${Buffer.from(b64, 'base64').length} bytes>`])) }
        : agent.avatar,
    })),
  };
};

let activeAgentId;
let speaking; // { turnId, chunks, bytes }
const pendingApprovals = [];
let turnsRunning = 0;
let woke = false; // a real power-on greets once, not at every reconnect

const talk = async (file, agentId = activeAgentId, turnId = flag('--turn-id') ?? newTurnId()) => {
  const { pcm, sampleRate } = pcmFromWav(await readFile(file));
  if (sampleRate !== SAMPLE_RATE) {
    throw new Error(`${file} is ${sampleRate} Hz; the device sends ${SAMPLE_RATE} Hz.`);
  }
  turnsRunning += 1;
  send({ type: 'listen.start', turnId, agentId });
  for (let offset = 0; offset < pcm.length; offset += FRAME_BYTES) {
    socket.send(pcm.subarray(offset, offset + FRAME_BYTES), { binary: true });
  }
  process.stdout.write(`> <${pcm.length} bytes of audio>\n`);
  send({ type: 'listen.stop', turnId });
};

const turnEnded = () => {
  turnsRunning = Math.max(0, turnsRunning - 1);
  if (exitAfterTurn && turnsRunning === 0) {
    socket.close(1000);
  }
};

const answer = (decision) => {
  const approvalId = pendingApprovals.pop();
  if (!approvalId) {
    process.stdout.write('(no approval is waiting)\n');
    return;
  }
  send({ type: 'approval.answer', approvalId, decision });
};

const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}`, 'x-pager-device': deviceId } });

socket.on('unexpected-response', (request, response) => {
  die(`the plugin refused the connection: HTTP ${response.statusCode}`);
});
socket.on('error', (error) => die(error.message));

socket.on('open', () => {
  send({ type: 'hello', protocol: 1, fw: 'pager-sim', screen: { w: 200, h: 200, bpp: 1 }, avatarSizes: sizes });
});

socket.on('message', async (data, isBinary) => {
  if (isBinary) {
    if (speaking) {
      speaking.chunks.push(Buffer.from(data));
      speaking.received += data.length;
    }
    return;
  }
  const frame = JSON.parse(data.toString('utf8'));
  process.stdout.write(`< ${JSON.stringify(printable(frame))}\n`);
  switch (frame.type) {
    case 'welcome': {
      activeAgentId = flag('--agent') ?? frame.activeAgentId;
      if (has('--wake') && !woke) {
        woke = true;
        turnsRunning += 1;
        send({ type: 'wake', turnId: `w${newTurnId()}`, agentId: activeAgentId, reason: 'power_on' });
        break;
      }
      const wav = flag('--wav');
      if (wav) {
        await talk(wav, activeAgentId).catch((error) => die(error.message));
      }
      break;
    }
    case 'speak.start':
      speaking = { turnId: frame.turnId, chunks: [], received: 0, bytes: frame.bytes };
      break;
    case 'speak.end': {
      if (speaking?.turnId === frame.turnId) {
        const file = join(outDir, `out-${frame.turnId}.wav`);
        await writeFile(file, wavFromPcm(Buffer.concat(speaking.chunks)));
        process.stdout.write(`(saved ${speaking.received} of ${speaking.bytes} bytes of speech to ${file})\n`);
        speaking = undefined;
      }
      break;
    }
    case 'state':
      if (frame.state === 'idle') turnEnded();
      break;
    case 'error':
      if (frame.turnId) turnEnded();
      break;
    case 'alert':
      send({ type: 'alert.ack', alertId: frame.alertId });
      break;
    case 'approval.request':
      pendingApprovals.push(frame.approvalId);
      if (answerWith === 'approve' || answerWith === 'deny') {
        answer(answerWith);
      } else {
        process.stdout.write('(a approves, d denies)\n');
      }
      break;
    case 'approval.resolved': {
      const index = pendingApprovals.indexOf(frame.approvalId);
      if (index >= 0) pendingApprovals.splice(index, 1);
      break;
    }
    default:
  }
});

socket.on('close', (code) => {
  process.stdout.write(`(closed ${code})\n`);
  process.exit(code === 1000 || code === 1005 ? 0 : 1);
});

if (!exitAfterTurn) {
  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    const [command, ...rest] = line.trim().split(/\s+/);
    if (command === 'a') answer('approve');
    else if (command === 'd') answer('deny');
    else if (command === 'select' && rest[0]) {
      activeAgentId = rest[0];
      send({ type: 'agent.select', agentId: rest[0] });
    } else if (command === 'talk' && rest[0]) {
      talk(rest[0], rest[1] ?? activeAgentId).catch((error) => process.stdout.write(`(${error.message})\n`));
    } else if (command === 'quit') socket.close(1000);
    else if (command) process.stdout.write('(talk <file.wav> [agentId], select <agentId>, a, d, quit)\n');
  });
}
