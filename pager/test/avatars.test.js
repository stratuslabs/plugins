import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { createAvatars, fetchSource, MAX_SOURCE_BYTES, sniffImage } from '../lib/avatars/index.js';
import {
  atkinson,
  autoContrast,
  boxDownscale,
  convertAvatar,
  cropBox,
  gamma,
  levels,
  luma,
  pack,
  previewPng,
  threshold,
  zoomFor,
} from '../lib/avatars/convert.js';
import { DEFAULT_TUNING } from '../lib/config.js';
import { connectDevice, startPager, stateDir, tempDir, until } from './helpers.js';

/** A PNG from a function of (x, y) giving [r, g, b, a]. */
const png = (width, height, pixel) => {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      data.set(pixel(x, y), (y * width + x) * 4);
    }
  }
  return sharp(data, { raw: { width, height, channels: 4 } }).png().toBuffer();
};

const bit = (packed, size, x, y) => (packed[y * Math.ceil(size / 8) + (x >> 3)] & (0x80 >> (x & 7))) !== 0;

test('pack: row-major, 8 pixels a byte, most significant bit first, 1 = black, rows padded to a byte', () => {
  assert.deepEqual([...pack(Uint8Array.from([1, 0, 0, 0, 0, 0, 0, 1]), 8, 1)], [0x81]);
  assert.deepEqual([...pack(Uint8Array.from([1, 1, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1]), 10, 2)], [0xc0, 0x40, 0x80, 0x40]);
  assert.equal(pack(new Uint8Array(200 * 200), 200, 200).length, 5000);
});

test('Rec. 601 luma', () => {
  assert.deepEqual([...luma(Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255]), 3)].map((v) => Math.round(v * 1000) / 1000), [76.245, 149.685, 29.07]);
  assert.deepEqual([...luma(Buffer.from([10, 20]), 1)], [10, 20]);
});

test('crop: a square of min(w, h) / zoom around focus, kept inside the image', () => {
  assert.deepEqual(cropBox(400, 300, [0.5, 0.4], 1), { left: 50, top: 0, width: 300, height: 300 });
  assert.deepEqual(cropBox(400, 300, [0.5, 0.4], 2), { left: 125, top: 45, width: 150, height: 150 });
  assert.deepEqual(cropBox(400, 300, [1, 1], 2), { left: 250, top: 150, width: 150, height: 150 });
  assert.deepEqual(cropBox(400, 300, [0, 0], 2), { left: 0, top: 0, width: 150, height: 150 });
  assert.equal(zoomFor(200, DEFAULT_TUNING), 1);
  assert.equal(zoomFor(64, DEFAULT_TUNING), 1.8);
  assert.equal(zoomFor(40, DEFAULT_TUNING), 1.8);
});

test('auto-contrast cuts 1% at each end and stretches the rest; a flat image is unchanged', () => {
  const values = Float64Array.from({ length: 100 }, (_, i) => 50 + i);
  values[0] = 0; // one outlier each end, 1% of 100
  values[99] = 255;
  const out = autoContrast(values, 1);
  assert.equal(out[0], 0);
  assert.equal(out[99], 255);
  assert.equal(out[1], 0, 'the lowest kept value becomes 0');
  assert.equal(out[98], 255, 'the highest kept value becomes 255');
  assert.deepEqual([...autoContrast(Float64Array.from([90, 90, 90]))], [90, 90, 90]);
});

test('levels: at or below black is 0, the rest stretches to 0-255', () => {
  assert.deepEqual([...levels(Float64Array.from([0, 50, 152.5, 255]), 50)], [0, 0, 127.5, 255]);
  assert.deepEqual([...levels(Float64Array.from([0, 255]), 0)], [0, 255]);
});

test('gamma: 255 * (v / 255) ^ gamma', () => {
  const [a, b, c] = gamma(Float64Array.from([0, 127.5, 255]), 0.8);
  assert.equal(a, 0);
  assert.ok(Math.abs(b - 255 * 0.5 ** 0.8) < 1e-9);
  assert.equal(c, 255);
});

