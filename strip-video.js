// Removes metadata from MP4 / MOV files without re-encoding.
//
// Every change is made "in place": a box that has to go is renamed to `free`
// and its contents are overwritten with zeros. Nothing moves, so the sample
// offsets stored in the file stay valid and the picture and sound are copied
// byte for byte. The file is read in slices, so large videos are not loaded
// into memory; only the index (`moov`) is.

export class VideoError extends Error {}

const TOP_KEEP = new Set(['ftyp', 'moov', 'mdat', 'moof', 'mfra', 'sidx', 'styp', 'ssix', 'pdin', 'wide', 'prft']);
const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'mvex', 'moof', 'traf', 'mfra']);
const SCRUB = new Set(['udta', 'meta', 'uuid', 'free', 'skip']);
const KEPT_HANDLERS = new Set(['vide', 'soun']);
const MAX_INDEX_BYTES = 256 * 1024 * 1024;

const UUID_NAMES = {
  'be7acfcb97a942e89c71999491e3afac': 'XMP',
  'd8fec3d61b0e483c92975828877ec481': 'C2PA / JUMBF',
  'ffcc8263f8554a938814587a02521fdd': 'Дані сферичного відео',
};

const TAG_NAMES = {
  '©xyz': 'Геолокація', 'loci': 'Геолокація', 'location.ISO6709': 'Геолокація', 'location': 'Геолокація',
  '©nam': 'Назва', 'titl': 'Назва', 'title': 'Назва', 'displayname': 'Назва',
  '©too': 'Програма', '©swr': 'Програма', 'swre': 'Програма', 'software': 'Програма', 'encoder': 'Програма',
  '©mak': 'Виробник', 'make': 'Виробник',
  '©mod': 'Модель', 'model': 'Модель',
  '©day': 'Дата створення', 'creationdate': 'Дата створення', 'date': 'Дата створення',
  '©ART': 'Автор', 'auth': 'Автор', 'artist': 'Автор', 'author': 'Автор',
  '©cmt': 'Коментар', 'comment': 'Коментар',
  '©des': 'Опис', 'dscp': 'Опис', 'desc': 'Опис', 'description': 'Опис',
  '©cpy': 'Авторські права', 'cprt': 'Авторські права', 'copyright': 'Авторські права',
  'XMP_': 'XMP',
};

const u32 = (b, o) => b[o] * 2 ** 24 + b[o + 1] * 2 ** 16 + b[o + 2] * 2 ** 8 + b[o + 3];
const u64 = (b, o) => u32(b, o) * 2 ** 32 + u32(b, o + 4);
const fourcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
const isType = (text) => /^[\x20-\x7e\xa9]{4}$/.test(text);

function setType(b, o, text) {
  for (let i = 0; i < 4; i++) b[o + i] = text.charCodeAt(i);
}

function anyNonZero(b, from, to) {
  for (let i = from; i < to; i++) if (b[i] !== 0) return true;
  return false;
}

/** Yields the child boxes found in b[from, to). Stops quietly at the first malformed one. */
function* children(b, from, to) {
  let p = from;
  while (p + 8 <= to) {
    let len = u32(b, p);
    let hdr = 8;
    const type = fourcc(b, p + 4);
    if (len === 1) {
      if (p + 16 > to) return;
      len = u64(b, p + 8);
      hdr = 16;
    } else if (len === 0) {
      len = to - p;
    }
    if (len < hdr || p + len > to) return;
    yield { type, start: p, body: p + hdr, end: p + len };
    p += len;
  }
}

function find(b, box, type) {
  for (const child of children(b, box.body, box.end)) if (child.type === type) return child;
  return null;
}

function findPath(b, box, path) {
  let current = box;
  for (const type of path) {
    current = current && find(b, current, type);
  }
  return current;
}

// MARK: Reporting

function tagName(key) {
  if (TAG_NAMES[key]) return TAG_NAMES[key];
  const short = key.replace(/^com\.apple\.quicktime\./, '').replace(/^com\.android\./, '');
  return TAG_NAMES[short] || null;
}

