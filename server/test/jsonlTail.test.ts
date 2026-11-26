import { test, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonlTail } from '../src/util/jsonlTail';

let dir: string, f: string, t: JsonlTail;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-')); f = path.join(dir, 'a.jsonl'); t = new JsonlTail(f); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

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
