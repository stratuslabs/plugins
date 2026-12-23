/**
 * Speech on the daemon's own Mac: nothing leaves the machine.
 *
 * Speech-to-text runs whisper.cpp's `whisper-cli` on a model the operator
 * downloaded; text-to-speech runs macOS `say`. Both work on files, which
 * live in a private temporary directory (mode 0700) and are deleted when
 * the call ends, failed or not. Audio is never kept.
 *
 * `run(file, args, { timeoutMs })` replaces the process runner for tests.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pcmFromWav, resample, SAMPLE_RATE, wavFromPcm } from './wav.js';

export const DEFAULT_TIMEOUT_MS = 60_000;

/** Runs a program without a shell. Rejects with its exit and the tail of what it said on stderr. */
export const runProgram = (file, args, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
    if (error) {
      const how = error.code === 'ENOENT'
        ? `${file} is not installed or not on the daemon's PATH`
        : error.killed ? `${file} took longer than ${Math.round(timeoutMs / 1000)} s` : `${file} exited with ${error.code ?? error.signal}`;
      const said = String(stderr ?? '').trim().split('\n').slice(-2).join(' ').slice(0, 200);
      reject(new Error(said ? `${how}: ${said}` : how));
      return;
    }
    resolve({ stdout, stderr });
  });
});

const expandHome = (path) => (path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);

/** A private directory for one call's files, removed whatever happens. */
const withScratch = async (work, base = tmpdir()) => {
  const dir = await mkdtemp(join(base, 'stratus-speech-'));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

export const createLocalStt = (settings, { run = runProgram, scratchBase } = {}) => {
  const binary = settings.binary ?? 'whisper-cli';
  const model = expandHome(settings.model);
  const timeoutMs = settings.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return async (pcm, { language } = {}) => withScratch(async (dir) => {
    const input = join(dir, 'utterance.wav');
    const base = join(dir, 'transcript');
    await writeFile(input, wavFromPcm(pcm), { mode: 0o600 });
    await run(binary, ['-m', model, '-f', input, '-l', language ?? settings.language ?? 'en', '-nt', '-np', '-otxt', '-of', base], { timeoutMs });
    const text = await readFile(`${base}.txt`, 'utf8');
    return { text: text.replace(/\s+/g, ' ').trim() };
  }, scratchBase);
};

/**
 * `pickVoice(agentId)` names the voice for an agent whose config gives none
 * (lib/speech/voices.js); without it, say's own default speaks.
 */
export const createLocalTts = (settings, { run = runProgram, scratchBase, pickVoice } = {}) => {
  const binary = settings.binary ?? 'say';
  const timeoutMs = settings.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return async (text, { agentId, voice } = {}) => withScratch(async (dir) => {
    // The text goes in a file, never on the command line, so a reply that
    // starts with a dash can't be read as an option.
    const input = join(dir, 'reply.txt');
    const output = join(dir, 'reply.wav');
    await writeFile(input, text, { mode: 0o600 });
    const chosen = voice ?? settings.voice ?? (pickVoice && agentId ? await pickVoice(agentId) : undefined);
    await run(binary, ['-o', output, `--data-format=LEI16@${SAMPLE_RATE}`, ...(chosen ? ['-v', chosen] : []), '-f', input], { timeoutMs });
    const { pcm, sampleRate } = pcmFromWav(await readFile(output));
    return resample(pcm, sampleRate, SAMPLE_RATE);
  }, scratchBase);
};
