import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { IMAGE_ATTACHMENT_MAX_BYTES, imageDimensions } from '@stratusagent/core';

import { readAttachments, sipsConvert, TEXT_ATTACHMENT_MAX_BYTES, unreadNote, userMessageFor } from '../lib/attachments.js';
import { createFakePhoton, pngBytes } from './fake-photon.js';

const read = (photon, attachments, options = {}) => readAttachments(photon.client, attachments, options);

test('a photo goes to the turn as an image and a text file is read; anything else is named with why', async () => {
  const photon = createFakePhoton();
  const png = pngBytes(4, 3);
  const attachments = [
    photon.file('a', { bytes: png, fileName: 'IMG_1.PNG', mimeType: 'image/png' }),
    photon.file('b', { bytes: Buffer.from('# Plan\nship it\n'), fileName: 'notes.md', mimeType: 'text/markdown' }),
    photon.file('c', { bytes: Buffer.from('%PDF-1.7'), fileName: 'deck.pdf', mimeType: 'application/pdf' }),
  ];
  const result = await read(photon, attachments);
  assert.deepEqual(result.images, [{ mediaType: 'image/png', data: png.toString('base64'), name: 'IMG_1.PNG' }]);
  assert.deepEqual(result.texts, [{ name: 'notes.md', text: '# Plan\nship it\n' }]);
  assert.deepEqual(result.unread, [{ name: 'deck.pdf', reason: 'unsupported' }]);
  // Nothing is downloaded that can't be used.
  assert.deepEqual(photon.downloads.map((download) => download.guid), ['a', 'b']);
});

test('a text file sent as octet-stream is read by its name; HTML is not read', async () => {
  const photon = createFakePhoton();
  const result = await read(photon, [
    photon.file('a', { bytes: Buffer.from('a,b\n1,2\n'), fileName: 'rows.csv', mimeType: 'application/octet-stream' }),
    photon.file('b', { bytes: Buffer.from('<p>hi</p>'), fileName: 'page.html', mimeType: 'text/html' }),
  ]);
  assert.deepEqual(result.texts, [{ name: 'rows.csv', text: 'a,b\n1,2\n' }]);
  assert.deepEqual(result.unread, [{ name: 'page.html', reason: 'unsupported' }]);
});

test('a file over the cap is named as too large: refused by its size before downloading, or stopped once it passes the cap', async () => {
  const photon = createFakePhoton();
  const big = Buffer.alloc(TEXT_ATTACHMENT_MAX_BYTES * 2, 97);
  const result = await read(photon, [
    photon.file('said', { bytes: big.subarray(0, TEXT_ATTACHMENT_MAX_BYTES + 1), fileName: 'said.txt', mimeType: 'text/plain' }),
    photon.file('unsaid', { bytes: big, fileName: 'unsaid.txt', mimeType: 'text/plain', totalBytes: 0, chunk: 1024 }),
  ]);
  assert.deepEqual(result.texts, []);
  assert.deepEqual(result.unread, [{ name: 'said.txt', reason: 'too-large' }, { name: 'unsaid.txt', reason: 'too-large' }]);
  assert.deepEqual(photon.downloads.map((download) => download.guid), ['unsaid']);
  assert.equal(photon.downloads[0].closed, true);
  assert.ok(photon.downloads[0].sent < big.length, 'the download stopped once it passed the cap');
  assert.match(unreadNote(result.unread), /said\.txt, unsaid\.txt \(too large to read here\)/);
});

test('an image over the per-image cap is too large', async () => {
  const photon = createFakePhoton();
  const result = await read(photon, [
    photon.file('a', { bytes: pngBytes(), fileName: 'huge.png', mimeType: 'image/png', totalBytes: IMAGE_ATTACHMENT_MAX_BYTES + 1 }),
  ]);
  assert.deepEqual(result.images, []);
  assert.deepEqual(result.unread, [{ name: 'huge.png', reason: 'too-large' }]);
});

test('an image cut short, or not the format it says, is unreadable; text that is not UTF-8 too', async () => {
  const photon = createFakePhoton();
  const result = await read(photon, [
    photon.file('a', { bytes: pngBytes().subarray(0, 30), fileName: 'cut.png', mimeType: 'image/png' }),
    photon.file('b', { bytes: Buffer.from([0xff, 0xfe, 0x00, 0xd8]), fileName: 'odd.txt', mimeType: 'text/plain' }),
  ]);
  assert.deepEqual(result.unread, [{ name: 'cut.png', reason: 'unreadable' }, { name: 'odd.txt', reason: 'unreadable' }]);
});

