import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { findProvenance, stripImage, stripJPEG, stripPNG, stripWebP } from '../strip-image.js';
import { stripVideo, VideoError } from '../strip-video.js';

const fixture = (name) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
const ascii = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));
const has = (bytes, text) => Buffer.from(bytes).includes(Buffer.from(text, 'latin1'));

// The expected_* files were produced by the iPhone app's ImageStripper, which is
// covered by its own tests. The web port has to give the same bytes.

test('JPEG matches the iPhone implementation byte for byte', () => {
  const result = stripImage(fixture('test_gps.jpg'));
  assert.deepEqual(result.removed, ['EXIF', 'IPTC / Photoshop']);
  assert.equal(result.ext, 'jpg');
  assert.deepEqual(Buffer.from(result.data), Buffer.from(fixture('expected_gps.jpg')));
  for (const text of ['secret', 'GenTool', 'TestCam', 'LensX', 'trainedAlgorithmicMedia']) {
    assert.ok(has(fixture('test_gps.jpg'), text), `fixture should contain ${text}`);
    assert.ok(!has(result.data, text), `${text} is still in the file`);
  }
});

test('JPEG keeps only the rotation from EXIF', () => {
  const result = stripJPEG(fixture('test_gps.jpg'));
  // SOI, JFIF, then the 36-byte orientation block with value 6
  const at = Buffer.from(result.data).indexOf(Buffer.from('Exif\0\0'));
  assert.ok(at > 0);
  assert.equal(result.data[at + 6 + 8 + 2 + 9], 6);
});

test('JPEG drops data after the end marker', () => {
  const source = fixture('test_gps.jpg');
  const padded = new Uint8Array(source.length + 9);
  padded.set(source);
  padded.set(ascii('c2pa junk'), source.length);
  const result = stripJPEG(padded);
  assert.ok(result.removed.includes('Дані після кінця файлу'));
  assert.deepEqual(Buffer.from(result.data), Buffer.from(fixture('expected_gps.jpg')));
});

test('PNG matches the iPhone implementation byte for byte', () => {
  const source = fixture('test_ai.png');
  assert.deepEqual(findProvenance(source), ['C2PA Content Credentials']);
  const result = stripImage(source);
  assert.deepEqual(result.removed, ['Текст: parameters', 'C2PA / JUMBF', 'EXIF']);
  assert.deepEqual(Buffer.from(result.data), Buffer.from(fixture('expected_ai.png')));
  assert.ok(!has(result.data, 'Steps'));
  assert.deepEqual(findProvenance(result.data), []);
});

test('cleaning twice changes nothing', () => {
  const jpeg = stripJPEG(fixture('expected_gps.jpg'));
  assert.deepEqual(Buffer.from(jpeg.data), Buffer.from(fixture('expected_gps.jpg')));
  const png = stripPNG(fixture('expected_ai.png'));
  assert.deepEqual(png.removed, []);
  assert.deepEqual(Buffer.from(png.data), Buffer.from(fixture('expected_ai.png')));
});

function webpChunk(type, body) {
  const out = new Uint8Array(8 + body.length + (body.length & 1));
  out.set(ascii(type));
  new DataView(out.buffer).setUint32(4, body.length, true);
  out.set(body, 8);
  return out;
}

function webp(...chunks) {
  const size = 4 + chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(8 + size);
  out.set(ascii('RIFF'));
  new DataView(out.buffer).setUint32(4, size, true);
  out.set(ascii('WEBP'), 8);
  let at = 12;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
  return out;
}

test('WebP drops EXIF and XMP and clears their flags', () => {
  const vp8x = webpChunk('VP8X', Uint8Array.of(0x2c, 0, 0, 0, 63, 0, 0, 31, 0, 0)); // ICC + EXIF + XMP
  const picture = webpChunk('VP8 ', ascii('picture'));
  const source = webp(vp8x, webpChunk('ICCP', ascii('icc')), picture, webpChunk('EXIF', ascii('GPS secret')), webpChunk('XMP ', ascii('<x:xmpmeta c2pa/>')));
  const result = stripImage(source);
  assert.deepEqual(result.removed, ['EXIF', 'XMP']);
  assert.ok(!has(result.data, 'secret'));
  assert.ok(!has(result.data, 'xmpmeta'));
  assert.ok(has(result.data, 'picture'));
  assert.equal(result.data[20], 0x20, 'only the ICC flag stays');
  assert.equal(new DataView(result.data.buffer).getUint32(4, true), result.data.length - 8);
  assert.equal(result.data.length % 2, 0);
  assert.deepEqual(stripWebP(result.data).removed, []);
});

