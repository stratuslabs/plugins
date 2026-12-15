import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { IMAGE_ATTACHMENT_MAX_BYTES, imageDimensions } from '@stratusagent/core';

import {
  converterFor,
  findOnPath,
  heifConvert,
  readAttachments,
  sipsConvert,
  TEXT_ATTACHMENT_MAX_BYTES,
  unreadNote,
  userMessageFor,
} from '../lib/attachments.js';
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

test('a file over the cap is named as too large: refused by the size Photon reports before downloading, or once downloaded when it is bigger', async () => {
  const photon = createFakePhoton();
  const big = Buffer.alloc(TEXT_ATTACHMENT_MAX_BYTES * 2, 97);
  const result = await read(photon, [
    photon.file('said', { bytes: big.subarray(0, TEXT_ATTACHMENT_MAX_BYTES + 1), fileName: 'said.txt', mimeType: 'text/plain' }),
    photon.file('unsaid', { bytes: big, fileName: 'unsaid.txt', mimeType: 'text/plain', totalBytes: 0 }),
  ]);
  assert.deepEqual(result.texts, []);
  assert.deepEqual(result.unread, [{ name: 'said.txt', reason: 'too-large' }, { name: 'unsaid.txt', reason: 'too-large' }]);
  assert.deepEqual(photon.downloads.map((download) => download.guid), ['unsaid']);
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
  const result = await readAttachments(undefined, [{ id: 'a', kind: 'attachment' }]);
  assert.deepEqual(result.unread, [{ name: 'an unnamed file', reason: 'failed' }]);
});

