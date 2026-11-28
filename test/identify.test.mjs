import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createIdentifier } from '../src/pipeline/identify.js';
import { cacheFile, put as putCache } from '../src/pipeline/cache.js';
import { cacheKey } from '../src/pipeline/url.js';

const URL = 'https://www.youtube.com/watch?v=identify-test';
const song = (title, artist = 'Test artist') => ({ title, artist });
const attempts = (rows) => rows.map((_, index) => ({ index }));
const shazam = (rows, hits = []) => ({ hits, tried: attempts(rows) });
const netease = (rows, results = []) => ({ results, tried: attempts(rows) });
const hit = (index, track) => ({ index, track });
const ncmHit = (index, ...songs) => ({ index, songs });

/** Every subprocess/network boundary is replaced; cache and run-directory IO remain real. */
function fixture(t, behavior = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'song-id-identify-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { DSH_HOME: home, PATH: '' };
  const calls = Object.fromEntries([
    'requireYtdlp', 'requireFfmpeg', 'probeMedia', 'downloadWhole', 'downloadSection',
    'cutClip', 'cutClipShifted', 'resolvePython', 'ensureVendor', 'recognizeClips',
    'matchNetease', 'extractSong',
  ].map((name) => [name, []]));
  const sources = new Map();
  const cuts = new Map();
  const works = new Set();
  const state = { home, env, calls, sources, cuts, works };
  const record = (name, args) => {
    calls[name].push(args);
    return calls[name].length;
  };
  const materialize = (file, contents = 'mock audio') => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, contents);
    return file;
  };
  const cut = (name, source, options) => {
    record(name, { source, ...options });
    if (behavior.cut) behavior.cut(name, source, options, state);
    assert.ok(sources.has(source), `cut uses a downloaded source: ${source}`);
    const row = { source, ...options, ratio: options.ratio ?? 1,
      at: sources.get(source).at + options.start };
    cuts.set(options.out, row);
    return materialize(options.out);
  };
  const deps = {
    requireYtdlp(inputEnv) { record('requireYtdlp', inputEnv); return 'mock-yt-dlp'; },
    requireFfmpeg(inputEnv) { record('requireFfmpeg', inputEnv); return 'mock-ffmpeg'; },
    async probeMedia(bin, url, options) {
      record('probeMedia', { bin, url, ...options });
      const webpageUrl = typeof behavior.webpageUrl === 'function'
        ? behavior.webpageUrl(url, state)
        : (behavior.webpageUrl ?? url);
      return { title: 'Fixture video', duration: behavior.duration ?? 300, id: 'fixture',
        webpageUrl, uploader: 'Fixture uploader', hasAudio: true };
    },
    async downloadWhole(bin, url, options) {
      record('downloadWhole', { bin, url, ...options });
      works.add(options.outDir);
      if (behavior.downloadWhole) await behavior.downloadWhole(options, state);
      const file = path.join(options.outDir, 'whole.mock');
      sources.set(file, { at: 0, kind: 'whole' });
      return materialize(file);
    },
    async downloadSection(bin, url, options) {
      record('downloadSection', { bin, url, ...options });
      works.add(options.outDir);
      if (behavior.downloadSection) await behavior.downloadSection(options, state);
      const file = path.join(options.outDir, `section-${options.start}.mock`);
      sources.set(file, { at: options.start, kind: 'section' });
      return materialize(file);
    },
    async cutClip(bin, source, options) { return cut('cutClip', source, options); },
    async cutClipShifted(bin, source, options) { return cut('cutClipShifted', source, options); },
    async resolvePython(inputEnv) {
      record('resolvePython', inputEnv);
      return behavior.resolvePython ? behavior.resolvePython(state) : 'mock-python';
    },
    async ensureVendor(options) {
      record('ensureVendor', options);
      return behavior.ensureVendor ? behavior.ensureVendor(state) : { dir: 'mock-vendor' };
    },
    async recognizeClips(options) {
      const rows = options.clips.map((file) => {
        assert.ok(cuts.has(file), 'Shazam gets a clip created by our cut mock');
        return cuts.get(file);
      });
      const call = record('recognizeClips', { ...options, rows });
      return behavior.shazam ? behavior.shazam(rows, call, state) : shazam(rows);
    },
    async matchNetease(options) {
      const rows = options.clips.map((file) => {
        assert.ok(cuts.has(file), 'NetEase gets a clip created by our cut mock');
        return cuts.get(file);
      });
      const call = record('matchNetease', { ...options, rows });
      return behavior.netease ? behavior.netease(rows, call, state) : netease(rows);
    },
    extractSong(entry) { record('extractSong', entry); return entry.track; },
  };
  const identify = createIdentifier(deps);
  return { ...state, identify,
    run: (options = {}) => identify({ url: URL, env, noCache: true, ...options }),
    assertClean() {
      assert.ok(works.size, 'a real temporary work directory was created');
      for (const work of works) {
        assert.equal(path.dirname(work), path.join(home, 'storages', 'song-id', 'tmp'));
        assert.equal(existsSync(work), false, `run directory removed: ${work}`);
      }
      assert.deepEqual(readdirSync(path.join(home, 'storages', 'song-id', 'tmp')), []);
    },
  };
}

