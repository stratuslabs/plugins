/**
 * Speech for tests and the simulator: no model, no network.
 *
 * Speech-to-text knows the WAV files in `fixtures` (a directory): each
 * `name.wav` with a `name.txt` beside it is heard as that text, matched by
 * its audio. Silence is heard as nothing. Any other audio is heard as a
 * sentence saying how long it was, so a turn still runs.
 *
 * Text-to-speech answers with a short tone.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BYTES_PER_SECOND, pcmFromWav, tone } from '../wav.js';

const digest = (pcm) => createHash('sha256').update(pcm).digest('hex');

export const createFakeStt = (settings = {}) => {
  let known;
  const load = async () => {
    const map = new Map();
    if (settings.fixtures) {
      for (const name of await readdir(settings.fixtures)) {
        if (!name.endsWith('.wav')) continue;
        const text = await readFile(join(settings.fixtures, name.replace(/\.wav$/, '.txt')), 'utf8').catch(() => undefined);
        if (text === undefined) continue;
        const { pcm } = pcmFromWav(await readFile(join(settings.fixtures, name)));
        map.set(digest(pcm), text.trim());
      }
    }
    return map;
  };
  return async (pcm) => {
    known ??= await load();
    const text = known.get(digest(pcm));
    if (text !== undefined) {
      return { text };
    }
    if (pcm.length === 0 || pcm.every((byte) => byte === 0)) {
      return { text: '' };
    }
    return { text: `This is ${(pcm.length / BYTES_PER_SECOND).toFixed(1)} seconds of audio the fake transcriber does not know.` };
  };
};

export const createFakeTts = () => async () => tone({ seconds: 0.5 });
