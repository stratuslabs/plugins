#!/usr/bin/env node
/**
 * pager-setup token <deviceId>
 *   Makes a device token: 32 random bytes, base64url. Prints the token once,
 *   to flash into the device, and the config entry that holds only its
 *   SHA-256. The token is not stored anywhere.
 *
 * pager-setup avatar <file-or-url> [--size 128] [--black 50] [--gamma 0.8]
 *   [--focus 0.5,0.4] [--zoom 1.0] [--small-zoom 1.8] [--background white] [--epaper] --out preview.png
 *   Converts an image the way the plugin does and writes the 1-bit result,
 *   scaled up, as dark ink on light grey paper, so an avatar can be tuned
 *   without a device. --epaper treats the image as art drawn for e-paper.
 */
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { fetchSource } from '../lib/avatars/index.js';
import { convertAvatar, previewPng } from '../lib/avatars/convert.js';
import { DEVICE_ID, parseTuning } from '../lib/config.js';
import { tokenHash } from '../lib/server.js';

const USAGE = `Usage:
  pager-setup token <deviceId>
  pager-setup avatar <file-or-url> [--size 128] [--black 50] [--gamma 0.8] [--focus 0.5,0.4] [--zoom 1.0] [--small-zoom 1.8] [--background white] [--epaper] --out preview.png`;

const die = (message) => {
  process.stderr.write(`pager-setup: ${message}\n`);
  process.exit(2);
};

const token = (deviceId) => {
  if (!deviceId || !DEVICE_ID.test(deviceId)) {
    die('a device id is 1 to 32 letters, digits, - or _.');
  }
  const value = randomBytes(32).toString('base64url');
  const entry = { devices: { [deviceId]: { tokenSha256: tokenHash(value), agents: ['<agentId>'] } } };
  process.stdout.write(`Token for ${deviceId} (shown once; flash it into the device, then clear your scrollback):\n\n  ${value}\n\n`);
  process.stdout.write(`Add this to the "@stratusagent/plugin-pager" block of ~/.stratus/config.json, with the agents it may talk to:\n\n${JSON.stringify(entry, null, 2)}\n`);
};

const avatar = async (args) => {
  const options = { size: 128, epaper: false };
  const tuning = {};
  let source;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = () => {
      const next = args[index + 1];
      if (next === undefined) die(`${arg} needs a value.`);
      index += 1;
      return next;
    };
    const num = () => {
      const raw = value();
      const parsed = Number(raw);
      if (!Number.isFinite(parsed)) die(`${arg} needs a number; got ${raw}.`);
      return parsed;
    };
    switch (arg) {
      case '--size': options.size = num(); break;
      case '--black': tuning.black = num(); break;
      case '--gamma': tuning.gamma = num(); break;
      case '--zoom': tuning.zoom = num(); break;
      case '--small-zoom': tuning.smallZoom = num(); break;
      case '--focus': tuning.focus = value().split(',').map(Number); break;
      case '--background': tuning.background = value(); break;
      case '--epaper': options.epaper = true; break;
      case '--out': options.out = value(); break;
      default:
        if (arg.startsWith('--') || source !== undefined) die(`unexpected ${arg}.\n${USAGE}`);
        source = arg;
    }
  }
  if (!source || !options.out) die(USAGE);
  if (!Number.isInteger(options.size) || options.size < 8 || options.size > 200) die('--size must be a whole number from 8 to 200.');
  let parsedTuning;
  try {
    parsedTuning = parseTuning(tuning, 'tuning');
  } catch (error) {
    die(error.message.replace(/^plugin-pager: /, ''));
  }
  const where = /^https?:\/\//i.test(source) || isAbsolute(source) ? source : resolve(source);
  const bytes = await fetchSource(where).catch((error) => die(error.message));
  const bitmaps = await convertAvatar(bytes, { kind: options.epaper ? 'epaper' : 'color', sizes: [options.size], tuning: parsedTuning });
  const png = await previewPng(bitmaps.get(options.size), options.size);
  await writeFile(options.out, png);
  process.stdout.write(`Wrote ${options.out}: ${options.size}x${options.size} as the device will draw it, scaled up.\n`);
};

const [command, ...rest] = process.argv.slice(2);
if (command === 'token' && rest.length === 1) {
  token(rest[0]);
} else if (command === 'avatar') {
  await avatar(rest);
} else {
  process.stderr.write(`${USAGE}\n`);
  process.exit(command === '--help' || command === '-h' ? 0 : 2);
}
