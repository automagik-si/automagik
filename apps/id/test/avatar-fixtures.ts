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

function jpegSegment(marker: number, payload: string) {
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(Buffer.byteLength(payload) + 2, 2);
  return Buffer.concat([header, Buffer.from(payload)]);
}

export async function avatarUploads() {
  const [png, jpeg, webp, lossless, extended] = await Promise.all([
    'avatar.png', 'avatar.jpg', 'avatar.webp', 'avatar-lossless.webp', 'avatar-extended.webp',
  ].map(name => readFile(`test/fixtures/${name}`)));

  const jfifEnd = 4 + jpeg.readUInt16BE(4);
  const exifEnd = jfifEnd + 2 + jpeg.readUInt16BE(jfifEnd + 2);
  const tiff = jpeg.subarray(jfifEnd + 10, exifEnd);
  const pngHead = Buffer.concat([png.subarray(0, 33), pngChunk('sRGB', Buffer.from([0]))]);
  const pngPixels = png.subarray(33, -12);
  const pngEnd = png.subarray(-12);
  const pngText = 'Author\0Fake PNG author and GPS <b>51.5 N</b>';
  const pngMetadata = [
    pngChunk('eXIf', tiff),
    pngChunk('tEXt', Buffer.from(pngText)),
    pngChunk('iTXt', Buffer.from('Comment\0\0\0\0\0Fake international text')),
    pngChunk('zTXt', Buffer.concat([Buffer.from('Comment\0\0'), deflateSync('Fake compressed text')])),
  ];

  const xmp = 'http://ns.adobe.com/xap/1.0/\0<xmp:Creator>Fake JPEG author</xmp:Creator>';
  const comment = 'Fake JPEG comment';
  const jpegMetadata = [jpegSegment(0xe1, xmp), jpegSegment(0xe3, 'Fake APP3 payload'),
    jpegSegment(0xed, 'Fake IPTC payload'), jpegSegment(0xef, 'Fake APP15 payload')];

  const webpXmp = 'Fake WebP XMP author!'; // Odd length exercises the RIFF pad byte.
  const xmpChunk = Buffer.alloc(8 + webpXmp.length + 1);
  xmpChunk.write('XMP ');
  xmpChunk.writeUInt32LE(webpXmp.length, 4);
  xmpChunk.write(webpXmp, 8);
  const webpWithMetadata = Buffer.concat([extended, xmpChunk]);
  webpWithMetadata[20] |= 0x04;
  webpWithMetadata.writeUInt32LE(webpWithMetadata.length - 8, 4);
  const webpStripped = Buffer.concat([extended.subarray(0, 30), webp.subarray(12)]);
  webpStripped[20] = 0;
  webpStripped.writeUInt32LE(webpStripped.length - 8, 4);

  return [
    {
      name: 'avatar.png', type: 'image/png',
      image: Buffer.concat([pngHead, ...pngMetadata, pngPixels,
        pngChunk('tIME', Buffer.from([0x07, 0xe9, 1, 2, 3, 4, 5])), pngEnd]),
      expected: Buffer.concat([pngHead, pngPixels, pngEnd]),
      privateBytes: ['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME', pngText, 'Fake international text'],
    },
    {
      name: 'avatar.jpg', type: 'image/jpeg',
      image: Buffer.concat([jpeg.subarray(0, exifEnd), ...jpegMetadata,
        jpeg.subarray(exifEnd, -2), jpegSegment(0xfe, comment), jpeg.subarray(-2)]),
      expected: Buffer.concat([jpeg.subarray(0, jfifEnd), jpeg.subarray(exifEnd)]),
      privateBytes: ['Exif\0\0', xmp, comment, 'Fake APP3 payload', 'Fake IPTC payload', 'Fake APP15 payload'],
    },
    { name: 'avatar.webp', type: 'image/webp', image: webp, expected: webp, privateBytes: [] },
    { name: 'avatar-lossless.webp', type: 'image/webp', image: lossless, expected: lossless, privateBytes: [] },
    {
      name: 'avatar-extended.webp', type: 'image/webp', image: webpWithMetadata,
      expected: webpStripped, privateBytes: ['EXIF', 'XMP ', webpXmp],
    },
  ];
}
