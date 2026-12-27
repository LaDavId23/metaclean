// Removes metadata from still images without touching the pixels.
// JPEG, PNG and WebP are rewritten at the container level; HEIC / AVIF have their
// metadata items blanked in place. Every other format returns null from
// stripImage(), and the caller re-encodes it.
// Works on Uint8Array, so the same code runs in the browser and in Node tests.

const ascii = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));

function startsWith(bytes, offset, prefix) {
  if (offset + prefix.length > bytes.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[offset + i] !== prefix[i]) return false;
  }
  return true;
}

function concat(parts) {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const unique = (items) => [...new Set(items)];

export class StripError extends Error {}

const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

/** Returns { data, ext, mime, removed } or null when the format has to be re-encoded. */
export function stripImage(bytes) {
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return stripJPEG(bytes);
    if (startsWith(bytes, 0, PNG_SIGNATURE)) return stripPNG(bytes);
    if (startsWith(bytes, 0, ascii('RIFF')) && startsWith(bytes, 8, ascii('WEBP'))) return stripWebP(bytes);
    if (isHEIF(bytes)) return stripHEIF(bytes);
  } catch (error) {
    if (!(error instanceof StripError)) throw error;
  }
  return null;
}

// MARK: JPEG

const EXIF_HEADER = ascii('Exif\0\0');
const XMP_HEADER = ascii('http://ns.adobe.com/x');
const ICC_HEADER = ascii('ICC_PROFILE\0');

export function stripJPEG(b) {
  const broken = () => new StripError('Пошкоджений JPEG');
  const parts = [b.subarray(0, 2)];
  const removed = [];
  let orientation = 1;
  let insertAt = 1;
  let sawEOI = false;
  let i = 2;

  while (i + 1 < b.length) {
    if (b[i] !== 0xff) throw broken();
    const marker = b[i + 1];
    if (marker === 0xff) { i += 1; continue; }
    if (marker === 0xd9) {
      parts.push(b.subarray(i, i + 2));
      sawEOI = true;
      i += 2;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(b.subarray(i, i + 2));
      i += 2;
      continue;
    }
    if (i + 3 >= b.length) throw broken();
    const length = (b[i + 2] << 8) | b[i + 3];
    const end = i + 2 + length;
    if (length < 2 || end > b.length) throw broken();
    const payload = i + 4;

    let keep = true;
    if (marker === 0xe0) {
      keep = true; // JFIF
    } else if (marker === 0xe1) {
      keep = false;
      if (startsWith(b, payload, EXIF_HEADER) && payload + 6 <= end) {
        const value = exifOrientation(b.subarray(payload + 6, end));
        if (value !== null) orientation = value;
        removed.push('EXIF');
      } else if (startsWith(b, payload, XMP_HEADER)) {
        removed.push('XMP');
      } else {
        removed.push('APP1');
      }
    } else if (marker === 0xe2) {
      keep = startsWith(b, payload, ICC_HEADER) && payload + ICC_HEADER.length <= end;
      if (!keep) removed.push('APP2 (MPF)');
    } else if (marker === 0xeb) {
      keep = false;
      removed.push('C2PA / JUMBF');
    } else if (marker === 0xed) {
      keep = false;
      removed.push('IPTC / Photoshop');
    } else if (marker === 0xee) {
      keep = true; // Adobe colour transform, needed for correct colours
    } else if (marker >= 0xe3 && marker <= 0xef) {
      keep = false;
      removed.push(`APP${marker - 0xe0}`);
    } else if (marker === 0xfe) {
      keep = false;
      removed.push('Коментар');
    }

    if (keep) {
      const wasFirst = parts.length === 1;
      parts.push(b.subarray(i, end));
      if (marker === 0xe0 && wasFirst) insertAt = 2;
    }
    i = end;

    if (marker === 0xda) {
      // Entropy-coded data runs until the next real marker.
      let j = i;
      let found = false;
      while (j + 1 < b.length) {
        if (b[j] === 0xff) {
          const next = b[j + 1];
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) j += 2;
          else if (next === 0xff) j += 1;
          else { found = true; break; }
        } else {
          j += 1;
        }
      }
      if (!found) j = b.length;
      parts.push(b.subarray(i, j));
      i = j;
    }
  }

  if (!sawEOI) parts.push(Uint8Array.of(0xff, 0xd9));
  else if (i < b.length) removed.push('Дані після кінця файлу');

  if (orientation >= 2 && orientation <= 8) {
    parts.splice(insertAt, 0, orientationSegment(orientation));
  }

  return { data: concat(parts), ext: 'jpg', mime: 'image/jpeg', removed: unique(removed) };
}

