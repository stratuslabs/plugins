/**
 * An agent's avatar as a 1-bit bitmap for e-paper. The device never decodes
 * an image: it gets bits, row-major, 8 pixels to a byte, most significant
 * bit first, 1 = black (ink). A row whose width is not a multiple of 8 is
 * padded with white bits to a whole byte.
 *
 * Two kinds of source (see PROTOCOL.md, Avatars):
 *
 * - `epaper`: art drawn for e-paper. Alpha goes onto white and the art is
 *   thresholded at 128, undithered; an exact integer upscale of 200x200 is
 *   box-downscaled first. Sizes below 200 go through the color pipeline
 *   from the crop on.
 * - `color`: any image, through the reference pipeline: alpha onto black
 *   (with `background: "white"`, a cut-out's transparency ends on paper),
 *   a square crop around `focus`, Rec. 601 gray, Lanczos resize,
 *   auto-contrast cutting 1% at each end, levels at `black`, gamma, and
 *   Atkinson dithering at 128.
 *
 * Decoding, crop and resize are sharp's; every step after the resize is a
 * pure function here, so each is tested on a few pixels. Output is close to
 * the Python reference, not bit-identical: resamplers differ slightly and
 * dithering amplifies that.
 */
import sharp from 'sharp';

export const MAX_SIZE = 200;
export const EPAPER_SIZE = 200;
/** Above this, a decode is refused: a 5 MB file can still claim a huge canvas. */
export const MAX_INPUT_PIXELS = 25_000_000;
/** Sizes at or below this use `smallZoom`: a full portrait at 40 px loses the face. */
export const SMALL_SIZE = 64;

export const zoomFor = (size, tuning) => (size > SMALL_SIZE ? tuning.zoom : tuning.smallZoom);

/** Rec. 601 luma of interleaved RGB (or the value itself for one channel), as floats. */
export const luma = (data, channels) => {
  const pixels = data.length / channels;
  const out = new Float64Array(pixels);
  for (let index = 0; index < pixels; index += 1) {
    const at = index * channels;
    out[index] = channels >= 3 ? 0.299 * data[at] + 0.587 * data[at + 1] + 0.114 * data[at + 2] : data[at];
  }
  return out;
};

/**
 * The square to crop: side `min(w, h) / zoom`, centred on `focus`
 * (fractions of width and height), moved to sit inside the image.
 */
export const cropBox = (width, height, focus, zoom) => {
  const side = Math.max(1, Math.min(width, height, Math.round(Math.min(width, height) / zoom)));
  const clamp = (centre, extent) => Math.min(Math.max(0, Math.round(centre - side / 2)), extent - side);
  return { left: clamp(focus[0] * width, width), top: clamp(focus[1] * height, height), width: side, height: side };
};

/**
 * Auto-contrast cutting `cutoff` percent of pixels at each end of the
 * histogram, the way PIL's `ImageOps.autocontrast(cutoff=1)` does, then
 * stretching what is left to 0-255. A flat image is left alone. With
 * `counted`, only the pixels it says yes to make the histogram (a cut-out's
 * subject, not its transparent backdrop); the stretch applies to all.
 */
export const autoContrast = (values, cutoff = 1, counted = () => true) => {
  const histogram = new Array(256).fill(0);
  let total = 0;
  values.forEach((value, index) => {
    if (!counted(index)) return;
    histogram[Math.max(0, Math.min(255, Math.round(value)))] += 1;
    total += 1;
  });
  const cut = Math.floor((total * cutoff) / 100);
  let remaining = cut;
  for (let level = 0; level < 256 && remaining > 0; level += 1) {
    const taken = Math.min(histogram[level], remaining);
    histogram[level] -= taken;
    remaining -= taken;
  }
  remaining = cut;
  for (let level = 255; level >= 0 && remaining > 0; level -= 1) {
    const taken = Math.min(histogram[level], remaining);
    histogram[level] -= taken;
    remaining -= taken;
  }
  const low = histogram.findIndex((count) => count > 0);
  const high = 255 - [...histogram].reverse().findIndex((count) => count > 0);
  if (low < 0 || high <= low) {
    return Float64Array.from(values);
  }
  const scale = 255 / (high - low);
  return Float64Array.from(values, (value) => Math.max(0, Math.min(255, (value - low) * scale)));
};

