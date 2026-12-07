import { readFile } from 'node:fs/promises';
import { crc32, deflateSync } from 'node:zlib';

function pngChunk(type: string, payload: Buffer) {
  const chunk = Buffer.alloc(12 + payload.length);
  chunk.writeUInt32BE(payload.length);
  chunk.write(type, 4);
  payload.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function jpegSegment(marker: number, payload: Buffer | string) {
  const body = typeof payload === 'string' ? Buffer.from(payload) : payload;
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([header, body]);
}

function webpChunk(type: string, payload: Buffer) {
  const chunk = Buffer.alloc(8 + payload.length + (payload.length % 2));
  chunk.write(type);
  chunk.writeUInt32LE(payload.length, 4);
  payload.copy(chunk, 8);
  return chunk;
}

function webpRiff(...chunks: Buffer[]) {
  const image = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP'), ...chunks]);
  image.writeUInt32LE(image.length - 8, 4);
  return image;
}

export async function animatedWebp(frameMetadata: boolean) {
  const webp = await readFile('test/fixtures/avatar.webp');
  const canvas = Buffer.from([2, 0, 0, 0, 2, 0, 0, 1, 0, 0]);
  const frame = Buffer.from([0, 0, 0, 0, 0, 0, 2, 0, 0, 1, 0, 0, 100, 0, 0, 0]);
  const metadata = frameMetadata
    ? webpChunk('C2PA', Buffer.from('Fake frame metadata')) : Buffer.alloc(0);
  return webpRiff(webpChunk('VP8X', canvas), webpChunk('ANIM', Buffer.alloc(6)),
    webpChunk('ANMF', Buffer.concat([frame, webp.subarray(12), metadata])));
}

export async function avatarUploads(orientation: 1 | 6 = 6) {
  const [png, jpeg, webp, lossless, extended] = await Promise.all([
    'avatar.png', 'avatar.jpg', 'avatar.webp', 'avatar-lossless.webp', 'avatar-extended.webp',
  ].map(name => readFile(`test/fixtures/${name}`)));

  const jfifEnd = 4 + jpeg.readUInt16BE(4);
  const exifEnd = jfifEnd + 2 + jpeg.readUInt16BE(jfifEnd + 2);
  const tiff = Buffer.from(jpeg.subarray(jfifEnd + 10, exifEnd));
  tiff.writeUInt16BE(orientation, 18);
  const keepOrientation = orientation === 6;
  const jpegExifPrefix = Buffer.from('Exif\0\0');
  const gps = Buffer.from('25880400010000004e000000', 'hex');
  const camera = Buffer.from('FakeCam\0Model 3\0');
  const jpegExif = jpegSegment(0xe1, Buffer.concat([
    jpegExifPrefix,
    Buffer.from('49492a000800000004000f010200080000003e000000100102000800000046000000' +
      `12010300010000000${orientation}000000`, 'hex'), // Little-endian Make, Model and Orientation.
    gps, Buffer.alloc(4), camera,
    Buffer.from('030000000100040000000203000001000200020000004e000000' +
      '0200050003000000780000000000000033000000010000001e000000010000000000000001000000', 'hex'),
  ]));
  const pngHead = Buffer.concat([png.subarray(0, 33), pngChunk('sRGB', Buffer.from([0]))]);
  const pngPixels = png.subarray(33, -12);
  const pngEnd = png.subarray(-12);
  const pngText = 'Author\0Fake PNG author and GPS <b>51.5 N</b>';
  const pngMetadata = [
    pngChunk('eXIf', tiff),
    pngChunk('caBX', Buffer.from('Fake PNG content credentials')),
    pngChunk('tEXt', Buffer.from(pngText)),
    pngChunk('iTXt', Buffer.from('Comment\0\0\0\0\0Fake international text')),
    pngChunk('zTXt', Buffer.concat([Buffer.from('Comment\0\0'), deflateSync('Fake compressed text')])),
  ];

  const xmp = 'http://ns.adobe.com/xap/1.0/\0<xmp:Creator>Fake JPEG author</xmp:Creator>';
  const comment = 'Fake JPEG comment';
  const jpegMetadata = [jpegSegment(0xe1, xmp), jpegSegment(0xe3, 'Fake APP3 payload'),
    jpegSegment(0xe0, 'Fake APP0 payload'), jpegSegment(0xe2, 'MPF\0Fake multi-picture data'),
    jpegSegment(0xee, 'Fake APP14 payload'),
    jpegSegment(0xed, 'Fake IPTC payload'), jpegSegment(0xef, 'Fake APP15 payload')];

  const webpXmp = 'Fake WebP XMP author!'; // Odd length exercises the RIFF pad byte.
  const vp8x = Buffer.from(extended.subarray(12, 30));
  vp8x[8] = 0x0c;
  const webpWithMetadata = webpRiff(vp8x, webp.subarray(12),
    webpChunk('EXIF', Buffer.concat([jpegExifPrefix, tiff])),
    webpChunk('C2PA', Buffer.from('Fake WebP content credentials')),
    webpChunk('XMP ', Buffer.from(webpXmp)));
  vp8x[8] = keepOrientation ? 0x08 : 0;
  const webpStripped = webpRiff(vp8x, webp.subarray(12),
    ...(keepOrientation ? [webpChunk('EXIF', tiff)] : []));

  return [
    {
      name: 'avatar.png', type: 'image/png',
      image: Buffer.concat([pngHead, ...pngMetadata, pngPixels,
        pngChunk('tIME', Buffer.from([0x07, 0xe9, 1, 2, 3, 4, 5])), pngEnd]),
      expected: Buffer.concat(keepOrientation
        ? [png.subarray(0, 33), pngMetadata[0], pngHead.subarray(33), pngPixels, pngEnd]
        : [pngHead, pngPixels, pngEnd]),
      privateBytes: ['caBX', 'tEXt', 'iTXt', 'zTXt', 'tIME', pngText, 'Fake international text'],
      exifMarker: 'eXIf',
    },
    {
      name: 'avatar.jpg', type: 'image/jpeg',
      image: Buffer.concat([jpeg.subarray(0, jfifEnd), jpegExif, ...jpegMetadata,
        jpeg.subarray(exifEnd, -2), jpegSegment(0xfe, comment), jpeg.subarray(-2)]),
      expected: Buffer.concat([jpeg.subarray(0, 2),
        ...(keepOrientation ? [jpegSegment(0xe1, Buffer.concat([jpegExifPrefix, tiff]))] : []),
        jpeg.subarray(2, jfifEnd), jpeg.subarray(exifEnd)]),
      privateBytes: [gps, camera, 'FakeCam', 'Model 3', 'MPF\0', xmp, comment, 'Fake APP0 payload',
        'Fake APP14 payload', 'Fake APP3 payload', 'Fake IPTC payload', 'Fake APP15 payload'],
      exifMarker: 'Exif\0\0',
    },
    { name: 'avatar.webp', type: 'image/webp', image: webp, expected: webp, privateBytes: [] },
    { name: 'avatar-lossless.webp', type: 'image/webp', image: lossless, expected: lossless, privateBytes: [] },
    {
      name: 'avatar-extended.webp', type: 'image/webp', image: webpWithMetadata,
      expected: webpStripped, privateBytes: ['Exif\0\0', 'C2PA', 'XMP ', webpXmp],
      exifMarker: 'EXIF',
    },
  ];
}