test('Atkinson: threshold 128, 1/8 of the error to six neighbours, the rest dropped', () => {
  assert.deepEqual([...atkinson(Float64Array.from([120, 120]), 2, 1)], [1, 0], 'the first pixel inks and its error lightens the next');
  assert.deepEqual([...atkinson(Float64Array.from([200, 100]), 2, 1)], [0, 1]);
  assert.deepEqual([...atkinson(Float64Array.from([128, 127]), 2, 1)], [0, 1]);
  // Error reaches (x, y+2): a dark column above pushes a light pixel below over.
  const column = Float64Array.from([100, 255, 160]);
  const ink = atkinson(column, 1, 3);
  assert.deepEqual([...ink], [1, 0, 0]);
  const mid = atkinson(new Float64Array(16 * 16).fill(127.5), 16, 16);
  const black = mid.reduce((sum, v) => sum + v, 0);
  assert.ok(black > 64 && black < 192, `mid grey dithers to a mix (${black} of 256 black)`);
});

test('threshold and the integer box downscale', () => {
  assert.deepEqual([...threshold(Float64Array.from([127, 128, 0, 255]))], [1, 0, 1, 0]);
  assert.deepEqual([...boxDownscale(Float64Array.from([0, 0, 255, 255, 0, 0, 255, 255, 10, 20, 30, 40, 30, 20, 50, 60]), 4, 4, 2)], [0, 255, 20, 45]);
});

test('a color avatar: alpha onto black, only sizes up to 200, each packed', async () => {
  // A white disc on a transparent background: the background becomes ink.
  const source = await png(100, 80, (x, y) => ((x - 50) ** 2 + (y - 32) ** 2 < 400 ? [255, 255, 255, 255] : [255, 255, 255, 0]));
  const bitmaps = await convertAvatar(source, { kind: 'color', sizes: [40, 300, 40], tuning: DEFAULT_TUNING });
  assert.deepEqual([...bitmaps.keys()], [40]);
  const packed = bitmaps.get(40);
  assert.equal(packed.length, 5 * 40);
  assert.equal(bit(packed, 40, 0, 0), true, 'the corner was transparent: black');
  assert.equal(bit(packed, 40, 20, 18), false, 'the disc stays white');
});

test('a cut-out with background white sits on paper instead of ink', async () => {
  const source = await png(100, 100, (x, y) => ((x - 50) ** 2 + (y - 45) ** 2 < 500 ? [40, 40, 40, 255] : [0, 0, 0, 0]));
  const dark = (await convertAvatar(source, { kind: 'color', sizes: [40], tuning: DEFAULT_TUNING })).get(40);
  const light = (await convertAvatar(source, { kind: 'color', sizes: [40], tuning: { ...DEFAULT_TUNING, background: 'white' } })).get(40);
  assert.equal(bit(dark, 40, 0, 0), true, 'the default: transparency is ink');
  assert.equal(bit(light, 40, 0, 0), false, 'white: transparency is paper');
  assert.equal(bit(light, 40, 20, 18), true, 'the dark subject is still ink');
});

test('an e-paper avatar at 200: alpha onto white, a 2x export box-downscaled, thresholded without dithering', async () => {
  // Left half ink, right half paper, top 40 rows transparent.
  const source = await png(400, 400, (x, y) => (y < 40 ? [0, 0, 0, 0] : x < 200 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
  const bitmaps = await convertAvatar(source, { kind: 'epaper', sizes: [200, 40], tuning: DEFAULT_TUNING });
  const full = bitmaps.get(200);
  assert.equal(full.length, 5000);
  assert.equal(bit(full, 200, 10, 5), false, 'transparent went onto white');
  assert.equal(bit(full, 200, 10, 100), true);
  assert.equal(bit(full, 200, 150, 100), false);
  // Every row below the transparent band is exactly half ink: no dither noise.
  for (let y = 20; y < 200; y += 1) {
    let ink = 0;
    for (let x = 0; x < 200; x += 1) ink += bit(full, 200, x, y) ? 1 : 0;
    assert.equal(ink, 100, `row ${y}`);
  }
  assert.equal(bitmaps.get(40).length, 200, 'the small size goes through the pipeline');
});

test('e-paper art that is not 200 square still renders at 200, through the pipeline', async () => {
  const source = await png(150, 150, (x) => (x < 75 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
  const bitmaps = await convertAvatar(source, { kind: 'epaper', sizes: [200], tuning: DEFAULT_TUNING });
  assert.equal(bitmaps.get(200).length, 5000);
});

test('JPEG, WebP and GIF decode; GIF by its first frame', async () => {
  const base = sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 200, g: 200, b: 200 } } });
  for (const encoded of [await base.clone().jpeg().toBuffer(), await base.clone().webp().toBuffer(), await base.clone().gif().toBuffer()]) {
    assert.ok(sniffImage(encoded));
    const bitmaps = await convertAvatar(encoded, { kind: 'color', sizes: [40], tuning: DEFAULT_TUNING });
    assert.equal(bitmaps.get(40).length, 200);
  }
});

