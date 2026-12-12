// Which container a file really is, from its first bytes. Only the two
// families screen and phone recordings come in are read, and ffmpeg is told
// which one rather than left to guess: a file named .mp4 that is really a
// playlist or a concat list would otherwise have ffmpeg open whatever
// files or URLs it lists.

/** Top-level atoms a QuickTime or MP4 file starts with. */
const MOV_ATOMS = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip']);

const EBML_MAGIC = [0x1a, 0x45, 0xdf, 0xa3];

/** How many leading bytes `sniffContainer` needs. */
export const SNIFF_BYTES = 12;

/**
 * The ffmpeg demuxer for this file's container: `mov` (MP4, M4V,
 * QuickTime) or `matroska` (WebM, MKV), or undefined for anything else.
 */
export const sniffContainer = (head) => {
  if (head.length >= 8 && MOV_ATOMS.has(head.toString('latin1', 4, 8))) {
    return 'mov';
  }
  if (head.length >= 4 && EBML_MAGIC.every((byte, index) => head[index] === byte)) {
    return 'matroska';
  }
  return undefined;
};