function exifOrientation(t) {
  if (t.length < 14) return null;
  const little = t[0] === 0x49;
  const u16 = (o) => {
    if (o < 0 || o + 1 >= t.length) return null;
    return little ? t[o] | (t[o + 1] << 8) : (t[o] << 8) | t[o + 1];
  };
  const u32 = (o) => {
    if (o < 0 || o + 3 >= t.length) return null;
    return little
      ? t[o] + t[o + 1] * 2 ** 8 + t[o + 2] * 2 ** 16 + t[o + 3] * 2 ** 24
      : t[o] * 2 ** 24 + t[o + 1] * 2 ** 16 + t[o + 2] * 2 ** 8 + t[o + 3];
  };
  const ifd = u32(4);
  if (ifd === null) return null;
  const count = u16(ifd);
  if (count === null) return null;
  for (let k = 0; k < count; k++) {
    const entry = ifd + 2 + k * 12;
    const tag = u16(entry);
    if (tag === null) return null;
    if (tag === 0x0112) {
      const value = u16(entry + 8);
      if (value !== null) return Math.min(value, 255);
    }
  }
  return null;
}

/** The smallest EXIF block that carries only the rotation, so the picture does not turn sideways. */
function orientationSegment(orientation) {
  return Uint8Array.of(
    0xff, 0xe1, 0x00, 0x22,
    0x45, 0x78, 0x69, 0x66, 0x00, 0x00,             // "Exif\0\0"
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // TIFF header, big endian
    0x00, 0x01,                                     // one entry
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,                         // no next IFD
  );
}

// MARK: PNG

/** Chunks that affect how the picture looks. Everything else is dropped. */
const PNG_KEEP = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT',
  'bKGD', 'pHYs', 'hIST', 'sPLT', 'acTL', 'fcTL', 'fdAT', 'cICP', 'mDCV', 'cLLI',
]);

const fourcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

export function stripPNG(b) {
  const broken = () => new StripError('Пошкоджений PNG');
  const parts = [PNG_SIGNATURE];
  const removed = [];
  let i = 8;
  let sawEnd = false;

  while (i + 12 <= b.length) {
    const length = b[i] * 2 ** 24 + b[i + 1] * 2 ** 16 + b[i + 2] * 2 ** 8 + b[i + 3];
    const end = i + 12 + length;
    if (end > b.length) throw broken();
    const type = fourcc(b, i + 4);

    if (PNG_KEEP.has(type)) {
      parts.push(b.subarray(i, end));
    } else if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      let stop = i + 8;
      const limit = Math.min(i + 8 + length, i + 8 + 79);
      while (stop < limit && b[stop] !== 0) stop++;
      const keyword = new TextDecoder().decode(b.subarray(i + 8, stop));
      removed.push(keyword ? `Текст: ${keyword}` : 'Текст');
    } else if (type === 'caBX') {
      removed.push('C2PA / JUMBF');
    } else if (type === 'eXIf') {
      removed.push('EXIF');
    } else {
      removed.push(type);
    }

    i = end;
    if (type === 'IEND') { sawEnd = true; break; }
  }

  if (!sawEnd) throw broken();
  if (i < b.length) removed.push('Дані після кінця файлу');
  return { data: concat(parts), ext: 'png', mime: 'image/png', removed: unique(removed) };
}

// MARK: WebP

const WEBP_KEEP = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP']);