function assertPreparationError(result, message) {
  assert.equal(result.ok, true);
  assert.equal(result.engine, 'netease');
  assert.equal(result.requestedEngine, 'auto');
  assert.equal(result.engineErrors.length, 1);
  assert.deepEqual(result.engineErrors[0], { engine: 'shazam', message });
}

function assertTruthfulTimes(f, result) {
  const actualAttempts = f.calls.recognizeClips.flatMap(({ rows }) =>
    rows.map((row) => ({ at: row.at, shift: row.ratio === 1 ? null : row.ratio })));
  assert.deepEqual(result.tried.map(({ at, shift }) => ({ at, shift: shift ?? null })), actualAttempts);
  assert.ok([...f.cuts.values()].some((row) => row.at === result.playedAt
    && (row.ratio === 1 ? null : row.ratio) === result.shift));
  for (const match of result.matches) {
    assert.ok([...f.cuts.values()].some((row) => row.at === match.at
      && (row.ratio === 1 ? null : row.ratio) === (match.shift ?? null)),
    `candidate timestamp ${match.at} must describe the audio actually cut`);
  }
}

test('auto: missing Python falls back to NetEase, prepares only once, and does not cache degraded success', async (t) => {
  const f = fixture(t, {
    resolvePython() { throw new Error('Python missing in fixture'); },
    netease: (rows) => netease(rows, [ncmHit(0, song('NetEase fallback'))]),
  });
  const result = await f.run({ at: 20, clips: 1, noCache: false });
  assertPreparationError(result, 'Python missing in fixture');
  assert.equal(result.song.title, 'NetEase fallback');
  assert.equal(f.calls.resolvePython.length, 1);
  assert.equal(f.calls.ensureVendor.length, 0);
  assert.equal(f.calls.recognizeClips.length, 0);
  assert.ok(f.calls.matchNetease.length > 1, 'fallback remains usable in later rounds');
  const before = f.calls.probeMedia.length;
  assert.equal((await f.run({ at: 20, clips: 1, noCache: false })).cached, false);
  assert.equal(f.calls.probeMedia.length, before + 1, 'temporary dependency failure must not poison the 7-day cache');
  f.assertClean();
});

test('auto: vendor installation failure still returns NetEase and is attempted only once', async (t) => {
  const f = fixture(t, {
    ensureVendor() { throw new Error('vendor unavailable in fixture'); },
    netease: (rows) => netease(rows, [ncmHit(0, song('Vendor fallback'))]),
  });
  const result = await f.run({ at: 20, clips: 1 });
  assertPreparationError(result, 'vendor unavailable in fixture');
  assert.equal(f.calls.resolvePython.length, 1);
  assert.equal(f.calls.ensureVendor.length, 1);
  assert.equal(f.calls.recognizeClips.length, 0);
  assert.ok(f.calls.matchNetease.length > 1);
  f.assertClean();
});

test('explicit shazam rejects both Python resolution and vendor preparation errors', async (t) => {
  for (const dependency of ['resolvePython', 'ensureVendor']) {
    await t.test(dependency, async (st) => {
      const f = fixture(st, { [dependency]() { throw new Error(`${dependency} failed`); } });
      await assert.rejects(f.run({ engine: 'shazam' }), new RegExp(`${dependency} failed`));
      assert.equal(f.calls[dependency].length, 1);
      assert.equal(f.calls.matchNetease.length, 0);
      f.assertClean();
    });
  }
});

