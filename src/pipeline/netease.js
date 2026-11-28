/**
 * pipeline/netease.js — 网易云音乐的"听歌识曲"接口。
 *
 * 网易云的网页版识曲是纯前端的：把 3 秒 8 kHz 单声道 PCM 交给一个 wasm 算指纹，
 * 再把指纹 base64 塞进 query 递给 `interface.music.163.com/api/music/audio/match`。
 * 整个链路不需要登录、不需要 key、不需要加密签名 —— 所以插件可以直接自己算指纹。
 *
 * 之所以值得加这个引擎（而不是只用 Shazam）：网易云的曲库是"用户可上传"的，
 * 里面塞满了 DJ 版、翻唱版、AI 版、伴奏。实测一条 DJ 降调投稿：
 *   - Shazam 变调后只认到原唱；
 *   - 网易云在 ×1.06 直接认到了曲库里对应的 DJ 版 —— 正是这条视频放的版本。
 * 两家的指纹都源自 Shazam 系算法（接口参数 algorithmCode=shazam_v2），对变调一样不鲁棒，
 * 但**曲库**不同，所以结果互补。
 *
 * vendor/afp/ 里的 afp.wasm.js 来自 https://github.com/mos9527/ncm-afp ，
 * 经 NeteaseCloudMusicApi 的 demo 分发；只做本地指纹计算，不上传任何东西。
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { songKey } from './song-key.js';
import { runProcess } from './ytdlp.js';

const AFP_PATH = fileURLToPath(new URL('../../vendor/afp/afp.cjs', import.meta.url));
const ENDPOINT = 'https://interface.music.163.com/api/music/audio/match';

/** 网易云只吃 3 秒、8 kHz 单声道 —— 这也让单个片段的识别只要几百毫秒。 */
const CLIP_SECONDS = 3;
const SAMPLE_RATE = 8000;
const CONCURRENCY = 3;

/**
 * 一个 12 秒片段里取几个 3 秒窗口去问。窗口多一点很便宜（一次查询 ~200 ms），
 * 而 DJ 混音里 3 秒的偏移就足够让指纹落到另一首歌上 —— 实测同一条 12 秒片段，
 * 从 73 秒起问和从 79 秒起问，答案能完全不同。
 */
const WINDOWS = [0, 6];

/** 根据片段时长筛选有效窗口：至少留出 1 秒音频，避免短片段（如 5 秒）在第 6 秒空跑 ffmpeg。 */
export function selectWindows(clipSeconds) {
  if (!Number.isFinite(clipSeconds) || clipSeconds <= 0) return WINDOWS;
  const usable = WINDOWS.filter((offset) => offset + 1 <= clipSeconds);
  return usable.length ? usable : [0];
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let afpModule = null;
function loadAfp() {
  if (!afpModule) {
    // afp.cjs 是 CommonJS（Emscripten 产物），ESM 里得用 createRequire 拉进来
    const require = createRequire(import.meta.url);
    afpModule = require(AFP_PATH);
  }
  return afpModule;
}

/** 把 mp3 片段（从 offset 秒起）转成 Float32 PCM（3 秒 / 8 kHz / 单声道），喂给指纹器。 */
async function toPcm(ffmpeg, clipPath, rawPath, offset = 0, { timeoutMs = 30_000, signal } = {}) {
  const { stderr, code } = await runProcess(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    ...(offset > 0 ? ['-ss', String(offset)] : []),
    '-t', String(CLIP_SECONDS),
    '-i', clipPath,
    '-ac', '1', '-ar', String(SAMPLE_RATE),
    '-f', 'f32le',
    rawPath,
  ], { timeoutMs, signal });
  if (code !== 0) {
    const tail = String(stderr || '').trim().split(/\r?\n/).slice(-2).join(' / ');
    throw new Error(`ffmpeg 转 PCM 失败：${tail}`);
  }
  const buf = readFileSync(rawPath);
  // slice 出一份独立的 ArrayBuffer：Buffer 可能来自 pool，byteOffset 不保证 4 字节对齐
  const bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
  const samples = new Float32Array(bytes);
  return samples.length > CLIP_SECONDS * SAMPLE_RATE
    ? samples.subarray(0, CLIP_SECONDS * SAMPLE_RATE)
    : samples;
}

/**
 * 调接口。返回的 result 里每条带 startTime（毫秒），是"在曲库版本里的位置"，
 * 不是视频里的位置 —— 别拿它当命中位置用。
 */
async function query(fp, { timeoutMs = 15_000, signal } = {}) {
  const qs = new URLSearchParams({
    sessionId: '0123456789abcdef',
    algorithmCode: 'shazam_v2',
    duration: String(CLIP_SECONDS),
    rawdata: fp,
    times: '1',
    decrypt: '1',
  });
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const res = await fetch(`${ENDPOINT}?${qs.toString()}`, {
    method: 'POST',
    headers: { 'User-Agent': UA, Referer: 'https://music.163.com/' },
    signal: combinedSignal,
  });
  if (!res.ok) throw new Error(`网易云接口返回 HTTP ${res.status}`);
  return res.json();
}

