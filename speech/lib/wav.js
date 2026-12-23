/**
 * The audio on the wire is raw PCM: 16-bit little-endian, 16 000 Hz, mono,
 * no header. WAV is only for files: whisper.cpp reads one, macOS `say`
 * writes one, and the simulator saves what it hears as one.
 */

export const SAMPLE_RATE = 16_000;
export const BYTES_PER_SECOND = SAMPLE_RATE * 2;

/** A WAV file around raw 16-bit mono PCM. */
export const wavFromPcm = (pcm, sampleRate = SAMPLE_RATE) => {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
};

/**
 * The PCM inside a WAV file, found by walking its chunks rather than by
 * assuming a 44-byte header: `say` writes extra chunks before `data`.
 * Refuses anything but 16-bit mono PCM, and names what it found.
 */
export const pcmFromWav = (file) => {
  if (file.length < 12 || file.toString('ascii', 0, 4) !== 'RIFF' || file.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not a WAV file');
  }
  let format;
  let offset = 12;
  while (offset + 8 <= file.length) {
    const id = file.toString('ascii', offset, offset + 4);
    const size = file.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      format = {
        encoding: file.readUInt16LE(body),
        channels: file.readUInt16LE(body + 2),
        sampleRate: file.readUInt32LE(body + 4),
        bits: file.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      if (!format) {
        throw new Error('WAV data comes before its format');
      }
      // 0xFFFE is WAVE_FORMAT_EXTENSIBLE, which `say` may write for plain PCM.
      if ((format.encoding !== 1 && format.encoding !== 0xfffe) || format.channels !== 1 || format.bits !== 16) {
        throw new Error(`WAV is ${format.bits}-bit, ${format.channels} channel(s), encoding ${format.encoding}; expected 16-bit mono PCM`);
      }
      // A writer that never went back to fill in the size leaves 0 or ~0.
      const end = size === 0 || size === 0xffffffff ? file.length : Math.min(file.length, body + size);
      return { pcm: file.subarray(body, end - ((end - body) % 2)), sampleRate: format.sampleRate };
    }
    offset = body + size + (size % 2);
  }
  throw new Error('WAV has no data chunk');
};

/**
 * 16-bit mono PCM at another rate, by linear interpolation. Enough for
 * speech going down to 16 kHz (OpenAI's speech is 24 kHz); not a mastering
 * resampler.
 */
export const resample = (pcm, from, to) => {
  if (from === to) {
    return pcm;
  }
  const input = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length - (pcm.length % 2)));
  const length = Math.floor((input.length * to) / from);
  const output = Buffer.alloc(length * 2);
  const step = from / to;
  for (let index = 0; index < length; index += 1) {
    const position = index * step;
    const left = Math.floor(position);
    const right = Math.min(left + 1, input.length - 1);
    const fraction = position - left;
    const value = Math.round(input[left] * (1 - fraction) + input[right] * fraction);
    output.writeInt16LE(Math.max(-32768, Math.min(32767, value)), index * 2);
  }
  return output;
};

/** A sine tone, for the fake speech provider and tests. */
export const tone = ({ seconds = 0.5, hz = 440, sampleRate = SAMPLE_RATE, volume = 0.3 } = {}) => {
  const samples = Math.round(seconds * sampleRate);
  const out = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index += 1) {
    out.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * index) / sampleRate) * 32767 * volume), index * 2);
  }
  return out;
};