/** Collects readable names of what a `udta` or `meta` box holds, before it is erased. */
function describeTags(b, box, removed) {
  const before = removed.size;
  const visit = (parent, isMeta, depth) => {
    let from = parent.body;
    // An ISO `meta` box starts with 4 bytes of version and flags; the QuickTime one does not.
    if (isMeta && from + 8 <= parent.end && !isType(fourcc(b, from + 4))) from += 4;
    for (const child of children(b, from, parent.end)) {
      if (child.type === 'keys') {
        let p = child.body + 8;
        const count = child.body + 8 <= child.end ? u32(b, child.body + 4) : 0;
        for (let k = 0; k < count && p + 8 <= child.end; k++) {
          const size = u32(b, p);
          if (size < 8 || p + size > child.end) break;
          const key = new TextDecoder().decode(b.subarray(p + 8, p + size));
          removed.add(tagName(key) || `Тег: ${key.split('.').pop()}`);
          p += size;
        }
      } else if (child.type === 'meta' && depth < 3) {
        visit(child, true, depth + 1);
      } else if (child.type === 'ilst' && depth < 3) {
        visit(child, false, depth + 1);
      } else {
        const name = tagName(child.type);
        if (name) removed.add(name);
      }
    }
  };
  visit(box, box.type === 'meta', 0);
  if (removed.size === before) removed.add(box.type === 'udta' ? 'Теги файлу' : 'Метадані');
}

// MARK: Editing the index

function scrub(b, box) {
  setType(b, box.start + 4, 'free');
  b.fill(0, box.body, box.end);
}

function zeroTimes(b, box, removed) {
  // version (1) + flags (3), then creation and modification time
  const width = b[box.body] === 1 ? 16 : 8;
  const from = box.body + 4;
  if (from + width > box.end) return;
  if (anyNonZero(b, from, from + width)) {
    b.fill(0, from, from + width);
    removed.add('Дата створення');
  }
}

function trackId(b, tkhd) {
  const at = tkhd.body + (b[tkhd.body] === 1 ? 20 : 12);
  return at + 4 <= tkhd.end ? u32(b, at) : null;
}

/** Byte ranges of the samples that belong to a track, in file offsets. */
function sampleRanges(b, trak) {
  const stbl = findPath(b, trak, ['mdia', 'minf', 'stbl']);
  if (!stbl) return [];
  const stsc = find(b, stbl, 'stsc');
  const stsz = find(b, stbl, 'stsz') || find(b, stbl, 'stz2');
  const stco = find(b, stbl, 'stco') || find(b, stbl, 'co64');
  if (!stsc || !stsz || !stco) return [];

  let sizeOf;
  let sampleCount;
  if (stsz.type === 'stsz') {
    const fixed = u32(b, stsz.body + 4);
    sampleCount = u32(b, stsz.body + 8);
    if (fixed === 0 && stsz.body + 12 + sampleCount * 4 > stsz.end) return [];
    sizeOf = (n) => (fixed !== 0 ? fixed : u32(b, stsz.body + 12 + n * 4));
  } else {
    const bits = b[stsz.body + 7];
    sampleCount = u32(b, stsz.body + 8);
    if (bits !== 8 && bits !== 16) return [];
    if (stsz.body + 12 + sampleCount * (bits / 8) > stsz.end) return [];
    sizeOf = (n) => (bits === 8 ? b[stsz.body + 12 + n] : (b[stsz.body + 12 + n * 2] << 8) | b[stsz.body + 13 + n * 2]);
  }

  const wide = stco.type === 'co64';
  const chunkCount = u32(b, stco.body + 4);
  if (stco.body + 8 + chunkCount * (wide ? 8 : 4) > stco.end) return [];
  const runCount = u32(b, stsc.body + 4);
  if (stsc.body + 8 + runCount * 12 > stsc.end) return [];

  const ranges = [];
  let sample = 0;
  let run = 0;
  let perChunk = 0;
  for (let chunk = 0; chunk < chunkCount && sample < sampleCount; chunk++) {
    while (run < runCount && u32(b, stsc.body + 8 + run * 12) === chunk + 1) {
      perChunk = u32(b, stsc.body + 12 + run * 12);
      run++;
    }
    const offset = wide ? u64(b, stco.body + 8 + chunk * 8) : u32(b, stco.body + 8 + chunk * 4);
    let size = 0;
    for (let k = 0; k < perChunk && sample < sampleCount; k++) size += sizeOf(sample++);
    if (size > 0) ranges.push([offset, offset + size]);
  }
  return ranges;
}

