import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { cacheFile, get, put } from '../src/pipeline/cache.js';

const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const NOW = TTL_MS * 2;

function fixture(t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'songid-cache-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'cache.json');
  const options = { file, now: NOW };
  return { directory, file, options };
}

function seed(file, entries) {
  writeFileSync(file, JSON.stringify({ version: 1, entries }), 'utf8');
}

function readStore(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

test('cacheFile keeps the DSH_HOME layout', () => {
  const home = path.join(os.tmpdir(), 'songid-home');
  assert.equal(cacheFile({ DSH_HOME: home }), path.join(home, 'storages', 'song-id', 'cache.json'));
});

test('missing cache is a miss and put creates parent directories', (t) => {
  const { directory } = fixture(t);
  const file = path.join(directory, 'nested', 'cache.json');
  const options = { file, now: NOW };
  assert.equal(get('missing', options), null);
  assert.equal(put('fresh', { title: 'Song' }, options), undefined);
  assert.deepEqual(get('fresh', options), { title: 'Song' });
  assert.deepEqual(readdirSync(path.dirname(file)), ['cache.json']);
});

test('malformed JSON and non-record stores/entries recover as empty caches', (t) => {
  const { directory, file, options } = fixture(t);
  const malformed = ['{', 'null', '[]', 'true', '42', '{}',
    '{"entries":null}', '{"entries":[]}', '{"entries":[{"at":0,"value":"bad"}]}',
    '{"entries":"bad"}', '{"entries":false}', '{"entries":12}'];
  for (const text of malformed) {
    writeFileSync(file, text, 'utf8');
    assert.equal(get('fresh', options), null, text);
    assert.doesNotThrow(() => put('fresh', 'ok', options), text);
    assert.deepEqual(readStore(file).entries, { fresh: { at: NOW, value: 'ok' } }, text);
    assert.deepEqual(readdirSync(directory), ['cache.json']);
  }
});

test('501 null entries cannot throw during capacity eviction', (t) => {
  const { directory, file, options } = fixture(t);
  seed(file, Object.fromEntries(Array.from({ length: 501 }, (_, i) => [String(i), null])));
  assert.doesNotThrow(() => put('recognized', { title: 'Success' }, options));
  assert.deepEqual(readStore(file).entries, { recognized: { at: NOW, value: { title: 'Success' } } });
  assert.deepEqual(readdirSync(directory), ['cache.json']);
});

test('invalid entries and timestamps are filtered while generic values survive', (t) => {
  const { file, options } = fixture(t);
  const bad = {
    nil: null, array: [], primitive: 'bad', missingAt: { value: 'bad' },
    missingValue: { at: NOW }, negative: { at: -1, value: 'bad' },
    string: { at: String(NOW), value: 'bad' }, bool: { at: true, value: 'bad' },
    nullTime: { at: null, value: 'bad' }, future: { at: NOW + 1, value: 'bad' },
    expired: { at: NOW - TTL_MS - 1, value: 'bad' },
  };
  seed(file, { ...bad, valid: { at: NOW, value: ['a', { engine: 'any' }] } });
  // JSON's 1e400 parses to Infinity, which must not pass numeric validation.
  writeFileSync(file, readFileSync(file, 'utf8').replace('"entries":{', '"entries":{"infinite":{"at":1e400,"value":"bad"},'), 'utf8');
  for (const key of [...Object.keys(bad), 'infinite']) assert.equal(get(key, options), null, key);
  assert.deepEqual(get('valid', options), ['a', { engine: 'any' }]);
  put('fresh', false, options);
  assert.deepEqual(Object.keys(readStore(file).entries).sort(), ['fresh', 'valid']);
  assert.equal(get('fresh', options), false);
});

test('TTL boundary is inclusive, timestamp zero is valid, future timestamps miss', (t) => {
  const { file } = fixture(t);
  seed(file, { zero: { at: 0, value: 0 }, boundary: { at: NOW - TTL_MS, value: 'alive' } });
  assert.equal(get('zero', { file, now: TTL_MS }), 0);
  assert.equal(get('zero', { file, now: TTL_MS + 1 }), null);
  assert.equal(get('boundary', { file, now: NOW }), 'alive');
  assert.equal(get('boundary', { file, now: NOW + 1 }), null);
  assert.equal(get('boundary', { file, now: NOW - TTL_MS - 1 }), null);
});

test('capacity keeps the newest 500 valid non-expired entries', (t) => {
  const { directory, file, options } = fixture(t);
  const entries = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [
    'key-' + i, { at: NOW - 500 + i, value: i },
  ]));
  entries.expired = { at: NOW - TTL_MS - 1, value: 'old' };
  entries.invalid = null;
  seed(file, entries);
  put('newest', 'new', options);
  const stored = readStore(file).entries;
  assert.equal(Object.keys(stored).length, 500);
  assert.equal(Object.hasOwn(stored, 'key-0'), false);
  assert.equal(Object.hasOwn(stored, 'expired'), false);
  assert.equal(Object.hasOwn(stored, 'invalid'), false);
  assert.equal(stored['key-1'].value, 1);
  assert.equal(stored.newest.value, 'new');
  assert.deepEqual(readdirSync(directory), ['cache.json']);
});