test('a file Photon cannot describe is named as not downloaded, and nothing is downloaded for it', async () => {
  const photon = createFakePhoton();
  const warnings = [];
  const result = await read(photon, [{ id: 'gone', kind: 'attachment' }], { warn: (line) => warnings.push(line) });
  assert.deepEqual(result.unread, [{ name: 'an unnamed file', reason: 'failed' }]);
  assert.deepEqual(photon.downloads, []);
  assert.ok(warnings.some((line) => line.includes('could not be looked up') && line.includes('NOT_FOUND')));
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

test('with a saver, each photo and text file read for the turn is saved too, but not a sticker or a file it never downloaded', async () => {
  const photon = createFakePhoton();
  const png = pngBytes(4, 3);
  const saves = [];
  const save = async (file) => {
    saves.push(file);
    return `/ws/attachments/photon/${file.name}`;
  };
  const result = await read(photon, [
    photon.file('a', { bytes: png, fileName: 'IMG_1.PNG', mimeType: 'image/png' }),
    photon.file('b', { bytes: Buffer.from('ship it\n'), fileName: 'notes.md', mimeType: 'text/markdown' }),
    photon.file('s', { bytes: pngBytes(), fileName: 'sticker.png', mimeType: 'image/png', isSticker: true }),
    photon.file('c', { bytes: Buffer.from('%PDF'), fileName: 'deck.pdf', mimeType: 'application/pdf' }),
  ], { save });
  assert.deepEqual(saves.map((file) => [file.id, file.name, file.bytes.toString('utf8')]), [
    ['a', 'IMG_1.PNG', png.toString('utf8')],
    ['b', 'notes.md', 'ship it\n'],
  ]);
  assert.deepEqual(result.saved, [
    { name: 'IMG_1.PNG', path: '/ws/attachments/photon/IMG_1.PNG' },
    { name: 'notes.md', path: '/ws/attachments/photon/notes.md' },
  ]);
  assert.deepEqual(result.unsaved, []);
  // What the turn sees is unchanged.
  assert.equal(result.images.length, 2);
  assert.deepEqual(result.texts, [{ name: 'notes.md', text: 'ship it\n' }]);
  assert.deepEqual(result.unread, [{ name: 'deck.pdf', reason: 'unsupported' }]);
});

test('without a saver nothing is saved, and the result says so', async () => {
  const photon = createFakePhoton();
  const result = await read(photon, [photon.file('a', { bytes: pngBytes(), fileName: 'IMG_1.PNG', mimeType: 'image/png' })]);
  assert.deepEqual(result.saved, []);
  assert.deepEqual(result.unsaved, []);
});

test('a converted iPhone photo is saved as the JPEG the turn saw, named .jpg', async () => {
  const photon = createFakePhoton();
  const jpeg = readFileSync(new URL('./fixtures/tiny.jpg', import.meta.url));
  const saves = [];
  const result = await read(photon, [photon.file('h', { bytes: Buffer.from('heic'), fileName: 'IMG_3.HEIC', mimeType: 'image/heic' })], {
    convertImage: async () => jpeg,
    save: async (file) => {
      saves.push(file);
      return `/ws/${file.name}`;
    },
  });
  assert.deepEqual(saves.map((file) => [file.name, file.bytes.equals(jpeg)]), [['IMG_3.jpg', true]]);
  assert.deepEqual(result.saved, [{ name: 'IMG_3.HEIC', path: '/ws/IMG_3.jpg' }]);
});

test('a file that cannot be saved still reaches the turn, and the result says why it has no file', async () => {
  const photon = createFakePhoton();
  const warnings = [];
  const result = await read(photon, [photon.file('a', { bytes: pngBytes(), fileName: 'IMG_1.PNG', mimeType: 'image/png' })], {
    save: async () => {
      throw new Error('disk full');
    },
    warn: (line) => warnings.push(line),
  });
  assert.equal(result.images.length, 1);
  assert.deepEqual(result.saved, []);
  assert.deepEqual(result.unsaved, [{ name: 'IMG_1.PNG', reason: 'disk full' }]);
  assert.ok(warnings.some((line) => line.includes('IMG_1.PNG could not be saved') && line.includes('disk full')));
});

test('the message names where each file was saved, and which could not be', () => {
  const none = { texts: [], unread: [], stickers: 0 };
  assert.equal(
    userMessageFor('use this', { ...none, saved: [{ name: 'IMG_1.PNG', path: '/ws/attachments/photon/0-a-IMG_1.PNG' }], unsaved: [] }),
    'use this\n[Saved in your workspace: IMG_1.PNG at /ws/attachments/photon/0-a-IMG_1.PNG. Use that path to send, attach or edit it with your tools.]',
  );
  assert.equal(
    userMessageFor('', { ...none, saved: [{ name: 'a.png', path: '/ws/a' }, { name: 'b.md', path: '/ws/b' }], unsaved: [] }),
    '[Saved in your workspace: a.png at /ws/a; b.md at /ws/b. Use those paths to send, attach or edit them with your tools.]',
  );
  assert.equal(
    userMessageFor('hi', { ...none, saved: [], unsaved: [{ name: 'IMG_1.PNG', reason: 'disk full' }] }),
    'hi\n[Not saved as a file: IMG_1.PNG (disk full). You can see it here, but you have no file of it to send or attach.]',
  );
  assert.equal(
    userMessageFor('hi', { ...none, saved: [], unsaved: [{ name: 'a.png', reason: 'x' }, { name: 'b.png', reason: 'y' }] }),
    'hi\n[Not saved as files: a.png (x); b.png (y). You can see them here, but you have no files of them to send or attach.]',
  );
});

test('sipsConvert makes a HEIC a JPEG the model takes, at most 2048 pixels a side and never enlarged', { skip: process.platform !== 'darwin' && 'sips is macOS only' }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'photon-sips-'));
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

test('a host converts HEIC with sips on macOS, and elsewhere with heif-convert, heif-info, djpeg and cjpeg only when all four are installed', () => {
  const none = () => undefined;
  const all = (name) => `/usr/bin/${name}`;
  assert.equal(converterFor({ platform: 'darwin', find: none }), sipsConvert);
  const linux = converterFor({ platform: 'linux', find: all });
  assert.equal(typeof linux, 'function');
  assert.notEqual(linux, sipsConvert);
  for (const missing of ['heif-convert', 'heif-info', 'djpeg', 'cjpeg']) {
    assert.equal(converterFor({ platform: 'linux', find: (name) => (name === missing ? undefined : all(name)) }), undefined, `without ${missing}`);
  }
  assert.equal(converterFor({ platform: 'linux', find: none }), undefined);
});

test('findOnPath finds an executable file on the PATH, and skips one that is not executable, a directory, and empty entries', { skip: process.platform === 'win32' && 'POSIX modes' }, (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'photon-path-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [first, second, third] = ['a', 'b', 'c'].map((name) => {
    const entry = path.join(dir, name);
    mkdirSync(entry);
    return entry;
  });
  writeFileSync(path.join(first, 'tool'), '#!/bin/sh\n');
  chmodSync(path.join(first, 'tool'), 0o644);
  mkdirSync(path.join(second, 'tool'));
  writeFileSync(path.join(third, 'tool'), '#!/bin/sh\n');
  chmodSync(path.join(third, 'tool'), 0o755);
  const searchPath = ['', first, second, third].join(path.delimiter);
  assert.equal(findOnPath('tool', searchPath), path.join(third, 'tool'));
  assert.equal(findOnPath('tool', [first, second].join(path.delimiter)), undefined);
  assert.equal(findOnPath('other', searchPath), undefined);
  assert.equal(findOnPath('tool', ''), undefined);
  // An empty entry is not the current directory, as a shell would read it.
  const cwd = process.cwd();
  process.chdir(third);
  try {
    assert.equal(findOnPath('tool', ['', first].join(path.delimiter)), undefined);
  } finally {
    process.chdir(cwd);
  }
});

