// Lossless MP4 audio-track removal, in pure JS.
//
// Why: to make Telegram store a clip as a GIF/animation (not a video), the file
// must have NO audio stream. Telegram's own "remove sound" toggle does this by
// re-muxing; we do the equivalent by dropping the audio `trak` from the `moov`.
//
// The trick: we do NOT delete bytes (that would shift the `mdat` and invalidate
// every chunk offset). Instead we RENAME the audio `trak` box's type to `free`,
// which every MP4 demuxer skips. Byte length stays identical, so all offsets
// (stco/co64) remain valid and no re-encoding happens.
//
// Fragmented MP4s (moof) are left untouched.

const TYPE = 'free'; // box type that parsers ignore

function readType(d, off) {
  return String.fromCharCode(d[off], d[off + 1], d[off + 2], d[off + 3]);
}

function writeType(d, off, s) {
  for (let i = 0; i < 4; i++) d[off + i] = s.charCodeAt(i);
}

// Parse the boxes directly inside [start, end).
function parseBoxes(d, start, end) {
  const boxes = [];
  let i = start;
  while (i + 8 <= end) {
    let size =
      ((d[i] << 24) | (d[i + 1] << 16) | (d[i + 2] << 8) | d[i + 3]) >>> 0;
    const type = readType(d, i + 4);
    let headerSize = 8;
    if (size === 1) {
      if (i + 16 > end) break; // truncated 64-bit header
      // 64-bit large size
      const hi =
        ((d[i + 8] << 24) | (d[i + 9] << 16) | (d[i + 10] << 8) | d[i + 11]) >>> 0;
      const lo =
        ((d[i + 12] << 24) | (d[i + 13] << 16) | (d[i + 14] << 8) | d[i + 15]) >>> 0;
      size = hi * 2 ** 32 + lo;
      headerSize = 16;
    } else if (size === 0) {
      size = end - i; // extends to the end
    }
    if (size < headerSize || i + size > end) break;
    boxes.push({
      type,
      start: i,
      size,
      headerSize,
      contentStart: i + headerSize,
      end: i + size,
    });
    i += size;
  }
  return boxes;
}

// Find the first box of `type` that actually has enough content bytes to read
// the fields we touch (guards against truncated/corrupt boxes in the wild).
function findSafeBox(d, start, end, type, minContent) {
  for (const b of parseBoxes(d, start, end)) {
    if (b.type !== type) continue;
    if (b.contentStart + minContent <= b.end) return b;
  }
  return null;
}

const handlerOf = (d, trak) => {
  const mdia = findSafeBox(d, trak.contentStart, trak.end, 'mdia', 8);
  if (!mdia) return null;
  const hdlr = findSafeBox(d, mdia.contentStart, mdia.end, 'hdlr', 12);
  if (!hdlr) return null;
  return readType(d, hdlr.contentStart + 8);
};

/**
 * Remove (silence) the audio track from an MP4 by renaming its `trak` box to a
 * skipped `free` box. Returns a Uint8Array; identical to the input if there is
 * no audio track or the file is fragmented/unsupported.
 * @param {Uint8Array} input
 * @returns {{ bytes: Uint8Array, stripped: boolean }}
 */
export function stripAudioFromMp4(input) {
  const d = input instanceof Uint8Array ? input.slice() : new Uint8Array(input);
  const total = d.length;
  if (total < 16) return { bytes: d, stripped: false };

  const top = parseBoxes(d, 0, total);
  if (top.some((b) => b.type === 'moof')) {
    return { bytes: d, stripped: false }; // fragmented: don't touch
  }
  const moov = top.find((b) => b.type === 'moov');
  if (!moov) return { bytes: d, stripped: false };

  const moovKids = parseBoxes(d, moov.contentStart, moov.end);
  let stripped = false;

  for (const trak of moovKids) {
    if (trak.type !== 'trak') continue;
    if (handlerOf(d, trak) === 'soun') {
      writeType(d, trak.start + 4, TYPE); // rename trak -> free (same size)
      stripped = true;
    }
  }

  return { bytes: d, stripped };
}

// Inspect available track handler types (used by tests/diagnostics).
export function mp4TrackTypes(input) {
  const d = input instanceof Uint8Array ? input : new Uint8Array(input);
  const top = parseBoxes(d, 0, d.length);
  const moov = top.find((b) => b.type === 'moov');
  if (!moov) return [];
  const out = [];
  for (const trak of parseBoxes(d, moov.contentStart, moov.end)) {
    if (trak.type !== 'trak') continue;
    const h = handlerOf(d, trak);
    if (h) out.push(h);
  }
  return out;
}

function readU32(d, off) {
  return ((d[off] << 24) | (d[off + 1] << 16) | (d[off + 2] << 8) | d[off + 3]) >>> 0;
}

function readU64(d, off) {
  return readU32(d, off) * 2 ** 32 + readU32(d, off + 4);
}

// Best-effort media info: duration (seconds) from mvhd, and pixel dimensions
// from the video track's tkhd (so Telegram gets real w/h/duration).
export function mp4Info(input) {
  const d = input instanceof Uint8Array ? input : new Uint8Array(input);
  const top = parseBoxes(d, 0, d.length);
  const moov = top.find((b) => b.type === 'moov');
  const info = { hasAudio: false, duration: 0, width: 0, height: 0 };
  if (!moov) return info;

  // mvhd gives an overall duration/timescale.
  const mvhd = findSafeBox(d, moov.contentStart, moov.end, 'mvhd', 20);
  if (mvhd) {
    const cs = mvhd.contentStart;
    const version = d[cs];
    if (version === 1 && cs + 32 <= mvhd.end) {
      const ts = readU32(d, cs + 4 + 16);
      const dur = readU64(d, cs + 4 + 20);
      if (ts) info.duration = dur / ts;
    } else if (cs + 20 <= mvhd.end) {
      const ts = readU32(d, cs + 4 + 8);
      const dur = readU32(d, cs + 4 + 12);
      if (ts) info.duration = dur / ts;
    }
  }

  for (const trak of parseBoxes(d, moov.contentStart, moov.end)) {
    if (trak.type !== 'trak') continue;
    const handler = handlerOf(d, trak);
    if (handler === 'soun') info.hasAudio = true;
    if (handler === 'vide') {
      // tkhd: v0 84 bytes (width at +76, height at +80); v1 96 bytes (+88, +92).
      const tkhd = findSafeBox(d, trak.contentStart, trak.end, 'tkhd', 12);
      if (tkhd) {
        const cs = tkhd.contentStart;
        const version = d[cs];
        const off = version === 1 ? cs + 88 : cs + 76;
        if (off + 8 <= tkhd.end) {
          const w = readU32(d, off) / 65536;
          const h = readU32(d, off + 4) / 65536;
          if (w > 0 && h > 0) {
            info.width = Math.round(w);
            info.height = Math.round(h);
          }
        }
      }
    }
  }
  return info;
}