test('unknown and broken images fall back to re-encoding instead of crashing', () => {
  assert.equal(stripImage(Uint8Array.of(1, 2, 3, 4)), null);
  assert.equal(stripImage(new Uint8Array(0)), null);
  for (const name of ['test_gps.jpg', 'test_ai.png']) {
    const source = fixture(name);
    for (const cut of [3, 9, 10, 20, 40, 200, source.length >> 1, source.length - 1]) {
      stripImage(source.subarray(0, cut)); // must not throw
    }
  }
});

test('provenance labels', () => {
  assert.deepEqual(findProvenance(ascii('xx c2pa xx')), ['C2PA Content Credentials']);
  assert.deepEqual(findProvenance(ascii('cc2 c2p c2pb')), []);
  assert.deepEqual(findProvenance(ascii('trainedAlgorithmicMedia')), ['IPTC: створено алгоритмом']);
});

// MARK: Video

const u32 = (b, o) => new DataView(b.buffer, b.byteOffset).getUint32(o);
const type = (b, o) => String.fromCharCode(...b.subarray(o, o + 4));

function topLevel(bytes) {
  const boxes = [];
  for (let p = 0; p + 8 <= bytes.length;) {
    const len = u32(bytes, p);
    boxes.push({ type: type(bytes, p + 4), start: p, len });
    p += len;
  }
  return boxes;
}

for (const [name, tags] of [
  ['test_video.mov', ['Геолокація', 'Програма', 'Назва', 'Виробник']],
  ['test_video.mp4', ['Геолокація', 'Програма', 'Назва']],
]) {
  test(`${name}: tags go, picture and sound stay byte for byte`, async () => {
    const source = fixture(name);
    const result = await stripVideo(new Blob([source]));
    const out = new Uint8Array(await result.blob.arrayBuffer());

    assert.equal(out.length, source.length, 'nothing moves, so the size stays');
    for (const tag of [...tags, 'Дата створення']) assert.ok(result.removed.includes(tag), `${tag} not reported: ${result.removed}`);
    for (const text of ['GenTool', 'secret', 'TestCam', '+50.45', 'ISO6709']) assert.ok(!has(out, text), `${text} is still in the file`);
    assert.ok(has(source, 'GenTool') && has(source, 'secret'));

    const before = topLevel(source);
    const after = topLevel(out);
    assert.deepEqual(after.map((box) => [box.start, box.len]), before.map((box) => [box.start, box.len]));
    assert.ok(!after.some((box) => ['udta', 'meta', 'uuid'].includes(box.type)));
    const mdat = before.find((box) => box.type === 'mdat');
    assert.deepEqual(
      Buffer.from(out.subarray(mdat.start, mdat.start + mdat.len)),
      Buffer.from(source.subarray(mdat.start, mdat.start + mdat.len)),
    );
    assert.equal(result.ext, name.split('.').pop());

    const again = await stripVideo(result.blob);
    assert.deepEqual(again.removed, []);
    assert.deepEqual(Buffer.from(await again.blob.arrayBuffer()), Buffer.from(out));
  });
}

function box(name, ...parts) {
  const size = 8 + parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, size);
  out.set(ascii(name), 4);
  let at = 8;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

const be32 = (...values) => {
  const out = new Uint8Array(values.length * 4);
  values.forEach((value, i) => new DataView(out.buffer).setUint32(i * 4, value));
  return out;
};

function track(id, handler, chunkOffset, sampleSizes, extra = []) {
  const stbl = box('stbl',
    box('stsd', be32(0, 0)),
    box('stsc', be32(0, 1, 1, sampleSizes.length, 1)),
    box('stsz', be32(0, 0, sampleSizes.length, ...sampleSizes)),
    box('stco', be32(0, 1, chunkOffset)));
  return box('trak',
    box('tkhd', be32(0, 111, 222, id, 0)),
    ...extra,
    box('mdia',
      box('mdhd', be32(0, 333, 444, 1000, 1000, 0)),
      box('hdlr', be32(0, 0), ascii(handler), be32(0, 0, 0), ascii('Camera Brand Handler\0')),
      box('minf', box('stbl', ...[stbl.subarray(8)]))));
}

