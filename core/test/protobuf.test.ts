import { test, expect } from 'vitest';
import { decode, get } from '../src/util/protobuf';
import { pbBytes, pbInt, pbStr } from './helpers/agyFixture';

test('decode nested message and varint > 2^53', () => {
  const big = 9007199254740993n;
  const buf = Buffer.from([...pbBytes(1, [...pbBytes(4, pbInt(2, 3520)), ...pbStr(19, 'm')]), ...pbInt(2, big)]);
  const f = decode(buf);
  expect(get(f, '1.4.2')?.int).toBe(3520n);
  expect(get(f, '1.19')?.bytes?.toString()).toBe('m');
  expect(get(f, '2')?.int).toBe(big);
  expect(typeof get(f, '2')?.int).toBe('bigint');
});
test('decode returns [] on garbage, never throws', () => {
  expect(decode(Buffer.from([0xff, 0xff]))).toEqual([]);
  expect(decode(Buffer.from([0x0a, 0x7f, 0x01]))).toEqual([]);
});