/** Levels: at or below `black` is 0, and the rest stretches to 0-255. */
export const levels = (values, black) => Float64Array.from(values, (value) => (value <= black ? 0 : ((value - black) * 255) / (255 - black)));

/** `255 * (v / 255) ^ gamma`. */
export const gamma = (values, exponent) => Float64Array.from(values, (value) => 255 * (Math.max(0, value) / 255) ** exponent);

/**
 * Atkinson dithering at `threshold`, left to right and top to bottom: 1/8
 * of each pixel's error goes to (x+1, y), (x+2, y), (x-1, y+1), (x, y+1),
 * (x+1, y+1) and (x, y+2); the rest is dropped, which is what keeps
 * Atkinson's highlights clean. Returns one byte per pixel, 1 = black.
 */
export const atkinson = (values, width, height, threshold = 128) => {
  const work = Float64Array.from(values);
  const ink = new Uint8Array(width * height);
  const spread = [[1, 0], [2, 0], [-1, 1], [0, 1], [1, 1], [0, 2]];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = y * width + x;
      const old = work[at];
      const next = old < threshold ? 0 : 255;
      ink[at] = next === 0 ? 1 : 0;
      const error = (old - next) / 8;
      for (const [dx, dy] of spread) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx >= 0 && nx < width && ny < height) {
          work[ny * width + nx] += error;
        }
      }
    }
  }
  return ink;
};

/** Plain threshold, no dithering: 1 = black below `threshold`. */
export const threshold = (values, cut = 128) => Uint8Array.from(values, (value) => (value < cut ? 1 : 0));

/** Mean of each `factor` x `factor` block: an exact integer downscale. */
export const boxDownscale = (values, width, height, factor) => {
  const outWidth = width / factor;
  const outHeight = height / factor;
  const out = new Float64Array(outWidth * outHeight);
  for (let y = 0; y < outHeight; y += 1) {
    for (let x = 0; x < outWidth; x += 1) {
      let sum = 0;
      for (let dy = 0; dy < factor; dy += 1) {
        for (let dx = 0; dx < factor; dx += 1) {
          sum += values[(y * factor + dy) * width + x * factor + dx];
        }
      }
      out[y * outWidth + x] = sum / (factor * factor);
    }
  }
  return out;
};

/** Row-major, 8 pixels per byte, MSB first, 1 = black; rows padded to a byte. */
export const pack = (ink, width, height) => {
  const stride = Math.ceil(width / 8);
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (ink[y * width + x]) {
        out[y * stride + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }
  return out;
};

/** Steps 4 to 6 on gray floats: auto-contrast (over `counted` pixels), levels, gamma. */
export const tone = (gray, tuning, counted) => gamma(levels(autoContrast(gray, 1, counted), tuning.black), tuning.gamma);

/** Steps 4 to 7: the tone steps, then Atkinson. */
export const toneAndDither = (gray, size, tuning) => atkinson(tone(gray, tuning), size, size, 128);

/**
 * Transparency made paper after toning: each pixel moves toward white by
 * how transparent it is.
 */
export const ontoPaper = (toned, alpha) => Float64Array.from(toned, (value, index) => {
  const opacity = Math.max(0, Math.min(255, alpha[index])) / 255;
  return value * opacity + 255 * (1 - opacity);
});

/**
 * The source decoded once: oriented, its first frame, alpha flattened onto
 * `background`, as interleaved RGB.
 */
export const decode = async (source, background) => {
  const { data, info } = await sharp(source, { pages: 1, limitInputPixels: MAX_INPUT_PIXELS })
    .autoOrient()
    .flatten({ background })
    .toColourspace('srgb')
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
};

/** The source's alpha channel alone (255 where it has none), oriented like `decode`. */
export const decodeAlpha = async (source) => {
  const { data, info } = await sharp(source, { pages: 1, limitInputPixels: MAX_INPUT_PIXELS })
    .autoOrient()
    .ensureAlpha()
    .extractChannel(3)
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: 1 };
};