test('service tracks are erased together with their samples', async () => {
  const ftyp = box('ftyp', ascii('isom'), be32(0), ascii('isom'));
  const picture = ascii('PICTURE-SAMPLES!');
  const hidden = ascii('FACE@50.4N30.5E!');
  const mdatAt = ftyp.length;
  const mdat = box('mdat', picture, hidden);
  const moov = box('moov',
    box('mvhd', be32(0, 555, 666, 1000, 1000)),
    track(1, 'vide', mdatAt + 8, [8, 8], [box('tref', box('cdsc', be32(2)))]),
    track(2, 'meta', mdatAt + 8 + picture.length, [10, 6]),
    box('udta', box('\xa9xyz', ascii('+50.4500+030.5200/'))));
  const xmp = box('uuid', Uint8Array.from(Buffer.from('be7acfcb97a942e89c71999491e3afac', 'hex')), ascii('<xmp>owner name</xmp>'));
  const source = new Uint8Array([...ftyp, ...mdat, ...moov, ...xmp, ...ascii('tail')]);

  const result = await stripVideo(new Blob([source]));
  const out = new Uint8Array(await result.blob.arrayBuffer());

  assert.deepEqual(result.removed.sort(), ['XMP', 'Геолокація', 'Дата створення', 'Дані після кінця файлу', 'Службові доріжки: 1'].sort());
  assert.equal(out.length, source.length - 4, 'only the trailing bytes are cut');
  assert.ok(has(out, 'PICTURE-SAMPLES!'));
  for (const text of ['FACE@', 'owner name', '+50.45', 'Camera Brand', 'cdsc', 'tail']) assert.ok(!has(out, text), `${text} is still in the file`);
  assert.equal(result.ext, 'mp4');
  assert.ok(has(out, 'vide') && !has(out, 'meta'));
  assert.deepEqual((await stripVideo(result.blob)).removed, []);
});

test('files that are not MP4 or MOV are refused', async () => {
  await assert.rejects(stripVideo(new Blob([ascii('RIFF....AVI LIST')])), VideoError);
  await assert.rejects(stripVideo(new Blob([])), VideoError);
  const cut = fixture('test_video.mp4');
  await assert.rejects(stripVideo(new Blob([cut.subarray(0, cut.length - 100)])), VideoError);
});

// MARK: HEIC

test('HEIC: metadata items are blanked in place, the picture is untouched', () => {
  const source = fixture('test_gps.heic');
  for (const text of ['GenTool', 'TestCam', 'LensX', 'secret']) assert.ok(has(source, text), `fixture should contain ${text}`);
  const result = stripImage(source);
  assert.equal(result.ext, 'heic');
  assert.deepEqual(result.removed.sort(), ['EXIF', 'XMP']);
  assert.equal(result.data.length, source.length);
  for (const text of ['GenTool', 'TestCam', 'LensX', 'secret', 'trainedAlgorithmicMedia', 'xmpmeta']) {
    assert.ok(!has(result.data, text), `${text} is still in the file`);
  }
  assert.deepEqual(findProvenance(result.data), []);
  assert.ok(has(source, 'GenTool'), 'the original bytes must not be modified');

  // Only the bytes of the metadata items may differ.
  let changed = 0;
  for (let i = 0; i < source.length; i++) if (source[i] !== result.data[i]) changed++;
  assert.ok(changed > 0 && changed < source.length / 2, `${changed} bytes changed`);
  assert.deepEqual(Buffer.from(stripImage(result.data).data), Buffer.from(result.data));
});

test('broken HEIC falls back to re-encoding instead of crashing', () => {
  const source = fixture('test_gps.heic');
  for (const cut of [12, 16, 40, 200, source.length >> 1]) stripImage(source.subarray(0, cut));
  const noIndex = source.slice();
  noIndex.set(ascii('xxxx'), Buffer.from(source).indexOf('iloc'));
  assert.equal(stripImage(noIndex), null);
});
