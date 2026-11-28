/**
 * pipeline/identify.js — 一条链接进，一首歌出。
 *
 * 顺序：归一化 → 查缓存 → 探元信息 → 取音频 → 切片 → Shazam → 写缓存。
 * 这里是唯一把各个 pipeline 模块串起来的地方；每一步都保持"能力可缺、失败可解释"。
 *
 * 三轮识别，一轮比一轮贵、一轮比一轮脏：
 *   1) 原速、均匀采样点 —— 正常 MV 到这一步就中了；
 *   2) 原速、补扫更多位置 —— DJ 串烧 / 混剪里每首歌只占几十秒，三个点很容易全落空；
 *   3) 变调重试 —— B 站大量"降调 0.95x / 升调 / 变速"投稿，Shazam 指纹认不出变调版。
 * 第 3 轮最容易误判：同一段音频换个倍率就可能指向另一首歌（实测同一条 DJ 串烧：×1.06、×1.12
 * 各指向一首歌，反而原速补扫认出的那首最可信）。
 * 所以变调试出来的东西标了 `shift`，渲染时必须提醒"可能不准"，多出来的候选一并交回去。
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as cache from './cache.js';
import { cutClip, cutClipShifted } from './clips.js';
import {
  HARD_LIMIT, WHOLE_DOWNLOAD_LIMIT, downloadSection, downloadWhole, normalizeAt, probeMedia, samplePoints,
} from './media.js';
import { matchNetease } from './netease.js';
import { recognizeClips, extractSong } from './shazam.js';
import { normalizeEngine } from './settings.js';
import { songKey } from './song-key.js';
import { normalizeUrl, cacheKey } from './url.js';
import { ensureVendor, resolvePython } from './vendor.js';
import { requireFfmpeg, requireYtdlp } from './ytdlp.js';

/**
 * 变调重试用的倍率。实测（一条标着「降调 0.95x」的投稿）：
 * 理论值 1/0.95≈1.0526 认不出，×1.12 才命中 —— Shazam 的容错比想象中窄，
 * 一次只试一档很容易漏，所以给两档，先小后大。
 */
const SHIFT_RATIOS = [1.06, 1.12];

/** 补扫的点数：短视频（<30 分钟）才有整段音频，可以随便切。 */
const EXTRA_SCAN_POINTS = 7;

/**
 * 变调时试几个位置（每档一次调用，命中的是这一档里第一个中的点）。
 * 变调主要救"整条视频都是降调版"这种场景，但实测位置特别要紧：同一档 ×1.06 在某条
 * 串烧视频里只有少数几段能中，其它位置全空 —— 所以宁可多撒几个点。
 */
const SHIFT_POINTS = 5;

/** 默认端到端总超时（与 tool-spec.js 声明一致，留出清理余量）。 */
const DEFAULT_TOTAL_TIMEOUT_MS = 300_000;

/** 并发上限：本地 ffmpeg 切片和长视频区间下载各有限流，既提速又不打爆 CPU/站点。 */
const CLIP_CONCURRENCY = 3;
const SECTION_CONCURRENCY = 2;

/** 限流并发映射，结果严格保留原数组下标顺序。 */
async function mapLimit(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const run = async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return results;
}

function createDeadline(timeoutMs, externalSignal) {
  const controller = new AbortController();
  const limit = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : DEFAULT_TOTAL_TIMEOUT_MS;
  const expiresAt = Date.now() + limit;
  const timeoutError = () => new Error(`识曲总耗时超过 ${Math.max(1, Math.round(limit / 1000))} 秒，已中止。`);

  const onExternalAbort = () => {
    const reason = externalSignal.reason;
    controller.abort(reason instanceof Error ? reason : new Error(String(reason || '识曲已取消。')));
  };
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    if (!controller.signal.aborted) controller.abort(timeoutError());
  }, limit);
  timer.unref?.();

  return {
    signal: controller.signal,
    remainingMs() {
      return Math.max(0, expiresAt - Date.now());
    },
    budget(capMs) {
      const left = expiresAt - Date.now();
      if (controller.signal.aborted || left <= 0) {
        if (!controller.signal.aborted) controller.abort(timeoutError());
        const reason = controller.signal.reason;
        throw reason instanceof Error ? reason : timeoutError();
      }
      return Math.max(1, Math.min(capMs, left));
    },
    check() {
      if (controller.signal.aborted) {
        const reason = controller.signal.reason;
        throw reason instanceof Error ? reason : timeoutError();
      }
      if (Date.now() >= expiresAt) {
        const err = timeoutError();
        controller.abort(err);
        throw err;
      }
    },
    dispose() {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
    },
  };
}