test('an iPhone photo in HEIC is converted to a JPEG when the host can; otherwise it is named as a format this host cannot convert', async () => {
  const photon = createFakePhoton();
  const jpeg = Buffer.from(readFileSync(new URL('./fixtures/tiny.jpg', import.meta.url)));
  const heic = photon.file('a', { bytes: Buffer.from('heic bytes'), fileName: 'IMG_2.HEIC', mimeType: 'image/heic' });
  const converted = [];
  const withConverter = await read(photon, [heic], {
    convertImage: async (bytes) => {
      converted.push(bytes.toString());
      return jpeg;
    },
  });
  assert.deepEqual(converted, ['heic bytes']);
  assert.deepEqual(withConverter.images, [{ mediaType: 'image/jpeg', data: jpeg.toString('base64'), name: 'IMG_2.HEIC' }]);
  assert.deepEqual(withConverter.unread, []);

  const without = await read(photon, [heic], { convertImage: undefined });
  assert.deepEqual(without.images, []);
  assert.deepEqual(without.unread, [{ name: 'IMG_2.HEIC', reason: 'unconvertible' }]);
  assert.match(unreadNote(without.unread), /IMG_2\.HEIC \(an iPhone photo format this host can't convert\)/);

  const failing = await read(photon, [heic], {
    convertImage: async () => {
      throw new Error('sips: test');
    },
  });
  assert.deepEqual(failing.unread, [{ name: 'IMG_2.HEIC', reason: 'unreadable' }]);
});

test('a sticker is an image, marked as a sticker', async () => {
  const photon = createFakePhoton();
  const png = pngBytes();
  const result = await read(photon, [photon.file('s', { bytes: png, fileName: 'sticker.png', mimeType: 'image/png', isSticker: true })]);
  assert.deepEqual(result.images, [{ mediaType: 'image/png', data: png.toString('base64'), name: 'sticker.png' }]);
  assert.equal(result.stickers, 1);
});

test("a Live Photo's video is not read: only the photo", async () => {
  const photon = createFakePhoton();
  const png = pngBytes();
  const result = await read(photon, [photon.file('a', { bytes: png, fileName: 'live.png', mimeType: 'image/png', companion: Buffer.alloc(10_000) })]);
  assert.deepEqual(result.images, [{ mediaType: 'image/png', data: png.toString('base64'), name: 'live.png' }]);
});

test('a download that fails is named as not downloaded, and one that takes too long as not downloaded in time', async () => {
  const photon = createFakePhoton();
  const warnings = [];
  const result = await read(photon, [
    photon.file('a', { fileName: 'a.txt', mimeType: 'text/plain', fail: new Error('UNAVAILABLE: test') }),
    photon.file('b', { fileName: 'b.txt', mimeType: 'text/plain', gate: new Promise(() => {}) }),
    photon.file('c', { bytes: Buffer.from('c'), fileName: 'c.txt', mimeType: 'text/plain' }),
  ], { timeoutMs: 50, warn: (line) => warnings.push(line) });
  assert.deepEqual(result.unread, [{ name: 'a.txt', reason: 'failed' }, { name: 'b.txt', reason: 'timed-out' }, { name: 'c.txt', reason: 'timed-out' }]);
  assert.equal(photon.downloads.find((download) => download.guid === 'b').closed, true);
  assert.ok(warnings.some((line) => line.includes('a.txt') && line.includes('UNAVAILABLE: test')));
});

test('a signal that ends mid-download stops it at once', async () => {
  const photon = createFakePhoton();
  const controller = new AbortController();
  const reading = read(photon, [photon.file('a', { fileName: 'a.txt', mimeType: 'text/plain', gate: new Promise(() => {}) })], { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  const result = await reading;
  assert.deepEqual(result.unread, [{ name: 'a.txt', reason: 'timed-out' }]);
  assert.equal(photon.downloads[0].closed, true);
});

test('with no Photon client to download from, each file is named as not downloaded', async () => {
  const result = await readAttachments(undefined, [{ guid: 'a', fileName: 'a.txt', mimeType: 'text/plain' }]);
  assert.deepEqual(result.unread, [{ name: 'a.txt', reason: 'failed' }]);
});

test('the message for the turn: what they typed, the files read into it, a sticker said as one, then the files it has only by name', () => {
  assert.equal(userMessageFor('hi', { images: [], texts: [], unread: [], stickers: 0 }), 'hi');
  assert.equal(
    userMessageFor('look', { images: [{}], texts: [{ name: 'n.md', text: 'x\n' }], unread: [{ name: 'd.pdf', reason: 'unsupported' }], stickers: 0 }),
    'look\n[Attached: n.md. Its contents follow.]\nx\n[End of n.md]\n[Attached, name only: d.pdf (not a kind of file that can be read here). You have only the names, so say so rather than guessing at what is in them.]',
  );
  assert.equal(userMessageFor('', { images: [{}], texts: [], unread: [], stickers: 1 }), '[They sent a sticker. It is attached as an image.]');
  assert.equal(userMessageFor('', { images: [{}], texts: [], unread: [], stickers: 0 }), '');
});

test('sipsConvert makes a HEIC a JPEG the model takes, at most 2048 pixels a side and never enlarged', { skip: process.platform !== 'darwin' && 'sips is macOS only' }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'imessage-photon-sips-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const heicOf = (width, height) => {
    const png = path.join(dir, `${width}x${height}.png`);
    const heic = path.join(dir, `${width}x${height}.heic`);
    writeFileSync(png, pngBytes(width, height));
    execFileSync('sips', ['-s', 'format', 'heic', png, '--out', heic], { stdio: 'ignore' });
    return readFileSync(heic);
  };
  const small = await sipsConvert(heicOf(64, 48));
  assert.deepEqual(imageDimensions(small, 'image/jpeg'), { width: 64, height: 48 });
  const large = await sipsConvert(heicOf(3000, 2000));
  assert.deepEqual(imageDimensions(large, 'image/jpeg'), { width: 2048, height: 1365 });
  await assert.rejects(sipsConvert(Buffer.from('not an image')));
});