test('round-trips generic JSON values and prototype-like keys across replacements', (t) => {
  const { directory, file, options } = fixture(t);
  const values = [{ nested: [1, null, 'x'] }, [false, 42], 'text', 0, false, '', null];
  for (const [i, value] of values.entries()) {
    put('value-' + i, value, options);
    assert.deepEqual(get('value-' + i, options), value);
  }
  for (const key of ['__proto__', 'constructor', 'toString']) {
    put(key, { key }, options);
    assert.deepEqual(get(key, options), { key });
  }
  put('value-0', { replaced: true }, options);
  assert.deepEqual(get('value-0', options), { replaced: true });
  assert.equal(readStore(file).version, 1);
  assert.deepEqual(readdirSync(directory), ['cache.json']);
});

test('serialization and invalid-clock failures are best effort and preserve existing cache', (t) => {
  const { directory, file, options } = fixture(t);
  put('existing', 'safe', options);
  const before = readFileSync(file, 'utf8');
  const circular = {};
  circular.self = circular;
  const throwing = { toJSON() { throw new Error('serialization failed'); } };
  for (const value of [circular, 1n, throwing]) {
    assert.doesNotThrow(() => put('bad', value, options));
    assert.equal(readFileSync(file, 'utf8'), before);
  }
  for (const now of [NaN, Infinity, -1, '123', null]) {
    assert.equal(get('existing', { file, now }), null);
    assert.doesNotThrow(() => put('bad', 'ignored', { file, now }));
    assert.equal(readFileSync(file, 'utf8'), before);
  }
  assert.deepEqual(readdirSync(directory), ['cache.json']);
});

test('unwritable parent and rename failures do not throw or leave temporary files', (t) => {
  const { directory, file, options } = fixture(t);
  // A file as parent fails deterministically even under root/Windows ACLs.
  writeFileSync(file, 'parent is a file', 'utf8');
  const blocked = path.join(file, 'child.json');
  assert.doesNotThrow(() => put('key', 'value', { file: blocked, now: NOW }));
  assert.equal(get('key', { file: blocked, now: NOW }), null);
  assert.equal(readFileSync(file, 'utf8'), 'parent is a file');
  assert.deepEqual(readdirSync(directory), ['cache.json']);

  // A destination directory forces rename failure after the temporary file exists.
  rmSync(file);
  mkdirSync(file);
  writeFileSync(path.join(file, 'keep.txt'), 'keep', 'utf8');
  assert.doesNotThrow(() => put('key', 'value', options));
  assert.equal(existsSync(path.join(file, 'keep.txt')), true);
  assert.deepEqual(readdirSync(directory), ['cache.json']);
  assert.deepEqual(readdirSync(file), ['keep.txt']);
});