export function stripWebP(b) {
  const broken = () => new StripError('Пошкоджений WebP');
  const parts = [];
  const removed = [];
  let hasPicture = false;
  let i = 12;

  while (i + 8 <= b.length) {
    const type = fourcc(b, i + 4 - 4);
    const length = b[i + 4] + b[i + 5] * 2 ** 8 + b[i + 6] * 2 ** 16 + b[i + 7] * 2 ** 24;
    const end = i + 8 + length + (length & 1);
    if (i + 8 + length > b.length) throw broken();
    const stop = Math.min(end, b.length);

    if (WEBP_KEEP.has(type)) {
      if (type === 'VP8X' && length >= 1) {
        const chunk = b.slice(i, stop);
        chunk[8] &= ~0x0c; // clear the "has EXIF" and "has XMP" flags
        parts.push(chunk);
      } else {
        parts.push(b.subarray(i, stop));
      }
      if (type === 'VP8 ' || type === 'VP8L' || type === 'ANMF') hasPicture = true;
    } else if (type === 'EXIF') {
      removed.push('EXIF');
    } else if (type === 'XMP ') {
      removed.push('XMP');
    } else if (type === 'C2PA') {
      removed.push('C2PA / JUMBF');
    } else {
      removed.push(type.trim() || 'Невідомий блок');
    }
    i = end;
  }

  if (!hasPicture) throw broken();
  if (i < b.length) removed.push('Дані після кінця файлу');

  const body = concat(parts);
  const size = body.length + 4;
  const header = Uint8Array.of(
    0x52, 0x49, 0x46, 0x46,
    size & 255, (size >>> 8) & 255, (size >>> 16) & 255, (size >>> 24) & 255,
    0x57, 0x45, 0x42, 0x50,
  );
  return { data: concat([header, body]), ext: 'webp', mime: 'image/webp', removed: unique(removed) };
}

// MARK: HEIC / AVIF

const HEIF_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevm', 'hevs', 'mif1', 'msf1', 'avif', 'avis']);
const HEIF_TOP_KEEP = new Set(['ftyp', 'meta', 'mdat', 'moov', 'free', 'skip', 'wide']);
// Identifiers of the `uuid` boxes that carry Content Credentials and XMP.
const UUID_C2PA = ['d8fec3d6', '1b0e483c', '92975828', '877ec481'].join('');
const UUID_XMP = ['be7acfcb', '97a942e8', '9c719994', '91e3afac'].join('');

const be32 = (b, o) => b[o] * 2 ** 24 + b[o + 1] * 2 ** 16 + b[o + 2] * 2 ** 8 + b[o + 3];

function beUint(b, o, width) {
  let value = 0;
  for (let i = 0; i < width; i++) value = value * 256 + b[o + i];
  return value;
}

function isHEIF(b) {
  return b.length >= 16 && fourcc(b, 4) === 'ftyp' && HEIF_BRANDS.has(fourcc(b, 8));
}

function* boxes(b, from, to) {
  let p = from;
  while (p + 8 <= to) {
    let len = be32(b, p);
    let hdr = 8;
    if (len === 1) {
      if (p + 16 > to) return;
      len = beUint(b, p + 8, 8);
      hdr = 16;
    } else if (len === 0) {
      len = to - p;
    }
    if (len < hdr || p + len > to) return;
    yield { type: fourcc(b, p + 4), start: p, body: p + hdr, end: p + len };
    p += len;
  }
}

/** The smallest Exif item: a TIFF header with an empty directory. The rest of the item becomes zeros. */
const EMPTY_EXIF_ITEM = Uint8Array.of(
  0, 0, 0, 6, 0x45, 0x78, 0x69, 0x66, 0, 0,
  0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0,
);