function cleanTrack(b, trak, state) {
  const hdlr = findPath(b, trak, ['mdia', 'hdlr']);
  const handler = hdlr && hdlr.body + 12 <= hdlr.end ? fourcc(b, hdlr.body + 8) : null;
  const isVideo = handler === 'vide';

  if (!state.fragmented && handler && !KEPT_HANDLERS.has(handler)) {
    const tkhd = find(b, trak, 'tkhd');
    const id = tkhd && trackId(b, tkhd);
    if (id !== null && id !== undefined) state.droppedIds.add(id);
    state.zeroRanges.push(...sampleRanges(b, trak));
    state.droppedTracks += 1;
    scrub(b, trak);
    return;
  }

  const visit = (box) => {
    for (const child of children(b, box.body, box.end)) {
      if (SCRUB.has(child.type)) {
        if (child.type === 'udta' || child.type === 'meta') describeTags(b, child, state.removed);
        else if (child.type === 'uuid') state.removed.add(uuidName(b, child));
        scrub(b, child);
      } else if (child.type === 'tkhd' || child.type === 'mdhd') {
        zeroTimes(b, child, state.removed);
      } else if (child.type === 'hdlr') {
        // Component name, e.g. "GoPro AVC" or "Core Media Video".
        b.fill(0, Math.min(child.body + 24, child.end), child.end);
      } else if (child.type === 'tref') {
        state.trefs.push(child);
      } else if (child.type === 'stsd' && isVideo) {
        clearCompressorNames(b, child, state.removed);
      } else if (CONTAINERS.has(child.type)) {
        visit(child);
      }
    }
  };
  visit(trak);
}

function clearCompressorNames(b, stsd, removed) {
  for (const entry of children(b, stsd.body + 8, stsd.end)) {
    const from = entry.start + 50;
    const to = from + 32;
    if (to <= entry.end && anyNonZero(b, from, to)) {
      b.fill(0, from, to);
      removed.add('Назва кодувальника');
    }
  }
}

function uuidName(b, box) {
  if (box.body + 16 > box.end) return 'uuid';
  let hex = '';
  for (let i = 0; i < 16; i++) hex += b[box.body + i].toString(16).padStart(2, '0');
  return UUID_NAMES[hex] || 'Службовий блок (uuid)';
}

/** Cleans a `moov`, `moof` or `mfra` box held in memory. `b` is the whole box. */
function cleanIndex(b, state) {
  const root = children(b, 0, b.length).next().value;
  if (!root) throw new VideoError('Пошкоджений відеофайл');

  const visit = (box) => {
    for (const child of children(b, box.body, box.end)) {
      if (SCRUB.has(child.type)) {
        if (child.type === 'udta' || child.type === 'meta') describeTags(b, child, state.removed);
        else if (child.type === 'uuid') state.removed.add(uuidName(b, child));
        scrub(b, child);
      } else if (child.type === 'mvhd') {
        zeroTimes(b, child, state.removed);
      } else if (child.type === 'trak') {
        cleanTrack(b, child, state);
      } else if (CONTAINERS.has(child.type)) {
        visit(child);
      }
    }
  };
  visit(root);

  // A kept track must not point at a track that is gone.
  for (const tref of state.trefs) {
    let dangling = false;
    for (const ref of children(b, tref.body, tref.end)) {
      for (let p = ref.body; p + 4 <= ref.end; p += 4) {
        if (state.droppedIds.has(u32(b, p))) dangling = true;
      }
    }
    if (dangling) scrub(b, tref);
  }
  state.trefs = [];
}

// MARK: File level

async function readBytes(file, from, to) {
  return new Uint8Array(await file.slice(from, to).arrayBuffer());
}

const ZEROS = new Uint8Array(1 << 20);

function zeroParts(length) {
  const parts = [];
  for (let left = length; left > 0; left -= ZEROS.length) {
    parts.push(left >= ZEROS.length ? ZEROS : ZEROS.subarray(0, left));
  }
  return parts;
}

/**
 * @param {Blob} file  the original video
 * @returns {Promise<{ blob: Blob, ext: string, mime: string, removed: string[] }>}
 */