test('the preview is a PNG of the bitmap scaled up, ink on grey paper', async () => {
  const packed = pack(Uint8Array.from({ length: 64 }, (_, i) => (i < 32 ? 1 : 0)), 8, 8);
  const preview = await previewPng(packed, 8);
  const { data, info } = await sharp(preview).raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, 512);
  assert.deepEqual([...data.subarray(0, 3)], [34, 34, 34]);
  assert.deepEqual([...data.subarray(data.length - 3)], [221, 221, 221]);
});

test('fetching: only images, at most 5 MB, within the time limit', async () => {
  const image = await png(4, 4, () => [0, 0, 0, 255]);
  const respond = (body, headers = {}) => async () => new Response(body, { headers });
  assert.deepEqual(await fetchSource('https://a.example/x.png', { fetch: respond(image) }), image);
  await assert.rejects(fetchSource('https://a.example/x.png', { fetch: respond('<html>') }), /is not a PNG, JPEG, WebP or GIF/);
  await assert.rejects(fetchSource('https://a.example/x.png', { fetch: async () => new Response('', { status: 404 }) }), /answered 404/);
  await assert.rejects(fetchSource('https://a.example/x.png', { fetch: respond(image, { 'content-length': String(MAX_SOURCE_BYTES + 1) }) }), /over the 5242880-byte limit/);
  const big = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(1024 * 1024));
    },
  });
  await assert.rejects(fetchSource('https://a.example/x.png', { fetch: async () => new Response(big) }), /over the 5242880-byte limit/);
  const hang = (url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  await assert.rejects(fetchSource('https://a.example/x.png', { fetch: hang, timeoutMs: 30 }), /took longer than 0 s/);

  const dir = await tempDir();
  const file = path.join(dir, 'a.png');
  await writeFile(file, image);
  assert.deepEqual(await fetchSource(file), image);
  const huge = path.join(dir, 'huge.png');
  await writeFile(huge, Buffer.alloc(MAX_SOURCE_BYTES + 1));
  await assert.rejects(fetchSource(huge), /over the 5242880-byte limit/);
  await assert.rejects(fetchSource(path.join(dir, 'missing.png')), /cannot be read \(ENOENT\)/);
});

