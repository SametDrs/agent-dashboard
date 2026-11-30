import { test, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonlTail } from '../src/util/jsonlTail';

let dir: string, f: string, t: JsonlTail;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-')); f = path.join(dir, 'a.jsonl'); t = new JsonlTail(f); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

test('readNew returns only complete new lines and buffers a partial tail', async () => {
  fs.writeFileSync(f, '{"a":1}\n{"b":');
  expect(await t.readNew()).toEqual([{ a: 1 }]);
  fs.appendFileSync(f, '2}\n');
  expect(await t.readNew()).toEqual([{ b: 2 }]);
});
test('malformed complete line is skipped, next lines still parsed', async () => {
  fs.writeFileSync(f, '{bad}\n{"c":3}\n');
  expect(await t.readNew()).toEqual([{ c: 3 }]);
});
test('handles CRLF', async () => {
  fs.writeFileSync(f, '{"a":1}\r\n');
  expect(await t.readNew()).toEqual([{ a: 1 }]);
});
test('file truncated/replaced (size < offset) restarts from 0', async () => {
  fs.writeFileSync(f, '{"a":1}\n{"a":2}\n');
  await t.readNew();
  fs.writeFileSync(f, '{"z":9}\n');
  expect(await t.readNew()).toEqual([{ z: 9 }]);
});
test('multi-byte char split across reads is not corrupted', async () => {
  const full = Buffer.from('{"s":"\u00fc\u20ac"}\n');
  const cut = full.indexOf(0xe2) + 1; // inside the euro sign
  fs.writeFileSync(f, full.subarray(0, cut));
  expect(await t.readNew()).toEqual([]);
  fs.appendFileSync(f, full.subarray(cut));
  expect(await t.readNew()).toEqual([{ s: '\u00fc\u20ac' }]);
});
test('concurrent readNew calls never return the same line twice', async () => {
  fs.writeFileSync(f, '{"a":1}\n{"a":2}\n');
  const rs = await Promise.all([t.readNew(), t.readNew(), t.readNew()]);
  expect(rs.flat()).toEqual([{ a: 1 }, { a: 2 }]);
});
test('file replaced by a larger one (identity change) restarts from 0', async () => {
  fs.writeFileSync(f, '{"a":1}\n');
  await t.readNew();
  const tmp = path.join(dir, 'new.jsonl');
  fs.writeFileSync(tmp, '{"z":1}\n{"z":2}\n{"z":3}\n');
  fs.renameSync(tmp, f);
  expect(await t.readNew()).toEqual([{ z: 1 }, { z: 2 }, { z: 3 }]);
});