export async function stripVideo(file) {
  const size = file.size;
  const boxes = [];
  let pos = 0;
  while (pos + 8 <= size) {
    const head = await readBytes(file, pos, Math.min(pos + 16, size));
    let len = u32(head, 0);
    let hdr = 8;
    const type = fourcc(head, 4);
    if (len === 1) {
      if (head.length < 16) break;
      len = u64(head, 8);
      hdr = 16;
    } else if (len === 0) {
      len = size - pos;
    }
    if (len < hdr || !isType(type)) break;
    if (pos + len > size) {
      if (boxes.length === 0) break;
      throw new VideoError('Файл обірваний: він коротший, ніж має бути');
    }
    boxes.push({ type, start: pos, body: pos + hdr, end: pos + len });
    pos += len;
  }

  const moov = boxes.find((box) => box.type === 'moov');
  if (!moov || !boxes.some((box) => box.type === 'ftyp' || box.type === 'mdat' || box.type === 'moof')) {
    throw new VideoError('Цей формат відео не підтримується (потрібен MP4 або MOV)');
  }

  const state = {
    removed: new Set(),
    fragmented: boxes.some((box) => box.type === 'moof'),
    droppedIds: new Set(),
    droppedTracks: 0,
    zeroRanges: [],
    trefs: [],
  };

  // Each patch replaces bytes [start, end) with `data`, or with zeros when data is null.
  const patches = [];

  for (const box of boxes) {
    if (box.type === 'moov' || box.type === 'moof' || box.type === 'mfra') {
      if (box.end - box.start > MAX_INDEX_BYTES) throw new VideoError('Завеликий індекс відео');
      const bytes = await readBytes(file, box.start, box.end);
      cleanIndex(bytes, state);
      patches.push({ start: box.start, end: box.end, data: bytes });
    } else if (!TOP_KEEP.has(box.type)) {
      const head = await readBytes(file, box.start, Math.min(box.body + 16, box.end));
      if (box.type === 'uuid') {
        state.removed.add(uuidName(head, { body: box.body - box.start, end: head.length }));
      } else if (box.type === 'udta' || box.type === 'meta') {
        state.removed.add(box.type === 'udta' ? 'Теги файлу' : 'Метадані');
      } else if (box.type !== 'free' && box.type !== 'skip') {
        state.removed.add(`Блок «${box.type.trim()}»`);
      }
      setType(head, 4, 'free');
      patches.push({ start: box.start, end: box.body, data: head.subarray(0, box.body - box.start) });
      if (box.end > box.body) patches.push({ start: box.body, end: box.end, data: null });
    }
  }

  // Erase the samples of the service tracks, but only inside the media data.
  const media = boxes.filter((box) => box.type === 'mdat');
  const ranges = state.zeroRanges
    .filter(([from, to]) => media.some((box) => from >= box.body && to <= box.end))
    .sort((a, b) => a[0] - b[0]);
  let last = null;
  for (const [from, to] of ranges) {
    if (last && from <= last.end) {
      last.end = Math.max(last.end, to);
    } else {
      last = { start: from, end: to, data: null };
      patches.push(last);
    }
  }

  if (state.droppedTracks > 0) state.removed.add(`Службові доріжки: ${state.droppedTracks}`);
  if (pos < size) state.removed.add('Дані після кінця файлу');

  patches.sort((a, b) => a.start - b.start);
  const parts = [];
  let cursor = 0;
  for (const patch of patches) {
    if (patch.start < cursor) continue; // overlapping patch: keep the earlier one
    if (patch.start > cursor) parts.push(file.slice(cursor, patch.start));
    if (patch.data) parts.push(patch.data);
    else parts.push(...zeroParts(patch.end - patch.start));
    cursor = patch.end;
  }
  if (cursor < pos) parts.push(file.slice(cursor, pos));

  const ftyp = boxes.find((box) => box.type === 'ftyp');
  let quickTime = !ftyp;
  if (ftyp) {
    const brand = await readBytes(file, ftyp.body, Math.min(ftyp.body + 4, ftyp.end));
    quickTime = brand.length === 4 && fourcc(brand, 0) === 'qt  ';
  }
  const mime = quickTime ? 'video/quicktime' : 'video/mp4';
  return {
    blob: new Blob(parts, { type: mime }),
    ext: quickTime ? 'mov' : 'mp4',
    mime,
    removed: [...state.removed],
  };
}
