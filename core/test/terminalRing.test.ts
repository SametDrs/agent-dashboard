import { expect, test } from 'vitest';
import { OutputRing } from '../src/terminal/ring';

test('replay ring keeps the tail and marks truncation', () => {
  const ring = new OutputRing(10);
  expect(ring.snapshot()).toEqual({ data: '', truncated: false });
  ring.push('abc');
  ring.push('');
  ring.push('defg');
  expect(ring.snapshot()).toEqual({ data: 'abcdefg', truncated: false });
  ring.push('hij');
  expect(ring.snapshot()).toEqual({ data: 'abcdefghij', truncated: false });
  ring.push('k');
  expect(ring.snapshot()).toEqual({ data: 'bcdefghijk', truncated: true });
  ring.push('0123456789XYZ');
  expect(ring.snapshot()).toEqual({ data: '3456789XYZ', truncated: true });
  for (let i = 0; i < 5000; i++) ring.push(String(i % 10));
  const { data } = ring.snapshot();
  expect(data).toHaveLength(10);
  expect(data).toBe('0123456789');
});

test('ring never splits a surrogate pair', () => {
  const emoji = '\u{1F600}'; // two UTF-16 units
  const ring = new OutputRing(3);
  ring.push('a' + emoji + 'bc'); // 5 units: keeping the last 3 would start with a lone low surrogate
  const first = ring.snapshot();
  expect(first).toEqual({ data: 'bc', truncated: true });
  ring.push(emoji);
  expect(ring.snapshot().data).toBe('c' + emoji);
  // a pair split across two chunks by the producer is not left half-kept either
  const split = new OutputRing(3);
  split.push('x' + emoji[0]);
  split.push(emoji[1] + 'yz');
  const { data } = split.snapshot();
  expect(data).toBe('yz');
  for (const s of [first.data, data]) {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c >= 0xdc00 && c <= 0xdfff) expect(s.charCodeAt(i - 1)).toBeGreaterThanOrEqual(0xd800);
    }
  }
});