test('the cache: converted once, used after a failed fetch with a warning, the tile when nothing is cached', async () => {
  const image = await png(60, 60, (x) => (x < 30 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
  const stateDirectory = stateDir(await tempDir());
  let conversions = 0;
  const convert = async (...args) => {
    conversions += 1;
    return convertAvatar(...args);
  };
  const settingsFor = (agentId) => (agentId === 'blair'
    ? { avatar: 'https://a.example/blair.png', tuning: DEFAULT_TUNING }
    : { tuning: DEFAULT_TUNING });
  const first = createAvatars({ settingsFor, stateDirectory, convert, fetch: async () => new Response(image) });
  await first.refresh(['blair', 'scout']);
  const art = await first.bitmapsFor('blair', [200, 40]);
  assert.deepEqual(Object.keys(art.bitmaps).sort(), ['200', '40']);
  assert.match(art.hash, /^[0-9a-f]{16}$/);
  assert.equal(Buffer.from(art.bitmaps[200], 'base64').length, 5000);
  await first.bitmapsFor('blair', [200, 40]);
  assert.equal(conversions, 1, 'the second ask is served from the cache');
  assert.equal(await first.bitmapsFor('scout', [200]), undefined, 'no image: the device draws the tile');

  const warnings = [];
  const offline = createAvatars({ settingsFor, stateDirectory, convert, warn: (line) => warnings.push(line), fetch: async () => { throw new Error('offline'); } });
  await offline.refresh(['blair']);
  const cached = await offline.bitmapsFor('blair', [200, 40]);
  assert.equal(cached.hash, art.hash);
  assert.equal(conversions, 1, 'the bitmaps were on disk');
  assert.ok(warnings.some((line) => line.includes("blair's avatar could not be fetched, so the cached one is used")));

  const empty = createAvatars({ settingsFor, stateDirectory: stateDir(await tempDir()), warn: (line) => warnings.push(line), fetch: async () => { throw new Error('offline'); } });
  await empty.refresh(['blair']);
  assert.equal(await empty.bitmapsFor('blair', [200]), undefined);
  assert.ok(warnings.some((line) => line.includes('none is cached, so the device draws its tile')));
});

test('the roster carries bitmaps for the sizes the device asked for, with the hash', async (t) => {
  const image = await png(60, 60, (x) => (x < 30 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
  const pager = await startPager({ config: { agents: { blair: { avatar: 'https://a.example/blair.png' } } }, fetch: async () => new Response(image) });
  t.after(() => pager.adapter.stop());
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1'], { avatarSizes: [200, 40, 400] });
  await device.next('welcome');
  // Fetched in the background: the newest roster has them.
  let blair;
  await until(() => {
    const latest = device.frames.filter((frame) => frame.type === 'welcome' || frame.type === 'roster').at(-1);
    blair = latest.agents.find((agent) => agent.id === 'blair');
    return blair.avatar.bitmaps !== undefined;
  }, 'a roster with bitmaps');
  assert.deepEqual(Object.keys(blair.avatar.bitmaps).sort(), ['200', '40'], 'sizes above 200 are ignored');
  assert.match(blair.avatar.hash, /^[0-9a-f]{16}$/);
  const latest = device.frames.filter((frame) => frame.type === 'welcome' || frame.type === 'roster').at(-1);
  assert.equal(latest.agents.find((agent) => agent.id === 'scout').avatar.bitmaps, undefined);
  await device.close();
});

test('the start-up log says what art each agent has, and warns about an agents entry no device carries', async (t) => {
  const image = await png(60, 60, (x) => (x < 30 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
  const pager = await startPager({
    config: { agents: { blair: { epaperAvatar: 'https://a.example/b.png' }, Mia: { avatar: 'https://a.example/m.png' } } },
    fetch: async () => new Response(image),
  });
  t.after(() => pager.adapter.stop());
  await until(() => pager.logs.some((line) => line.startsWith('pager: avatars:')), 'the avatars line');
  assert.ok(pager.logs.includes('pager: avatars: blair (e-paper art), scout (none configured)'), pager.logs.join('\n'));
  assert.ok(pager.warnings.some((line) => line.startsWith('pager: agents.Mia has settings, but no device carries an agent with exactly that id on this roster (blair, scout)')), pager.warnings.join('\n'));
});

test('a slow avatar host does not hold up the start: devices connect at once and get bitmaps when they arrive', async (t) => {
  const image = await png(60, 60, (x) => (x < 30 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
  const slow = () => new Promise((resolve) => setTimeout(() => resolve(new Response(image)), 400));
  const started = Date.now();
  const pager = await startPager({ config: { agents: { blair: { avatar: 'https://a.example/blair.png' }, scout: { avatar: 'https://a.example/scout.png' } } }, fetch: slow });
  t.after(() => pager.adapter.stop());
  assert.ok(Date.now() - started < 300, `started in ${Date.now() - started} ms`);
  const device = await connectDevice(pager.url, 'pager-1', pager.tokens['pager-1']);
  const welcome = await device.next('welcome');
  assert.equal(welcome.agents[0].avatar.bitmaps, undefined, 'not fetched yet');
  const roster = await device.next('roster');
  assert.ok(roster.agents.every((agent) => agent.avatar.bitmaps?.['200']), 'both, fetched together');
  assert.ok(Date.now() - started < 1200, 'the two fetches ran at once');
  await device.close();
});