/** 把网易云返回的原始 JSON 压成和 Shazam 侧同构的小对象数组。 */
export function parseNeteasePayload(json) {
  const data = json?.data ?? {};
  const list = Array.isArray(data.result) ? data.result : [];
  const out = [];
  for (const entry of list) {
    const song = entry?.song ?? {};
    const title = String(song.name || '').trim();
    if (!title) continue;
    const artists = Array.isArray(song.artists)
      ? song.artists.map((a) => String(a?.name || '').trim()).filter(Boolean)
      : [];
    const album = song.album ?? {};
    out.push({
      title,
      artist: artists.join(' / '),
      album: String(album.name || '').trim(),
      cover: String(album.picUrl || album.blurPicUrl || '').trim(),
      url: song.id ? `https://music.163.com/song?id=${song.id}` : '',
      id: song.id ? String(song.id) : '',
      engine: 'netease',
    });
  }
  return out;
}

/**
 * 对一批本地片段逐个问网易云。
 *
 * @param {{ffmpeg:string, clips:string[], workDir:string, timeoutMs?:number, log?:Function}} options
 * @returns {Promise<{results:{index:number, songs:object[]}[], tried:{index:number, ok:boolean, error?:string}[]}>}
 *   results 只含"认出来了"的片段，每个片段最多取接口返回的前 3 条候选。
 */
export async function matchNetease({
  ffmpeg, clips, workDir, clipSeconds, timeoutMs = 90_000, log = () => {}, signal,
  _toPcm = toPcm, _generateFp, _query = query,
}) {
  const results = [];
  const tried = [];
  if (!clips.length) return { results, tried };

  const started = Date.now();
  const limit = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 90_000;
  const expiresAt = started + limit;
  const controller = new AbortController();
  const timeoutError = () => new Error(`网易云识别超过 ${Math.max(1, Math.round(limit / 1000))} 秒，已中止。`);
  const onExternalAbort = () => {
    const reason = signal.reason;
    controller.abort(reason instanceof Error ? reason : new Error(String(reason || '识曲已取消。')));
  };
  if (signal) {
    if (signal.aborted) onExternalAbort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    if (!controller.signal.aborted) controller.abort(timeoutError());
  }, limit);
  timer.unref?.();

  const localSignal = controller.signal;
  const remaining = (capMs) => {
    const left = expiresAt - Date.now();
    if (localSignal.aborted || left <= 0) {
      if (!localSignal.aborted) controller.abort(timeoutError());
      const reason = localSignal.reason;
      throw reason instanceof Error ? reason : timeoutError();
    }
    return Math.max(1, Math.min(capMs, left));
  };

  const windows = selectWindows(clipSeconds);
  let cursor = 0;

  const worker = async () => {
    while (cursor < clips.length) {
      if (localSignal.aborted) {
        const reason = localSignal.reason;
        throw reason instanceof Error ? reason : timeoutError();
      }
      const index = cursor;
      cursor += 1;
      const found = [];
      let lastError = '';
      for (const offset of windows) {
        if (localSignal.aborted) {
          const reason = localSignal.reason;
          throw reason instanceof Error ? reason : timeoutError();
        }
        const raw = `${workDir}/ncm-${index}-${offset}.raw`;
        try {
          const pcm = await _toPcm(ffmpeg, clips[index], raw, offset, {
            timeoutMs: remaining(30_000),
            signal: localSignal,
          });
          // 片段比窗口短（例如只剩最后几秒）时就没有意义了
          if (pcm.length < SAMPLE_RATE) continue;
          const fp = _generateFp ? await _generateFp(pcm) : await loadAfp().GenerateFP(pcm);
          const json = await _query(fp, {
            timeoutMs: remaining(15_000),
            signal: localSignal,
          });
          found.push(...parseNeteasePayload(json));
        } catch (e) {
          if (localSignal.aborted) {
            const reason = localSignal.reason;
            throw reason instanceof Error ? reason : e;
          }
          lastError = String(e?.message ?? e);
        }
      }
      // 不同窗口常常指向同一首，按保守 歌名+歌手 键去重，保留先出现的
      const seen = new Set();
      const songs = [];
      for (const song of found) {
        const key = songKey(song);
        if (seen.has(key)) continue;
        seen.add(key);
        songs.push(song);
        if (songs.length >= 3) break;
      }
      if (songs.length) results.push({ index, songs });
      tried.push({ index, ok: songs.length > 0, ...(songs.length ? {} : { error: lastError }) });
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, clips.length) }, worker));
    if (localSignal.aborted) {
      const reason = localSignal.reason;
      throw reason instanceof Error ? reason : timeoutError();
    }
    log(`网易云识别 ${clips.length} 段，用时 ${Date.now() - started}ms`);
    return {
      results: results.sort((a, b) => a.index - b.index),
      tried: tried.sort((a, b) => a.index - b.index),
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}