function tmpBase(env) {
  const home = env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'storages', 'song-id', 'tmp');
}

function clampInt(value, fallback, min, max) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

/** 在 [from, to] 上均匀撒 count 个点（按视频时长比例）。 */
function spreadPoints(duration, count, from = 0.08, to = 0.9) {
  if (!duration || !Number.isFinite(duration)) return [];
  const points = [];
  for (let i = 0; i < count; i += 1) {
    const ratio = count === 1 ? (from + to) / 2 : from + (to - from) * (i / (count - 1));
    points.push(Math.max(0, Math.round(duration * ratio)));
  }
  return points;
}

/** 去重：同一首歌被反复试没有意义，离已有点太近的点直接扔掉。 */
function uniquePoints(points, existing, minGap) {
  const kept = [];
  for (const point of points) {
    const tooClose = [...existing, ...kept].some((other) => Math.abs(other - point) < minGap);
    if (!tooClose) kept.push(point);
  }
  return kept;
}

/** Inject external boundaries for offline orchestration tests; production uses the defaults below. */
export function createIdentifier(overrides = {}) {
  return identifyWithDependencies.bind(null, {
    requireYtdlp, requireFfmpeg, probeMedia, downloadWhole, downloadSection,
    cutClip, cutClipShifted, resolvePython, ensureVendor, recognizeClips, matchNetease, extractSong,
    ...overrides,
  });
}

/** Default entry point used by the plugin and CLI. */
export const identify = createIdentifier();

/**
 * @param {{url:string, at?:number, clips?:number, clipSeconds?:number, cookies?:string,
 *   engine?:'auto'|'shazam'|'netease', env?:object, log?:Function, noCache?:boolean}} options
 */
async function identifyWithDependencies(deps, options = {}) {
  const env = options.env ?? process.env;
  const log = options.log ?? (() => {});
  const started = Date.now();

  const url = normalizeUrl(options.url);
  // 引擎偏好来自设置页（「听歌识曲 → 选择引擎」）；auto = 两家都跑。
  const engine = normalizeEngine(options.engine);
  const clips = clampInt(options.clips, 3, 1, 5);
  const clipSeconds = clampInt(options.clipSeconds, 12, 5, 30);
  const at = normalizeAt(options.at);
  const cookies = options.cookies || env.DSH_VIDEO_COOKIES || null;
  const noCache = Boolean(options.noCache);

  // 引擎进了缓存键：同一时间点换个引擎问，答案可能完全不同，不能拿旧结果糊弄
  const makeCacheKey = (targetUrl) => `v3|${cacheKey(targetUrl)}|at=${at ?? ''}|n=${clips}|s=${clipSeconds}|e=${engine}`;
  const key = makeCacheKey(url);
  if (!noCache) {
    const cached = cache.get(key, { file: cache.cacheFile(env) });
    if (cached) return { ...cached, cached: true, elapsedMs: Date.now() - started };
  }

  const deadline = createDeadline(options.timeoutMs, options.signal);
  try {
    return await runIdentify(deps, {
      url, engine, clips, clipSeconds, at, cookies, noCache, key, makeCacheKey, env, log, started, deadline,
    });
  } finally {
    deadline.dispose();
  }
}

