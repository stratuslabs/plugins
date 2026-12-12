import test from 'node:test';
import assert from 'node:assert/strict';

import { sniffContainer } from '../lib/sniff.js';

const box = (type, size = 24) => {
  const bytes = Buffer.alloc(size);
  bytes.writeUInt32BE(size, 0);
  bytes.write(type, 4, 'latin1');
  return bytes;
};

test('MP4 and QuickTime files are read with the mov demuxer', () => {
  assert.equal(sniffContainer(Buffer.concat([box('ftyp'), Buffer.from('isom')])), 'mov');
  assert.equal(sniffContainer(box('ftyp')), 'mov');
  // Older QuickTime files can start with other top-level atoms.
  for (const atom of ['moov', 'mdat', 'wide', 'free', 'skip']) {
    assert.equal(sniffContainer(box(atom)), 'mov', atom);
  }
});

test('WebM and Matroska files are read with the matroska demuxer', () => {
  assert.equal(sniffContainer(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01])), 'matroska');
});

test('anything else is not a video this tool reads, however it is named', () => {
  assert.equal(sniffContainer(Buffer.from('#EXTM3U\n#EXT-X-VERSION:3\nfile:///etc/passwd\n')), undefined, 'an HLS playlist');
  assert.equal(sniffContainer(Buffer.from("ffconcat version 1.0\nfile '/etc/passwd'\n")), undefined, 'a concat list');
  assert.equal(sniffContainer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), undefined, 'a PNG');
  assert.equal(sniffContainer(Buffer.from('RIFF\0\0\0\0AVI LIST')), undefined, 'AVI is not in the list');
  assert.equal(sniffContainer(Buffer.alloc(0)), undefined);
  assert.equal(sniffContainer(Buffer.from('abc')), undefined);
});