/** Steps 2 and 3: the crop, then a Lanczos resize to `size`, as gray floats. */
export const cropAndResize = async (image, size, tuning) => {
  const box = cropBox(image.width, image.height, tuning.focus, zoomFor(size, tuning));
  const { data, info } = await sharp(image.data, { raw: { width: image.width, height: image.height, channels: image.channels } })
    .extract(box)
    .resize(size, size, { kernel: 'lanczos3', fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return luma(data, info.channels);
};

/**
 * The color pipeline for one size, from a decoded image; with `alpha`, its
 * transparent parts end on paper instead of ink.
 */
const colorBitmap = async (image, size, tuning, alpha) => {
  const gray = await cropAndResize(image, size, tuning);
  if (!alpha) {
    return pack(toneAndDither(gray, size, tuning), size, size);
  }
  // The subject is toned on its own, so its range sets the contrast and
  // not the backdrop it was cut from; then the backdrop becomes paper.
  const opacity = await cropAndResize(alpha, size, tuning);
  const toned = ontoPaper(tone(gray, tuning, (index) => opacity[index] >= 128), opacity);
  return pack(atkinson(toned, size, size, 128), size, size);
};

/**
 * Bitmaps for each size, packed. `kind` is `epaper` or `color`. Sizes above
 * 200 are skipped.
 */
export const convertAvatar = async (source, { kind, sizes, tuning }) => {
  const wanted = [...new Set(sizes)].filter((size) => Number.isInteger(size) && size > 0 && size <= MAX_SIZE);
  const bitmaps = new Map();
  if (wanted.length === 0) {
    return bitmaps;
  }
  if (kind === 'epaper') {
    const image = await decode(source, '#ffffff');
    for (const size of wanted) {
      const exact = size === EPAPER_SIZE && image.width === image.height && image.width % EPAPER_SIZE === 0;
      if (exact) {
        const factor = image.width / EPAPER_SIZE;
        const gray = luma(image.data, image.channels);
        const scaled = factor === 1 ? gray : boxDownscale(gray, image.width, image.height, factor);
        bitmaps.set(size, pack(threshold(scaled, 128), size, size));
      } else {
        // Smaller than the art, or art that isn't 200 square: the
        // pipeline from the crop on, on the art as drawn (onto white).
        bitmaps.set(size, await colorBitmap(image, size, tuning));
      }
    }
    return bitmaps;
  }
  // Transparency is the background: ink by default, so a dark backdrop and
  // a cut-out read alike, or paper when the operator asks for white.
  const image = await decode(source, '#000000');
  const alpha = tuning.background === 'white' ? await decodeAlpha(source) : undefined;
  for (const size of wanted) {
    bitmaps.set(size, await colorBitmap(image, size, tuning, alpha));
  }
  return bitmaps;
};

/**
 * A preview PNG of a packed bitmap: dark ink on light grey paper, scaled
 * up by whole pixels so the dithering reads as it will on the device.
 */
export const previewPng = async (packed, size, { scale = Math.max(1, Math.floor(512 / size)), ink = [34, 34, 34], paper = [221, 221, 221] } = {}) => {
  const stride = Math.ceil(size / 8);
  const side = size * scale;
  const rgb = Buffer.alloc(side * side * 3);
  for (let y = 0; y < side; y += 1) {
    for (let x = 0; x < side; x += 1) {
      const sx = Math.floor(x / scale);
      const sy = Math.floor(y / scale);
      const black = packed[sy * stride + (sx >> 3)] & (0x80 >> (sx & 7));
      const colour = black ? ink : paper;
      const at = (y * side + x) * 3;
      rgb[at] = colour[0];
      rgb[at + 1] = colour[1];
      rgb[at + 2] = colour[2];
    }
  }
  return sharp(rgb, { raw: { width: side, height: side, channels: 3 } }).png().toBuffer();
};
