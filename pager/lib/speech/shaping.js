/**
 * Speech shaped for the pager's tiny speaker, whatever made it: a high-pass
 * filter at about 250 Hz, because the speaker can't reproduce bass and at
 * full volume bass only distorts it, then light compression, so quiet
 * syllables stay audible without the loud ones clipping.
 *
 * Stateful and streaming: `shape(chunk)` takes 16-bit mono PCM in any
 * chunk sizes (an odd byte waits for its partner) and gives back the same
 * number of samples, so the output of a stream equals the output of the
 * whole buffer.
 */

export const DEFAULT_HIGH_PASS_HZ = 250;

/** RBJ cookbook second-order high-pass, Q 0.707 (Butterworth). */
const highPassCoefficients = (cutoff, sampleRate) => {
  const w0 = (2 * Math.PI * cutoff) / sampleRate;
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const cos = Math.cos(w0);
  const a0 = 1 + alpha;
  return {
    b0: (1 + cos) / 2 / a0,
    b1: -(1 + cos) / a0,
    b2: (1 + cos) / 2 / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
  };
};

/**
 * `{ highPassHz, compress, sampleRate }`: `highPassHz` 0 skips the filter,
 * `compress` false skips the compressor. Both default on.
 */
export const createSpeakerShaper = ({ highPassHz = DEFAULT_HIGH_PASS_HZ, compress = true, sampleRate = 16_000 } = {}) => {
  const filter = highPassHz > 0 ? highPassCoefficients(highPassHz, sampleRate) : undefined;
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  // Compressor: -20 dBFS threshold, 2.5:1, 5 ms attack, 120 ms release,
  // +4 dB make-up. Light on purpose: it evens speech out, it doesn't pump.
  const threshold = 10 ** (-20 / 20);
  const ratio = 2.5;
  const makeUp = 10 ** (4 / 20);
  const attack = 1 - Math.exp(-1 / (0.005 * sampleRate));
  const release = 1 - Math.exp(-1 / (0.12 * sampleRate));
  let envelope = 0;
  let carry;

  return (chunk) => {
    let bytes = carry ? Buffer.concat([carry, chunk]) : chunk;
    carry = undefined;
    if (bytes.length % 2 === 1) {
      carry = bytes.subarray(bytes.length - 1);
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    const out = Buffer.alloc(bytes.length);
    for (let offset = 0; offset < bytes.length; offset += 2) {
      let sample = bytes.readInt16LE(offset) / 32768;
      if (filter) {
        const y = filter.b0 * sample + filter.b1 * x1 + filter.b2 * x2 - filter.a1 * y1 - filter.a2 * y2;
        x2 = x1;
        x1 = sample;
        y2 = y1;
        y1 = y;
        sample = y;
      }
      if (compress) {
        const level = Math.abs(sample);
        envelope += (level > envelope ? attack : release) * (level - envelope);
        const gain = envelope > threshold ? (threshold * (envelope / threshold) ** (1 / ratio)) / envelope : 1;
        sample *= gain * makeUp;
      }
      out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sample * 32768))), offset);
    }
    return out;
  };
};