// heifConvert against the real tools, on HEIC files sips wrote (tiled the
// way an iPhone writes them), and two of two images each that heif-enc
// wrote, one with its primary image (pitm) set to the second. Skipped where they aren't installed, unless
// PHOTON_REQUIRE_HEIF=1 (CI sets it on Linux), when a missing one fails.
const heifTools = { heifConvert: findOnPath('heif-convert'), heifInfo: findOnPath('heif-info'), djpeg: findOnPath('djpeg'), cjpeg: findOnPath('cjpeg') };
const heifInstalled = Object.values(heifTools).every(Boolean);
const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

if (process.env.PHOTON_REQUIRE_HEIF === '1') {
  test('heif-convert, heif-info, djpeg and cjpeg are installed', () => {
    assert.ok(heifInstalled, `PHOTON_REQUIRE_HEIF=1, but not on PATH: ${Object.entries(heifTools).filter(([, found]) => !found).map(([name]) => name).join(', ')}`);
  });
}

test('heifConvert makes a HEIC a JPEG the model takes, at most 2048 pixels a side and never enlarged', { skip: !heifInstalled && 'heif-convert, heif-info, djpeg or cjpeg is not installed here' }, async () => {
  const convert = heifConvert(heifTools);
  const small = await convert(fixture('gray-64x48.heic'));
  assert.deepEqual(imageDimensions(small, 'image/jpeg'), { width: 64, height: 48 });
  // Shrunk by the largest eighth that fits: 3000 x 5/8 = 1875.
  const large = await convert(fixture('gray-3000x2000.heic'));
  assert.deepEqual(imageDimensions(large, 'image/jpeg'), { width: 1875, height: 1250 });
  const tall = await convert(fixture('gray-2000x3000.heic'));
  assert.deepEqual(imageDimensions(tall, 'image/jpeg'), { width: 1250, height: 1875 });
  await assert.rejects(convert(Buffer.from('not an image')));
  // A file of several images (heif-convert writes one each, numbered): the
  // primary one, wherever it is in the file.
  const primaryFirst = await convert(fixture('two-images-primary-first.heic'));
  assert.deepEqual(imageDimensions(primaryFirst, 'image/jpeg'), { width: 64, height: 48 });
  const primarySecond = await convert(fixture('two-images-primary-second.heic'));
  assert.deepEqual(imageDimensions(primarySecond, 'image/jpeg'), { width: 48, height: 64 });

  // And through the inbound path: a principal's iPhone photo reaches the turn as an image.
  const photon = createFakePhoton();
  const result = await read(photon, [photon.file('a', { bytes: fixture('gray-3000x2000.heic'), fileName: 'IMG_7.HEIC', mimeType: 'image/heic' })], { convertImage: convert });
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].mediaType, 'image/jpeg');
  assert.deepEqual(imageDimensions(Buffer.from(result.images[0].data, 'base64'), 'image/jpeg'), { width: 1875, height: 1250 });
  assert.deepEqual(result.unread, []);
});