async function runIdentify(deps, ctx) {
  const { requireYtdlp, requireFfmpeg, probeMedia, downloadWhole, downloadSection,
    cutClip, cutClipShifted, resolvePython, ensureVendor, recognizeClips, matchNetease, extractSong } = deps;
  const { url, engine, clips, clipSeconds, at, cookies, noCache, key, makeCacheKey, env, log, started, deadline } = ctx;
  const { signal } = deadline;

  deadline.check();
  const ytdlp = requireYtdlp(env);
  const ffmpeg = requireFfmpeg(env);

  log('读视频信息…');
  const info = await probeMedia(ytdlp, url, { cookies, timeoutMs: deadline.budget(60_000), signal });
  const canonicalKey = info.webpageUrl ? makeCacheKey(info.webpageUrl) : key;
  // 短链（如 b23.tv）解析出规范链接后再查一次缓存，命中就省去下载与识曲
  if (!noCache && canonicalKey !== key) {
    const cached = cache.get(canonicalKey, { file: cache.cacheFile(env) });
    if (cached) {
      cache.put(key, cached, { file: cache.cacheFile(env) });
      return { ...cached, cached: true, elapsedMs: Date.now() - started };
    }
  }

  const duration = info.duration;
  if (!info.hasAudio) throw new Error('这个视频没有音轨，识别不了。');
  if (duration > HARD_LIMIT && at === null) {
    throw new Error(
      `视频有 ${Math.round(duration / 60)} 分钟，太长了。\n`
      + '请用 at 参数指定一个大概有歌的时间点（秒），例：at=180。',
    );
  }

  const points = samplePoints({ duration, at, clips, clipSeconds });
  const base = tmpBase(env);
  mkdirSync(base, { recursive: true });
  const work = mkdtempSync(path.join(base, 'run-'));

  try {
    // ── 取音频 ──────────────────────────────────────────────────────────
    // source 有值 = 手上是整段音频，可以任意 time 切片（补扫/变调都靠它）；
    // 为 null 时只有按需下载的那几个区间，切片只能从头切。
    let source = null;
    const sections = [];

    if (duration && duration > WHOLE_DOWNLOAD_LIMIT) {
      log('视频较长，只取需要的片段…');
      const sectionController = new AbortController();
      const onOuterAbort = () => sectionController.abort(signal.reason);
      if (signal.aborted) onOuterAbort();
      else signal.addEventListener('abort', onOuterAbort, { once: true });
      try {
        const downloaded = await mapLimit(points, SECTION_CONCURRENCY, async (point, index) => {
          deadline.check();
          if (sectionController.signal.aborted) throw sectionController.signal.reason;
          try {
            const file = await downloadSection(ytdlp, url, {
              start: point, seconds: clipSeconds + 1, outDir: work, cookies,
              timeoutMs: deadline.budget(180_000), signal: sectionController.signal,
              tag: `${index}-${point}`,
            });
            return { point, path: file };
          } catch (err) {
            if (!sectionController.signal.aborted) sectionController.abort(err);
            throw err;
          }
        });
        sections.push(...downloaded);
      } catch (e) {
        if (signal.aborted) throw e;
        log(`区间下载失败（${e?.message ?? e}），改成整段下载…`);
        source = await downloadWhole(ytdlp, url, {
          outDir: work, cookies, timeoutMs: deadline.budget(240_000), signal,
        });
      } finally {
        signal.removeEventListener('abort', onOuterAbort);
      }
    } else {
      log('取音频…');
      source = await downloadWhole(ytdlp, url, {
        outDir: work, cookies, timeoutMs: deadline.budget(240_000), signal,
      });
    }

    const makeClip = async (point, ratio) => {
      deadline.check();
      const out = path.join(work, `c-${point}-${ratio}.mp3`);
      const timeoutMs = deadline.budget(60_000);
      if (source) {
        return ratio === 1
          ? cutClip(ffmpeg, source, { start: point, seconds: clipSeconds, out, timeoutMs, signal })
          : cutClipShifted(ffmpeg, source, { start: point, seconds: clipSeconds, ratio, out, timeoutMs, signal });
      }
      const section = sections.find((item) => item.point === point);
      if (!section) throw new Error('没有可用的音频片段。');
      return ratio === 1
        ? cutClip(ffmpeg, section.path, { start: 0, seconds: clipSeconds, out, timeoutMs, signal })
        : cutClipShifted(ffmpeg, section.path, { start: 0, seconds: clipSeconds, ratio, out, timeoutMs, signal });
    };

    // ── 一轮识别 ────────────────────────────────────────────────────────
    const tried = [];
    const allHits = [];
    // 两家的前置不一样：只要网易云时不必装 shazamio（首次安装要下 21MB）；只要 Shazam 时不必起网易云的指纹。
    const wantShazam = engine !== 'netease';
    const wantNetease = engine !== 'shazam';
    const engineErrors = [];
    const recordEngineError = (name, error) => {
      const message = String(error?.message ?? error);
      if (!engineErrors.some((item) => item.engine === name && item.message === message)) {
        engineErrors.push({ engine: name, message });
        log(`[${name}] ${message}`);
      }
    };
    let shazamPreparation;
    let shazamUnavailable = false;
    const prepareShazam = () => {
      // Cache both success and failure per invocation; never reinstall on every round.
      shazamPreparation ??= (async () => {
        try {
          const python = await resolvePython(env, { signal, timeoutMs: deadline.budget(20_000) });
          const vendor = await ensureVendor({ python, env, log, signal, timeoutMs: deadline.budget(300_000) });
          return { python, vendor: vendor.dir };
        } catch (error) {
          if (signal.aborted) throw error;
          shazamUnavailable = true;
          recordEngineError('shazam', error);
          if (engine === 'shazam') throw error;
          return null;
        }
      })();
      return shazamPreparation;
    };

    const runRound = async (label, plan, { retryMiss = false, runShazam = wantShazam, runNetease = wantNetease } = {}) => {
      deadline.check();
      const outcomes = await mapLimit(plan, CLIP_CONCURRENCY, async (item) => {
        deadline.check();
        try {
          return { ok: true, item: { ...item, path: await makeClip(item.point, item.ratio) } };
        } catch (error) {
          if (signal.aborted) throw error;
          return {
            ok: false,
            attempt: {
              at: item.point,
              shift: item.ratio !== 1 ? item.ratio : undefined,
              ok: false,
              stage: 'clip',
              error: String(error?.message ?? error).trim() || '切片失败，未提供错误详情',
            },
          };
        }
      });
      const made = [];
      for (const outcome of outcomes) {
        if (outcome.ok) made.push(outcome.item);
        else tried.push(outcome.attempt);
      }
      if (!made.length) return null;
      deadline.check();
      log(label);
      const clipPaths = made.map((m) => m.path);

      // 两个引擎并行：Shazam（Apple 曲库）与网易云（用户可上传曲库，DJ 版/翻唱/AI 版多）。
      // 任何一个挂掉都不该拖垮另一个，所以各自 catch 成空结果。
      // 设置页选了单引擎（或仅补扫 Shazam）时，另一个直接给空结果 —— 后续合并逻辑不用改。
      const emptyShazam = { ok: true, hit: null, hits: [], tried: [] };
      const emptyNetease = { ok: true, results: [], tried: [] };
      const [shazamSide, neteaseSide] = await Promise.all([
        runShazam
          ? (async () => {
            const prepared = await prepareShazam();
            if (!prepared) return emptyShazam;
            return recognizeClips({
              ...prepared, clips: clipPaths, env, retryMiss,
              timeoutMs: deadline.budget(150_000), signal,
            });
          })()
            .then((r) => ({ ...r, ok: true }), (e) => ({ ok: false, error: e, hit: null, hits: [], tried: [] }))
          : Promise.resolve(emptyShazam),
        runNetease
          ? matchNetease({
            ffmpeg, clips: clipPaths, workDir: work, clipSeconds, log,
            timeoutMs: deadline.budget(90_000), signal,
          })
            .then((r) => ({ ...r, ok: true }), (e) => ({ ok: false, error: e, results: [], tried: [] }))
          : Promise.resolve(emptyNetease),
      ]);

      if (signal.aborted) {
        const reason = signal.reason;
        throw reason instanceof Error ? reason : new Error(String(reason || '识曲已取消。'));
      }
      if (engine === 'shazam' && shazamUnavailable) throw shazamSide.error;
      if (!shazamSide.ok) recordEngineError('shazam', shazamSide.error);
      if (!neteaseSide.ok) recordEngineError('netease', neteaseSide.error);
      // Engines also report per-clip failures without rejecting (e.g. missing WASM or request timeout).
      for (const [name, side] of [['shazam', shazamSide], ['netease', neteaseSide]]) {
        for (const attempt of side.tried ?? []) {
          if (attempt.error) recordEngineError(name, attempt.error);
        }
      }

      // 按片段下标归集两家的命中；同一片段上 Shazam 的元数据更全，优先
      const perIndex = new Map();
      for (const entry of shazamSide.hits ?? []) {
        if (!made[entry.index]) continue;
        const song = extractSong(entry);
        if (song?.title) perIndex.set(entry.index, { shazam: song });
      }
      for (const item of neteaseSide.results ?? []) {
        if (!made[item.index] || !item.songs?.length) continue;
        const songs = item.songs.filter((song) => song?.title);
        if (!songs.length) continue;
        const slot = perIndex.get(item.index) ?? {};
        slot.netease = songs;
        perIndex.set(item.index, slot);
      }

      const stamp = (index) => {
        const item = made[index];
        return {
          at: item?.point ?? null,
          shift: item && item.ratio !== 1 ? item.ratio : undefined,
        };
      };
      for (const attempt of shazamSide.tried ?? []) {
        tried.push({ ...stamp(attempt.index), ok: Boolean(perIndex.get(attempt.index)?.shazam), error: attempt.error });
      }
      for (const attempt of neteaseSide.tried ?? []) {
        tried.push({ ...stamp(attempt.index), ok: Boolean(perIndex.get(attempt.index)?.netease), error: attempt.error, engine: 'netease' });
      }

      // 每一段的命中都收着：串烧视频里这是"这条视频扫到了哪些歌"的唯一来源
      const indexes = [...perIndex.keys()].sort((a, b) => a - b);
      for (const index of indexes) {
        const item = made[index];
        const slot = perIndex.get(index);
        if (slot.shazam) {
          // Keep agreement evidence, but discard conflicting NetEase guesses at this position.
          const engines = ['shazam'];
          if (slot.netease?.some((song) => songKey(song) === songKey(slot.shazam))) engines.push('netease');
          allHits.push({ at: item.point, ratio: item.ratio, song: slot.shazam, engine: 'shazam', engines });
          continue;
        }
        for (const song of (slot.netease ?? []).slice(0, 2)) {
          allHits.push({ at: item.point, ratio: item.ratio, song, engine: 'netease' });
        }
      }

      // Shazam wins across the entire round, not just within the earliest clip.
      const idx = indexes.find((index) => perIndex.get(index).shazam) ?? indexes[0];
      if (idx === undefined) return null;
      const slot = perIndex.get(idx);
      const item = made[idx];
      const neteaseTop = slot.netease?.[0] ?? null;
      const song = slot.shazam
        ? { ...slot.shazam, engine: 'shazam' }
        : { ...neteaseTop, engine: 'netease' };
      return { song, point: item.point, ratio: item.ratio };
    };

    // 轮 1：原速、均匀采样
    let round = await runRound('识曲中…', points.map((p) => ({ point: p, ratio: 1 })));

    // 轮 2：原速、补扫（只在有整段音频、且用户没指定 at 时做；DJ 串烧里三个点太容易全落空）
    let scanPoints = [];
    const needsShazamScan = engine === 'auto' && !shazamUnavailable && round?.song.engine === 'netease';
    if ((!round || needsShazamScan) && source && duration && at === null) {
      const candidates = spreadPoints(duration, EXTRA_SCAN_POINTS);
      scanPoints = uniquePoints(candidates, points, Math.max(clipSeconds, 8));
      if (scanPoints.length) {
        const scanned = await runRound(
          `原速未获得可靠命中，再补扫 ${scanPoints.length} 个位置…`,
          scanPoints.map((p) => ({ point: p, ratio: 1 })),
          // 已有原速网易云命中时，本轮只补扫 Shazam，避免冗余再跑一遍网易云
          { runNetease: !needsShazamScan && wantNetease },
        );
        if (scanned && (!round || scanned.song.engine === 'shazam')) round = scanned;
      }
    }

    // 轮 3：变调。两种情况要跑：
    //   a) 原速全没中 —— 整条视频就是降调/变速版；
    //   b) 自动模式下只有网易云认出来了 —— 网易云原速的误配率不低（实测会蹦出完全无关的歌），
    //      而它变调后又常常指向真正的 DJ 版。这时不替换主答案，只把变调结果并进候选。
    //      用户显式选了「仅网易云」且原速已命中时，不额外白跑变调。
    if (!round || (engine === 'auto' && round.song?.engine === 'netease')) {
      // With section-only audio, never invent new timestamps for existing bytes.
      const candidates = !source
        ? [...new Set(sections.map((section) => section.point))]
        : duration && at === null
          ? uniquePoints(spreadPoints(duration, 9), [], Math.max(clipSeconds, 8))
          : uniquePoints([...scanPoints, ...points], [], Math.max(clipSeconds, 8));
      const shiftBase = candidates.slice(0, SHIFT_POINTS);
      for (const ratio of SHIFT_RATIOS) {
        // 变调片段更容易空手而回，但实测重试的收益不稳定（同一片段两次 74s 中、82s 空），
        // 而代价是整体耗时翻倍（82s → 181s）。默认不重试，把时间留给"多试几个位置"。
        const attempt = await runRound(
          `换个调门试试（×${ratio}，${shiftBase.length} 个位置）…`,
          shiftBase.map((p) => ({ point: p, ratio })),
          { retryMiss: false },
        );
        if (attempt && (!round || (round.ratio !== 1 && round.song.engine !== 'shazam' && attempt.song.engine === 'shazam'))) {
          round = attempt;
        }
      }
    }

    // Preserve artist/version identity and merge evidence without spending candidate slots.
    // Representatives prefer original speed, then Shazam metadata, then the earliest time.
    const rankedHits = [...allHits].sort((a, b) =>
      Number(a.ratio !== 1) - Number(b.ratio !== 1)
      || Number(a.engine !== 'shazam') - Number(b.engine !== 'shazam')
      || a.at - b.at);
    const bySong = new Map();
    for (const item of rankedHits) {
      const song = item.song;
      if (!song?.title) continue;
      const key = songKey(song);
      const engines = item.engines ?? [item.engine];
      const existing = bySong.get(key);
      if (existing) {
        existing.engines = [...new Set([...existing.engines, ...engines])];
      } else {
        bySong.set(key, {
          title: song.title, artist: song.artist, at: item.at,
          shift: item.ratio !== 1 ? item.ratio : null,
          engine: item.engine, engines: [...engines],
        });
      }
    }
    // Reserve a slot for the selected answer even when many earlier NetEase guesses exist.
    const primaryKey = round ? songKey(round.song) : null;
    const matches = [...bySong.values()].sort((a, b) =>
      Number(songKey(b) === primaryKey) - Number(songKey(a) === primaryKey) || a.at - b.at
    ).slice(0, 8);

    const common = {
      video: { title: info.title, duration, id: info.id, url: info.webpageUrl, uploader: info.uploader },
      points,
      clipSeconds,
      requestedEngine: engine,
      engineErrors,
      engines: [wantShazam && !shazamUnavailable ? 'shazam' : null, wantNetease ? 'netease' : null].filter(Boolean),
      engine: wantShazam ? 'shazam' : 'netease',
      elapsedMs: Date.now() - started,
    };

    if (!round) {
      // 没认出来不缓存：下次换个时间点可能就中了
      return { ...common, ok: false, song: null, tried, shift: null, matches: [], cached: false };
    }

    const song = round.song ?? {};
    const shift = round.ratio !== 1 ? round.ratio : null;
    const result = {
      ...common,
      ok: true,
      engine: round.song?.engine ?? 'shazam',
      song,
      playedAt: round.point,
      tried,
      shift,
      matches,
      cached: false,
    };
    // Retry transient engine failures next time instead of caching a degraded answer for 7 days.
    if (!engineErrors.length && !tried.some((attempt) => attempt.stage === 'clip')) {
      const file = cache.cacheFile(env);
      cache.put(key, result, { file });
      if (canonicalKey !== key) cache.put(canonicalKey, result, { file });
    }
    return result;
  } finally {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch { /* 临时目录删不掉不该让工具失败 */ }
  }
}

export { clampInt, spreadPoints, uniquePoints };