export function stripHEIF(source) {
  const broken = () => new StripError('Пошкоджений HEIC');
  const b = source.slice();
  const removed = [];
  let meta = null;
  let end = 0;

  for (const box of boxes(b, 0, b.length)) {
    end = box.end;
    if (box.type === 'meta' && !meta) {
      meta = box;
    } else if (!HEIF_TOP_KEEP.has(box.type)) {
      let name = `Блок «${box.type.trim()}»`;
      if (box.type === 'uuid' && box.body + 16 <= box.end) {
        let hex = '';
        for (let i = 0; i < 16; i++) hex += b[box.body + i].toString(16).padStart(2, '0');
        name = hex === UUID_C2PA ? 'C2PA / JUMBF' : hex === UUID_XMP ? 'XMP' : 'Службовий блок (uuid)';
      }
      removed.push(name);
      b.set(ascii('free'), box.start + 4);
      b.fill(0, box.body, box.end);
    }
  }
  if (!meta) throw broken();

  // Which items are metadata?
  let iinf = null;
  let iloc = null;
  let idat = null;
  for (const box of boxes(b, meta.body + 4, meta.end)) {
    if (box.type === 'iinf') iinf = box;
    else if (box.type === 'iloc') iloc = box;
    else if (box.type === 'idat') idat = box;
  }
  if (!iinf || !iloc) throw broken();

  const kinds = new Map(); // item id -> 'EXIF' | 'XMP' | ...
  const entriesAt = iinf.body + (b[iinf.body] === 0 ? 6 : 8);
  for (const infe of boxes(b, entriesAt, iinf.end)) {
    if (infe.type !== 'infe') continue;
    const version = b[infe.body];
    if (version < 2) continue;
    const idWidth = version === 2 ? 2 : 4;
    const id = beUint(b, infe.body + 4, idWidth);
    const typeAt = infe.body + 4 + idWidth + 2;
    if (typeAt + 4 > infe.end) continue;
    const type = fourcc(b, typeAt);
    if (type === 'Exif') {
      kinds.set(id, 'EXIF');
    } else if (type === 'mime' || type === 'uri ') {
      const text = new TextDecoder('latin1').decode(b.subarray(typeAt + 4, infe.end));
      kinds.set(id, /c2pa|jumbf/i.test(text) ? 'C2PA / JUMBF' : /rdf\+xml|xmp/i.test(text) ? 'XMP' : 'Вбудовані метадані');
    } else if (type === 'c2pa' || type === 'jumb') {
      kinds.set(id, 'C2PA / JUMBF');
    }
  }

  // Where do they live?
  const version = b[iloc.body];
  if (version > 2) throw broken();
  let p = iloc.body + 4;
  const offsetSize = b[p] >> 4;
  const lengthSize = b[p] & 15;
  const baseSize = b[p + 1] >> 4;
  const indexSize = version > 0 ? b[p + 1] & 15 : 0;
  p += 2;
  const count = beUint(b, p, version < 2 ? 2 : 4);
  p += version < 2 ? 2 : 4;

  for (let n = 0; n < count; n++) {
    if (p + 6 > iloc.end) throw broken();
    const id = beUint(b, p, version < 2 ? 2 : 4);
    p += version < 2 ? 2 : 4;
    let method = 0;
    if (version > 0) {
      method = b[p + 1] & 15;
      p += 2;
    }
    p += 2; // data reference index
    const base = beUint(b, p, baseSize);
    p += baseSize;
    const extents = beUint(b, p, 2);
    p += 2;
    for (let e = 0; e < extents; e++) {
      p += indexSize;
      const offset = beUint(b, p, offsetSize);
      p += offsetSize;
      const length = beUint(b, p, lengthSize);
      p += lengthSize;
      if (p > iloc.end) throw broken();
      const kind = kinds.get(id);
      if (!kind) continue;

      let from;
      let limit;
      if (method === 0) {
        from = base + offset;
        limit = b.length;
      } else if (method === 1 && idat) {
        from = idat.body + base + offset;
        limit = idat.end;
      } else {
        throw broken(); // metadata kept somewhere this code cannot reach: re-encode instead
      }
      const to = length === 0 ? limit : from + length;
      if (from < 0 || to > limit || from > to) throw broken();
      // Never write over the index itself.
      if (method === 0 && from < meta.end && to > meta.start) throw broken();

      if (e === 0 && kind === 'EXIF' && to - from >= EMPTY_EXIF_ITEM.length) {
        b.set(EMPTY_EXIF_ITEM, from);
        b.fill(0, from + EMPTY_EXIF_ITEM.length, to);
      } else {
        b.fill(kind === 'XMP' ? 0x20 : 0, from, to);
      }
      removed.push(kind);
    }
  }

  let data = b;
  if (end > 0 && end < b.length) {
    data = b.subarray(0, end);
    removed.push('Дані після кінця файлу');
  }
  const avif = fourcc(b, 8).startsWith('avi');
  return { data, ext: avif ? 'avif' : 'heic', mime: avif ? 'image/avif' : 'image/heic', removed: unique(removed) };
}

// MARK: Provenance labels

const NEEDLES = [
  [ascii('c2pa'), 'C2PA Content Credentials'],
  [ascii('trainedAlgorithmicMedia'), 'IPTC: створено алгоритмом'],
  [ascii('TrainedAlgorithmicMedia'), 'IPTC: змінено алгоритмом'],
];

function indexOf(bytes, needle) {
  const first = needle[0];
  const last = bytes.length - needle.length;
  let i = bytes.indexOf(first);
  while (i !== -1 && i <= last) {
    if (startsWith(bytes, i, needle)) return i;
    i = bytes.indexOf(first, i + 1);
  }
  return -1;
}

/** Looks for the usual provenance labels in raw bytes: shown to the user and re-checked after cleaning. */
export function findProvenance(bytes) {
  return NEEDLES.filter(([needle]) => indexOf(bytes, needle) !== -1).map(([, label]) => label);
}
