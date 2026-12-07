import { expect, test } from 'vitest';
import { avatarClaimUrl, toUint8Array } from '../src/avatar';

test('D1 BLOB normalization accepts bytes, buffers, offset views and numeric arrays', () => {
  const expected = Uint8Array.of(0, 128, 255);
  const padded = Uint8Array.of(42, ...expected, 42);
  for (const value of [expected, expected.buffer, padded.subarray(1, 4),
    new DataView(padded.buffer, 1, 3), new Uint16Array(Uint8Array.of(...expected, 42).buffer), [...expected]]) {
    const decoded = toUint8Array(value);
    const bytes = value instanceof Uint16Array ? Uint8Array.of(...expected, 42) : expected;
    expect(decoded).toEqual(bytes);
  }
  for (const value of [null, { length: 3 }, 'image/png', [-1], [256], [1.2], ['1'], new Array(1)]) {
    expect(toUint8Array(value)).toBeNull();
  }
});

test('avatar claims require the configured origin and an exact lowercase UUID path', () => {
  const origin = 'https://id.example';
  const path = '/avatars/01234567-89ab-4def-8123-456789abcdef';
  expect(avatarClaimUrl(origin + path, origin)).toBe(origin + path);
  for (const value of [null, 42, path, 'data:image/png;base64,AAAA', 'javascript:alert(1)',
    origin + '.evil.example' + path, 'https://evil.example' + path, origin + path.toUpperCase(),
    origin + path + '.svg', origin + path + '?q=1', origin + path + '#x', origin + path + '\n']) {
    expect(avatarClaimUrl(value, origin)).toBeUndefined();
  }
});
