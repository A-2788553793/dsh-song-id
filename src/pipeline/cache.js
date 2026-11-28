/**
 * pipeline/cache.js — 记住认出来的结果。
 *
 * 同一个视频问第二遍，不该再下一次音频、再调一次 Shazam。
 * 缓存放 $DSH_HOME/storages/song-id/cache.json：跨会话共享，跟着 DSH 数据走。
 *
 * 读坏了就当没有（宁可贵一次，也不要因为缓存文件手抖就让工具不能使）。
 */

import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 500;

export function cacheFile(env = process.env) {
  const home = env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'storages', 'song-id', 'cache.json');
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTimestamp(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function readAll(file, now) {
  // 无原型 record 也允许 __proto__ / constructor 等普通缓存键。
  const store = { version: 1, entries: Object.create(null) };
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(data) || !isRecord(data.entries) || !isTimestamp(now)) return store;
    for (const [key, entry] of Object.entries(data.entries)) {
      if (!isRecord(entry) || !Object.hasOwn(entry, 'value') || !isTimestamp(entry.at)) continue;
      // 未来时间不可信；只保留 TTL 内的有效条目，避免坏数据进入淘汰排序。
      if (entry.at > now || now - entry.at > TTL_MS) continue;
      store.entries[key] = { at: entry.at, value: entry.value };
    }
  } catch { /* 空、坏、没有 —— 都当空库 */ }
  return store;
}

export function get(key, { file = cacheFile(), now = Date.now() } = {}) {
  const store = readAll(file, now);
  return store.entries[key]?.value ?? null;
}

export function put(key, value, { file = cacheFile(), now = Date.now() } = {}) {
  let temporaryFile;
  try {
    if (!isTimestamp(now)) return;
    const store = readAll(file, now);
    store.entries[key] = { at: now, value };

    // 超出上限时丢最旧的，别让这个文件无限长。整个读改写都不影响识曲结果。
    const keys = Object.keys(store.entries);
    if (keys.length > MAX_ENTRIES) {
      keys
        .sort((a, b) => store.entries[a].at - store.entries[b].at)
        .slice(0, keys.length - MAX_ENTRIES)
        .forEach((k) => delete store.entries[k]);
    }

    const serialized = `${JSON.stringify(store, null, 2)}\n`;
    const directory = path.dirname(file);
    mkdirSync(directory, { recursive: true });
    temporaryFile = path.join(directory, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`);
    writeFileSync(temporaryFile, serialized, { encoding: 'utf8', flag: 'wx' });
    renameSync(temporaryFile, file);
  } catch { /* 写不进去就算了，缓存不是关键路径 */ }
  finally {
    if (temporaryFile) {
      try { unlinkSync(temporaryFile); } catch { /* 已重命名或无法清理 */ }
    }
  }
}