test('explicit netease never resolves Python, installs vendor, or calls Shazam', async (t) => {
  const forbidden = () => { throw new Error('Shazam dependency must not be touched'); };
  const f = fixture(t, { resolvePython: forbidden, ensureVendor: forbidden, shazam: forbidden,
    netease: (rows) => netease(rows, [ncmHit(0, song('NetEase only'))]) });
  const result = await f.run({ engine: 'netease', at: 12, clips: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.engine, 'netease');
  for (const name of ['resolvePython', 'ensureVendor', 'recognizeClips']) assert.equal(f.calls[name].length, 0);
  f.assertClean();
});

test('long section downloads shift only downloaded points and report their true timestamps', async (t) => {
  const f = fixture(t, { duration: 3000,
    shazam: (rows) => shazam(rows, rows[0].ratio === 1.06 ? [hit(1, song('Section shifted'))] : []) });
  const result = await f.run({ engine: 'shazam' });
  assert.equal(result.ok, true);
  assert.equal(result.shift, 1.06);
  const downloaded = f.calls.downloadSection.map(({ start }) => start);
  assert.deepEqual(downloaded, [360, 1260, 2160]);
  assert.equal(f.calls.downloadWhole.length, 0);
  assert.ok(f.calls.cutClipShifted.length > 0);
  for (const row of f.cuts.values()) {
    assert.equal(f.sources.get(row.source).kind, 'section');
    assert.equal(row.start, 0);
    assert.ok(downloaded.includes(row.at), 'no invented sampling point can be stamped onto a nearby section');
  }
  assert.equal(result.playedAt, downloaded[1]);
  assertTruthfulTimes(f, result);
  f.assertClean();
});

test('partial section failure falls back to whole media and may shift newly sampled points', async (t) => {
  const f = fixture(t, { duration: 3000,
    downloadSection(options, state) {
      if (state.calls.downloadSection.length === 2) throw new Error('second section unavailable');
    },
    shazam: (rows) => shazam(rows, rows[0].ratio === 1.06 ? [hit(0, song('Whole shifted'))] : []) });
  const result = await f.run({ engine: 'shazam' });
  assert.equal(result.ok, true);
  assert.equal(f.calls.downloadWhole.length, 1);
  assert.ok(f.calls.cutClipShifted.some((row) => !result.points.includes(row.start)), 'full source permits new shift sampling points');
  for (const row of f.cuts.values()) assert.equal(f.sources.get(row.source).kind, 'whole', 'partial sections must not shadow full-source cuts');
  assertTruthfulTimes(f, result);
  f.assertClean();
});

test('same round prefers a later Shazam hit over an earlier NetEase-only hit', async (t) => {
  const f = fixture(t, {
    shazam: (rows) => shazam(rows, [hit(2, song('Reliable later song'))]),
    netease: (rows) => netease(rows, [ncmHit(0, song('Early NetEase candidate'))]),
  });
  const result = await f.run();
  assert.equal(result.song.title, 'Reliable later song');
  assert.equal(result.engine, 'shazam');
  assert.equal(result.playedAt, result.points[2]);
  assert.equal(f.calls.recognizeClips.length, 1);
  assert.ok(result.matches.some((m) => m.title === 'Early NetEase candidate'));
  f.assertClean();
});

test('auto supplements an original-speed NetEase-only answer with an original-speed Shazam scan', async (t) => {
  const f = fixture(t, {
    shazam: (rows, call) => shazam(rows, call === 2 ? [hit(0, song('Supplemental Shazam'))] : []),
    netease: (rows, call) => netease(rows, call === 1 ? [ncmHit(0, song('Original NetEase'))] : []),
  });
  const result = await f.run();
  assert.ok(f.calls.recognizeClips.length >= 2, 'NetEase alone must not suppress the high-confidence original-speed scan');
  assert.ok(f.calls.recognizeClips[1].rows.every((row) => row.ratio === 1));
  assert.ok(f.calls.recognizeClips[1].rows.every((row) => !result.points.includes(row.at)));
  assert.equal(result.song.title, 'Supplemental Shazam');
  assert.equal(result.engine, 'shazam');
  assert.equal(result.shift, null);
  assert.ok(result.matches.some((m) => m.title === 'Original NetEase'));
  f.assertClean();
});

test('a shifted Shazam candidate never replaces an existing original-speed NetEase main answer', async (t) => {
  const f = fixture(t, {
    shazam: (rows) => shazam(rows, rows[0].ratio === 1.06 ? [hit(0, song('Shifted candidate'))] : []),
    netease: (rows, call) => netease(rows, call === 1 ? [ncmHit(0, song('Original answer'))] : []),
  });
  const result = await f.run();
  assert.equal(result.song.title, 'Original answer');
  assert.equal(result.engine, 'netease');
  assert.equal(result.shift, null);
  assert.equal(result.playedAt, result.points[0]);
  const candidate = result.matches.find((m) => m.title === 'Shifted candidate');
  assert.ok(candidate);
  assert.equal(candidate.shift, 1.06);
  assert.equal(candidate.engine, 'shazam');
  f.assertClean();
});

test('song identity keeps different artists and explicit versions, while merging normalized duplicates', async (t) => {
  const f = fixture(t, {
    shazam: (rows) => shazam(rows, [
      hit(0, song('Same Song', 'Artist A')),
      hit(1, song('Same Song', 'Artist B')),
      hit(2, song('Same Song (Live)', 'Artist A')),
      hit(3, song('Same Song (DJ版)', 'Artist A')),
      hit(4, song('  ＳＡＭＥ   ＳＯＮＧ  ', ' artist   a ')),
    ]),
  });
  const result = await f.run({ clips: 5, engine: 'shazam' });
  assert.equal(result.matches.length, 4);
  assert.deepEqual(result.matches.map(({ title, artist }) => [title, artist]), [
    ['Same Song', 'Artist A'], ['Same Song', 'Artist B'],
    ['Same Song (Live)', 'Artist A'], ['Same Song (DJ版)', 'Artist A'],
  ]);
  assert.equal(result.matches[0].at, result.points[0], 'normalized duplicate keeps the earliest original evidence');
  f.assertClean();
});

test('duplicate song merges cross-engine evidence but same-position conflicting NetEase noise is ignored', async (t) => {
  const target = song('Shared recording', 'Both artists');
  const f = fixture(t, {
    shazam: (rows) => shazam(rows, [hit(0, target), hit(1, target)]),
    netease: (rows) => netease(rows, [
      ncmHit(0, song('Unrelated collision'), song('Shared recording', 'Both artists')),
      ncmHit(1, song('Shared recording', 'Wrong artist')),
      ncmHit(2, song('Shared recording', 'Both artists')),
    ]),
  });
  const result = await f.run();
  assert.equal(result.matches.length, 1);
  assert.deepEqual(new Set(result.matches[0].engines), new Set(['shazam', 'netease']));
  assert.equal(result.matches[0].at, result.points[0]);
  assert.equal(result.matches[0].engine, 'shazam');
  f.assertClean();
});

test('matching NetEase evidence at the same Shazam position is retained without needing another position', async (t) => {
  const target = song('Exact shared title', 'Exact shared artist');
  const f = fixture(t, {
    shazam: (rows) => shazam(rows, [hit(0, target)]),
    netease: (rows) => netease(rows, [ncmHit(0, song('Noise'), { ...target })]),
  });
  const result = await f.run({ clips: 1, at: 30 });
  assert.equal(result.matches.length, 1);
  assert.deepEqual(new Set(result.matches[0].engines), new Set(['shazam', 'netease']));
  assert.equal(result.song.title, target.title);
  f.assertClean();
});

test('candidate cap is eight and never drops a supplemental Shazam main answer behind early NetEase candidates', async (t) => {
  const f = fixture(t, { duration: 600,
    shazam: (rows, call) => shazam(rows, call === 2 ? [hit(rows.length - 1, song('Main answer must survive'))] : []),
    netease: (rows, call) => netease(rows, call === 1
      ? rows.map((_, index) => ncmHit(index, song(`Candidate ${index}a`), song(`Candidate ${index}b`))) : []),
  });
  const result = await f.run({ clips: 5 });
  assert.equal(result.song.title, 'Main answer must survive');
  assert.equal(result.matches.length, 8);
  assert.ok(result.matches.some((m) => m.title === result.song.title && m.artist === result.song.artist), 'main answer cannot be hidden by truncation');
  assert.equal(new Set(result.matches.map((m) => `${m.title}|${m.artist}`)).size, 8);
  f.assertClean();
});

test('real DSH_HOME cache hits bypass every external dependency and remain isolated by home and engine', async (t) => {
  const behavior = {
    shazam: (rows) => shazam(rows, [hit(0, song('Cached Shazam'))]),
    netease: (rows) => netease(rows, [ncmHit(0, song('Independent NetEase'))]),
  };
  const f = fixture(t, behavior);
  const initial = await f.run({ engine: 'shazam', at: 15, clips: 1, noCache: false });
  assert.equal(initial.cached, false);
  const counts = Object.fromEntries(Object.entries(f.calls).map(([name, rows]) => [name, rows.length]));
  const cached = await f.run({ engine: 'shazam', at: 15, clips: 1, noCache: false });
  assert.equal(cached.cached, true);
  assert.deepEqual(cached.song, initial.song);
  for (const [name, count] of Object.entries(counts)) assert.equal(f.calls[name].length, count, `cache must bypass ${name}`);
  const cachePath = path.join(f.home, 'storages', 'song-id', 'cache.json');
  assert.ok(Object.keys(JSON.parse(readFileSync(cachePath, 'utf8')).entries).length > 0);
  const other = fixture(t, behavior);
  assert.equal((await other.run({ engine: 'shazam', at: 15, clips: 1, noCache: false })).cached, false);
  assert.equal(other.calls.probeMedia.length, 1, 'same URL in another home has no shared cached value');
  const ncm = await f.run({ engine: 'netease', at: 15, clips: 1, noCache: false });
  assert.equal(ncm.cached, false);
  assert.equal(ncm.song.title, 'Independent NetEase');
  f.assertClean();
  other.assertClean();
});

test('resolved per-attempt engine errors are reported and successful auto degradation is not cached', async (t) => {
  for (const failedEngine of ['netease', 'shazam']) {
    await t.test(failedEngine, async (st) => {
      const message = failedEngine === 'netease' ? 'wasm unavailable' : 'Shazam transport unavailable';
      const behavior = failedEngine === 'netease' ? {
        shazam: (rows) => shazam(rows, [hit(0, song('Shazam survives resolved error'))]),
        netease: () => ({ results: [], tried: [{ index: 0, error: message }] }),
      } : {
        shazam: () => ({ hits: [], tried: [{ index: 0, error: message }] }),
        netease: (rows) => netease(rows, [ncmHit(0, song('NetEase survives resolved error'))]),
      };
      const f = fixture(st, behavior);
      const result = await f.run({ at: 20, clips: 1, noCache: false });
      assert.equal(result.ok, true);
      assert.equal(result.requestedEngine, 'auto');
      assert.equal(result.engine, failedEngine === 'netease' ? 'shazam' : 'netease');
      assert.ok(result.engineErrors.some((error) => error.engine === failedEngine && error.message === message),
        'a resolved tried.error is a real engine failure, not a clean miss');
      assert.ok(result.tried.some((attempt) => attempt.error === message), 'attempt evidence remains available');
      const before = f.calls.probeMedia.length;
      const repeated = await f.run({ at: 20, clips: 1, noCache: false });
      assert.equal(repeated.cached, false);
      assert.equal(f.calls.probeMedia.length, before + 1, 'partial engine errors must not freeze auto into the surviving engine');
      f.assertClean();
    });
  }
});

test('legacy cache keys without the pipeline version prefix are never reused', async (t) => {
  const f = fixture(t, { shazam: (rows) => shazam(rows, [hit(0, song('Fresh versioned result'))]) });
  const legacyKey = `${cacheKey(URL)}|at=15|n=1|s=12|e=shazam`;
  putCache(legacyKey, { ok: true, song: song('Stale legacy result'), engine: 'shazam',
    playedAt: 999, matches: [], tried: [], shift: null }, { file: cacheFile(f.env) });
  putCache(`v2|${legacyKey}`, { ok: true, song: song('Stale v2 result'), engine: 'shazam',
    playedAt: 999, matches: [], tried: [], shift: null }, { file: cacheFile(f.env) });
  const seeded = JSON.parse(readFileSync(cacheFile(f.env), 'utf8'));
  assert.equal(seeded.entries[legacyKey].value.song.title, 'Stale legacy result', 'old-format entry is physically present');
  const result = await f.run({ engine: 'shazam', at: 15, clips: 1, noCache: false });
  assert.equal(result.cached, false);
  assert.equal(result.song.title, 'Fresh versioned result');
  assert.equal(f.calls.probeMedia.length, 1);
  assert.equal(f.calls.recognizeClips.length, 1);
  const updated = JSON.parse(readFileSync(cacheFile(f.env), 'utf8'));
  assert.ok(Object.keys(updated.entries).some((key) => key !== legacyKey && key.endsWith(legacyKey)),
    'fresh result uses a distinct version-prefixed key');
  f.assertClean();
});

test('without any original-speed hit a later shifted Shazam replaces an earlier shifted NetEase main answer', async (t) => {
  const f = fixture(t, {
    shazam: (rows) => shazam(rows, rows[0].ratio === 1.12 ? [hit(0, song('Later shifted Shazam'))] : []),
    netease: (rows) => netease(rows, rows[0].ratio === 1.06 ? [ncmHit(0, song('Earlier shifted NetEase'))] : []),
  });
  const result = await f.run({ at: 20, clips: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.engine, 'shazam');
  assert.equal(result.song.title, 'Later shifted Shazam');
  assert.equal(result.shift, 1.12);
  assert.equal(result.playedAt, 20);
  const earlier = result.matches.find((match) => match.title === 'Earlier shifted NetEase');
  assert.ok(earlier, 'the earlier shifted result remains a candidate');
  assert.equal(earlier.engine, 'netease');
  assert.equal(earlier.shift, 1.06);
  assert.ok(result.matches.some((match) => match.title === result.song.title && match.shift === 1.12));
  assert.deepEqual(f.calls.recognizeClips.map(({ rows }) => rows[0].ratio), [1, 1.06, 1.12]);
  f.assertClean();
});

test('auto starts NetEase while Python preparation is pending and prepares Shazam once', { timeout: 3000 }, async (t) => {
  const events = [];
  let releasePython;
  let vendorPrepared = false;
  const pythonReady = new Promise((resolve) => { releasePython = resolve; });
  const f = fixture(t, {
    resolvePython() {
      events.push('python-pending');
      return pythonReady;
    },
    ensureVendor() {
      events.push('vendor-ready');
      vendorPrepared = true;
      return { dir: 'mock-vendor' };
    },
    netease(rows) {
      events.push('netease-started');
      assert.equal(vendorPrepared, false, 'NetEase is not serialized behind Shazam preparation');
      releasePython('mock-python');
      return netease(rows, [ncmHit(0, song('Concurrent recording'))]);
    },
    shazam(rows) {
      events.push('shazam-started');
      assert.equal(vendorPrepared, true);
      return shazam(rows, [hit(0, song('Concurrent recording'))]);
    },
  });
  const result = await f.run({ at: 20, clips: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.engine, 'shazam');
  assert.ok(events.indexOf('netease-started') < events.indexOf('vendor-ready'));
  assert.ok(events.indexOf('netease-started') < events.indexOf('shazam-started'));
  assert.equal(f.calls.resolvePython.length, 1);
  assert.equal(f.calls.ensureVendor.length, 1);
  assert.deepEqual(result.engineErrors, []);
  f.assertClean();
});

test('temporary run directories are cleaned after no match and download rejection', async (t) => {
  const misses = fixture(t);
  const result = await misses.run({ at: 10, clips: 1 });
  assert.equal(result.ok, false);
  assert.deepEqual(result.matches, []);
  misses.assertClean();
  const broken = fixture(t, { downloadWhole() { throw new Error('mock download rejected'); } });
  await assert.rejects(broken.run(), /mock download rejected/);
  broken.assertClean();
});

test('invalid explicit at is rejected before invoking any external dependency', async (t) => {
  const f = fixture(t);
  for (const at of [-1, NaN, Infinity, '', ' ', 'bad', false, []]) {
    await assert.rejects(f.run({ at }), /at.*有限秒数/);
  }
  for (const calls of Object.values(f.calls)) assert.equal(calls.length, 0);
});

test('out-of-range at is rejected before downloading rather than recognizing unrelated positions', async (t) => {
  const f = fixture(t, { duration: 300 });
  for (const at of [300, 301]) await assert.rejects(f.run({ at }), /超出视频时长/);
  assert.equal(f.calls.probeMedia.length, 2);
  for (const name of ['downloadWhole', 'downloadSection', 'cutClip', 'recognizeClips', 'matchNetease']) {
    assert.equal(f.calls[name].length, 0);
  }
});

test('null at means automatic samples and never bypasses the long-video guard', async (t) => {
  const f = fixture(t, { shazam: (rows) => shazam(rows, [hit(0, song('Automatic'))]) });
  assert.deepEqual((await f.run({ at: null })).points, [36, 126, 216]);
  const long = fixture(t, { duration: 7200 });
  await assert.rejects(long.run({ at: null }), /太长了/);
  assert.equal(long.calls.downloadWhole.length, 0);
  assert.equal(long.calls.downloadSection.length, 0);
  f.assertClean();
});

test('clip failures remain diagnostic when all clips fail and no engine can run', async (t) => {
  const f = fixture(t, { cut() { throw new Error('fixture ffmpeg failed'); } });
  const result = await f.run({ at: 20, clips: 1 });
  assert.equal(result.ok, false);
  assert.equal(f.calls.recognizeClips.length, 0);
  assert.equal(f.calls.matchNetease.length, 0);
  assert.deepEqual(result.tried.map(({ at, shift, stage, error }) => ({ at, shift, stage, error })),
    [1, 1.06, 1.12].map((ratio) => ({ at: 20, shift: ratio === 1 ? undefined : ratio,
      stage: 'clip', error: 'fixture ffmpeg failed' })));
  f.assertClean();
});

test('partial clip failure keeps real surviving indices and does not cache incomplete recognition', async (t) => {
  const f = fixture(t, { cut(name, source, options) {
    if (options.start === 36) throw new Error('first clip failed');
  }, shazam: (rows) => shazam(rows, [hit(0, song('Surviving second clip'))]) });
  const result = await f.run({ noCache: false });
  assert.equal(result.ok, true);
  assert.equal(result.playedAt, 126);
  assert.ok(result.tried.some((attempt) => attempt.stage === 'clip' && attempt.at === 36));
  assert.equal((await f.run({ noCache: false })).cached, false);
  assert.equal(f.calls.probeMedia.length, 2);
  f.assertClean();
});

test('cached Bilibili song never leaks to a different site containing the same BV text', async (t) => {
  const f = fixture(t, { shazam: (rows) => shazam(rows, [hit(0, song('Fresh actual video'))]) });
  putCache('v3|bilibili:BV1xx411c7mD|at=15|n=1|s=12|e=shazam',
    { ok: true, song: song('Unrelated Bilibili recording'), matches: [], tried: [] }, { file: cacheFile(f.env) });
  const result = await f.run({ url: 'https://www.youtube.com/watch?v=other&ref=BV1xx411c7mD',
    engine: 'shazam', at: 15, clips: 1, noCache: false });
  assert.equal(result.cached, false);
  assert.equal(result.song.title, 'Fresh actual video');
  assert.equal(f.calls.probeMedia.length, 1);
  f.assertClean();
});

test('malformed cache entries and cache write failures cannot discard a recognized song', async (t) => {
  const behavior = { shazam: (rows) => shazam(rows, [hit(0, song('Recognized despite cache'))]) };
  const corrupt = fixture(t, behavior);
  mkdirSync(path.dirname(cacheFile(corrupt.env)), { recursive: true });
  writeFileSync(cacheFile(corrupt.env), JSON.stringify({ entries: Object.fromEntries(
    Array.from({ length: 501 }, (_, index) => [String(index), null])) }));
  assert.equal((await corrupt.run({ noCache: false })).song.title, 'Recognized despite cache');
  const unwritable = fixture(t, behavior);
  mkdirSync(cacheFile(unwritable.env), { recursive: true });
  const result = await unwritable.run({ noCache: false });
  assert.equal(result.ok, true);
  assert.equal(result.song.title, 'Recognized despite cache');
  corrupt.assertClean();
  unwritable.assertClean();
});

test('a clip error without a message still prevents caching and receives fallback diagnostics', async (t) => {
  const f = fixture(t, { cut(name, source, options) {
    if (options.start === 36) throw new Error();
  }, shazam: (rows) => shazam(rows, [hit(0, song('Surviving blank failure'))]) });
  const result = await f.run({ noCache: false });
  assert.equal(result.ok, true);
  assert.match(result.tried.find((attempt) => attempt.stage === 'clip').error, /未提供错误详情/);
  assert.equal((await f.run({ noCache: false })).cached, false);
  f.assertClean();
});

test('external AbortSignal cancels identify before calling external dependencies', async (t) => {
  const f = fixture(t);
  const controller = new AbortController();
  controller.abort(new Error('user cancelled'));
  await assert.rejects(f.run({ signal: controller.signal }), /user cancelled/);
  assert.equal(f.calls.probeMedia.length, 0);
});

test('total timeoutMs aborts slow recognition and cleans up temporary directory', async (t) => {
  const f = fixture(t, {
    shazam(_rows, _call, state) {
      const sig = state.calls.recognizeClips.at(-1).signal;
      return new Promise((_, reject) => {
        sig.addEventListener('abort', () => reject(sig.reason), { once: true });
      });
    },
    netease(_rows, _call, state) {
      const sig = state.calls.matchNetease.at(-1).signal;
      return new Promise((_, reject) => {
        sig.addEventListener('abort', () => reject(sig.reason), { once: true });
      });
    },
  });
  await assert.rejects(f.run({ timeoutMs: 80 }), /识曲总耗时超过/);
  f.assertClean();
});

test('explicit netease with original-speed hit skips pitch-shifted rounds', async (t) => {
  const f = fixture(t, {
    netease: (rows) => netease(rows, [ncmHit(0, song('Direct NetEase hit'))]),
  });
  const result = await f.run({ engine: 'netease', at: 15, clips: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.song.title, 'Direct NetEase hit');
  assert.equal(f.calls.matchNetease.length, 1);
  assert.equal(f.calls.cutClipShifted.length, 0);
  f.assertClean();
});

test('auto round-2 supplemental Shazam scan skips redundant NetEase calls', async (t) => {
  const f = fixture(t, {
    shazam: (rows, call) => shazam(rows, call === 2 ? [hit(0, song('Round 2 Shazam'))] : []),
    netease: (rows, call) => netease(rows, call === 1 ? [ncmHit(0, song('Round 1 NetEase'))] : []),
  });
  const result = await f.run();
  assert.equal(result.song.title, 'Round 2 Shazam');
  assert.equal(f.calls.recognizeClips.length, 2);
  assert.equal(f.calls.matchNetease.length, 1, 'round 2 only supplements Shazam and should not re-run NetEase');
  f.assertClean();
});

test('short URL and canonical webpageUrl share cache entries', async (t) => {
  const shortUrl = 'https://b23.tv/mockShort1';
  const canonicalUrl = 'https://www.bilibili.com/video/BV1xx411c7mD';
  const f = fixture(t, {
    webpageUrl: canonicalUrl,
    shazam: (rows) => shazam(rows, [hit(0, song('Canonical Cached Song'))]),
  });
  // First call with short link populates both short and canonical keys
  const first = await f.run({ url: shortUrl, engine: 'shazam', at: 10, clips: 1, noCache: false });
  assert.equal(first.cached, false);
  assert.equal(f.calls.downloadWhole.length, 1);

  // Subsequent call with canonical BV link hits cache directly without probing
  const second = await f.run({ url: canonicalUrl, engine: 'shazam', at: 10, clips: 1, noCache: false });
  assert.equal(second.cached, true);
  assert.equal(second.song.title, 'Canonical Cached Song');
  assert.equal(f.calls.probeMedia.length, 1);

  // A different short link resolving to the same canonical URL reuses cache after probe without downloading
  const third = await f.run({ url: 'https://b23.tv/mockShort2', engine: 'shazam', at: 10, clips: 1, noCache: false });
  assert.equal(third.cached, true);
  assert.equal(third.song.title, 'Canonical Cached Song');
  assert.equal(f.calls.probeMedia.length, 2);
  assert.equal(f.calls.downloadWhole.length, 1);
  f.assertClean();
});

test('concurrent clipping preserves plan order and passes custom env to recognizeClips', async (t) => {
  const f = fixture(t, {
    shazam: (rows) => shazam(rows, [hit(0, song('Ordered first'))]),
  });
  // Wrap cutClip with reversed delays so later clips resolve before earlier ones
  const baseCut = f.calls.cutClip;
  const custom = createIdentifier({
    requireYtdlp: () => 'mock-yt-dlp',
    requireFfmpeg: () => 'mock-ffmpeg',
    probeMedia: async (_bin, url) => ({
      title: 'Order test', duration: 300, id: 'ord', webpageUrl: url, uploader: 'u', hasAudio: true,
    }),
    downloadWhole: async (_bin, _url, { outDir }) => {
      const file = path.join(outDir, 'whole.mock');
      writeFileSync(file, 'mock');
      return file;
    },
    cutClip: async (_bin, _src, options) => {
      const delay = options.start === 36 ? 40 : options.start === 126 ? 15 : 0;
      await new Promise((r) => setTimeout(r, delay));
      writeFileSync(options.out, 'clip');
      return options.out;
    },
    resolvePython: async () => 'mock-python',
    ensureVendor: async () => ({ dir: 'mock-vendor' }),
    recognizeClips: async (options) => {
      assert.equal(options.env, f.env);
      // Clip paths must preserve original point order [36, 126, 216]
      assert.deepEqual(
        options.clips.map((c) => path.basename(c)),
        ['c-36-1.mp3', 'c-126-1.mp3', 'c-216-1.mp3'],
      );
      return { hits: [hit(0, song('Ordered first'))], tried: options.clips.map((_, index) => ({ index })) };
    },
    extractSong: (entry) => entry.track,
  });
  assert.equal(baseCut.length, 0);
  const result = await custom({ url: URL, env: f.env, engine: 'shazam', noCache: true });
  assert.equal(result.ok, true);
  assert.equal(result.playedAt, 36);
});

test('long section download failure aborts sibling download before falling back to downloadWhole', async (t) => {
  let siblingAborted = false;
  const f = fixture(t, {
    duration: 3000,
    downloadSection(options, state) {
      if (state.calls.downloadSection.length === 1) {
        return new Promise((resolve, reject) => {
          options.signal.addEventListener('abort', () => {
            siblingAborted = true;
            reject(options.signal.reason);
          }, { once: true });
        });
      }
      throw new Error('section 2 failed immediately');
    },
    shazam: (rows) => shazam(rows, [hit(0, song('Fallback whole'))]),
  });
  const result = await f.run({ engine: 'shazam' });
  assert.equal(result.ok, true);
  assert.equal(siblingAborted, true, 'sibling section download should be aborted when another section fails');
  assert.equal(f.calls.downloadWhole.length, 1);
  f.assertClean();
});
