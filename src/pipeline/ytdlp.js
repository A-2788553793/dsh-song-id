/**
 * pipeline/ytdlp.js — 找 yt-dlp、跑子进程。
 *
 * 两条红线（照着 dsh-video-storyboard 踩过的坑写的）：
 *  1. **argv 数组，永远不过 shell** —— 链接里一个 `&` 就能变成命令拼接。
 *  2. 找不到就算找不到，不要假装有：抛带安装指引的错，让用户自己决定装不装。
 */

import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

export const COOKIES_ENV = 'DSH_VIDEO_COOKIES';

const IS_WIN = process.platform === 'win32';
const EXE = IS_WIN ? '.exe' : '';

/** 候选路径，按可信度排序。只用于探测，不保证都存在。 */
export function ytdlpCandidates(env = process.env) {
  const out = [];
  if (env.DSH_YTDLP_PATH) out.push(env.DSH_YTDLP_PATH);

  const pathVar = env.PATH || env.Path || '';
  for (const dir of pathVar.split(path.delimiter)) {
    if (dir) out.push(path.join(dir, `yt-dlp${EXE}`));
  }

  // pip install --user 的落地位置：%APPDATA%\Python\Python3xx\Scripts
  if (env.APPDATA) {
    const root = path.join(env.APPDATA, 'Python');
    try {
      for (const d of readdirSync(root)) out.push(path.join(root, d, 'Scripts', `yt-dlp${EXE}`));
    } catch { /* 没有就算了 */ }
  }
  if (env.LOCALAPPDATA) {
    out.push(path.join(env.LOCALAPPDATA, 'Programs', 'Python', 'Scripts', `yt-dlp${EXE}`));
  }
  return [...new Set(out)];
}

export function findYtdlp(env = process.env) {
  for (const candidate of ytdlpCandidates(env)) {
    try {
      if (candidate && existsSync(candidate)) return candidate;
    } catch { /* 无权限的目录跳过 */ }
  }
  return null;
}

export function requireYtdlp(env = process.env) {
  const bin = findYtdlp(env);
  if (bin) return bin;
  throw new Error(
    '没找到 yt-dlp，拿不到视频音频。装一个：\n'
    + '  pip install -U yt-dlp\n'
    + '或从 https://github.com/yt-dlp/yt-dlp/releases 下载 exe 放进 PATH，\n'
    + '再用环境变量 DSH_YTDLP_PATH 指给我也行。',
  );
}

export function findFfmpeg(env = process.env) {
  if (env.DSH_FFMPEG_PATH) {
    try {
      if (existsSync(env.DSH_FFMPEG_PATH)) return env.DSH_FFMPEG_PATH;
    } catch { /* ignore */ }
  }
  const name = `ffmpeg${EXE}`;
  const pathVar = env.PATH || env.Path || '';
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      if (existsSync(candidate)) return candidate;
    } catch { /* ignore */ }
  }
  return null;
}

export function requireFfmpeg(env = process.env) {
  const bin = findFfmpeg(env);
  if (bin) return bin;
  throw new Error('没找到 ffmpeg（切片段要用）。装一个并放进 PATH，或用 DSH_FFMPEG_PATH 指定。');
}

// Each stream retains at most 8 MiB, not 8 million UTF-16 code units.
function outputCollector() {
  const limit = 8 * 1024 * 1024;
  const decoder = new StringDecoder('utf8');
  let bytes = 0;
  let textBytes = 0;
  let text = '';
  let truncated = false;
  const append = (part) => {
    const size = Buffer.byteLength(part);
    if (size <= limit - textBytes) {
      text += part;
      textBytes += size;
    } else {
      truncated = true;
      // Invalid UTF-8 can expand into replacement characters; cap that too.
      const clipped = new StringDecoder('utf8').write(Buffer.from(part).subarray(0, limit - textBytes));
      text += clipped;
      textBytes += Buffer.byteLength(clipped);
    }
  };
  return {
    write(chunk) {
      const take = Math.min(chunk.length, limit - bytes);
      if (take < chunk.length) truncated = true;
      if (take <= 0) return; // Keep draining the pipe, but retain nothing more.
      bytes += take;
      append(decoder.write(chunk.subarray(0, take)));
    },
    finish(markerNeeded = false) {
      // At the byte cap, drop a partial final character rather than adding U+FFFD.
      if (bytes < limit) append(decoder.end());
      else if (textBytes < bytes) truncated = true;
      if (truncated || markerNeeded) {
        const marker = '\n[output truncated at 8 MiB]\n';
        const available = limit - Buffer.byteLength(marker);
        if (textBytes > available) truncated = true;
        const prefix = new StringDecoder('utf8').write(
          Buffer.from(text).subarray(0, available));
        return prefix + marker;
      }
      return text;
    },
    get truncated() { return truncated; },
  };
}

/**
 * 跑一个子进程，收集 stdout/stderr；超时后先清理进程树再拒绝。
 * Truncation is marked in-band and turns an otherwise successful code into 1.
 * @returns {Promise<{stdout:string, stderr:string, code:number, signal?:string, exitCode?:number|null, stdoutTruncated?:boolean, stderrTruncated?:boolean}>}
 */
export function runProcess(bin, args, { timeoutMs = 120_000, env = process.env, cwd, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const reason = signal.reason;
      reject(reason instanceof Error ? reason : new Error(String(reason || '操作已取消。')));
      return;
    }
    let child;
    try {
      // POSIX owns a separate process group; Windows uses taskkill /T instead.
      child = spawn(bin, args, { windowsHide: true, shell: false, detached: !IS_WIN, env, cwd });
    } catch (e) {
      reject(new Error(`起不来 ${bin}: ${e?.message ?? e}`));
      return;
    }
    const stdout = outputCollector();
    const stderr = outputCollector();
    let settled = false;
    let closed = false;
    let startError;
    let timeoutError;
    let cleanupDone = false;
    let cleanupExpired = false;
    let cleanupTimer;
    let escalationTimer;
    let killer;
    const diagnostics = [];
    let onAbort;
    const finish = (code, exitSignal) => {
      if (settled || (timeoutError && ((!closed && !cleanupExpired) || !cleanupDone))) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(cleanupTimer);
      clearTimeout(escalationTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (timeoutError) {
        timeoutError.message += `\n进程树清理：${diagnostics.join('; ') || 'close 已确认'}`;
        timeoutError.cleanupDiagnostics = diagnostics;
        reject(timeoutError);
      } else if (startError) {
        reject(startError);
      } else {
        const output = { stdout: stdout.finish(), stderr: stderr.finish(stdout.truncated) };
        const truncated = stdout.truncated || stderr.truncated;
        resolve({ ...output, code: truncated && code === 0 ? 1 : (code ?? 1),
          ...(exitSignal ? { signal: exitSignal } : {}),
          ...(truncated ? { exitCode: code, stdoutTruncated: stdout.truncated, stderrTruncated: stderr.truncated } : {}) });
      }
    };
    const killGroup = (signal) => {
      if (!child.pid) return;
      try { process.kill(-child.pid, signal); }
      catch (e) { if (e.code !== 'ESRCH') diagnostics.push(`${signal}: ${e.message}`); }
    };
    const terminateTree = (error) => {
      if (settled || timeoutError) return;
      timeoutError = error;
      clearTimeout(timer);
      // A bounded cleanup window, not an overall pipeline deadline.
      cleanupTimer = setTimeout(() => {
        diagnostics.push(`5000ms 兜底到期，close=${closed}；进程树退出未获完全确认`);
        try { killer?.kill('SIGKILL'); } catch (e) { diagnostics.push(e.message); }
        try { if (!closed) child.kill('SIGKILL'); } catch (e) { diagnostics.push(e.message); }
        // Descendants may have escaped the group or retained inherited pipes.
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        killer?.unref();
        cleanupDone = true;
        cleanupExpired = true;
        finish();
      }, 5_000);
      if (IS_WIN) {
        try {
          const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
          killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'],
            { windowsHide: true, shell: false, stdio: 'ignore' });
          killer.on('error', (e) => diagnostics.push(`taskkill 启动失败: ${e.message}`));
          killer.on('close', (code, signal) => {
            diagnostics.push(`taskkill code=${code}, signal=${signal || 'none'}`);
            cleanupDone = true;
            if (code !== 0 && !closed) {
              try { child.kill('SIGKILL'); } catch (e) { diagnostics.push(e.message); }
            }
            finish();
          });
        } catch (e) {
          diagnostics.push(`taskkill 启动失败: ${e.message}`);
          cleanupDone = true;
          try { child.kill('SIGKILL'); } catch (error) { diagnostics.push(error.message); }
          finish();
        }
      } else {
        killGroup('SIGTERM');
        // Escalate even if the leader closes first: its children can ignore TERM.
        escalationTimer = setTimeout(() => {
          killGroup('SIGKILL');
          diagnostics.push('POSIX process group: SIGTERM → SIGKILL');
          cleanupDone = true;
          finish();
        }, 250);
      }
    };
    const timer = setTimeout(() => {
      terminateTree(new Error(`${path.basename(bin)} 超过 ${Math.round(timeoutMs / 1000)} 秒没结束（${args.slice(0, 2).join(' ')}…）`));
    }, timeoutMs);
    timer.unref?.();
    if (signal) {
      onAbort = () => {
        const reason = signal.reason;
        terminateTree(reason instanceof Error ? reason : new Error(String(reason || '操作已取消。')));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (chunk) => stdout.write(chunk));
    child.stderr?.on('data', (chunk) => stderr.write(chunk));
    child.on('error', (e) => {
      startError = new Error(`跑 ${path.basename(bin)} 出错：${e?.message ?? e}`);
      // Spawn failure also emits close; don't race stream/process cleanup.
    });
    child.on('close', (code, signal) => {
      closed = true;
      finish(code, signal);
    });
  });
}

/** 把 yt-dlp 的报错压成一句人话。 */
export function explainYtdlpError(stderr) {
  const text = String(stderr || '');
  if (/Sign in to confirm|login required|需要登录|大会员|Premium/i.test(text)) {
    return '这个视频要登录/会员才能拿音频。导出一份 cookies.txt 后用 cookies 参数指给我（或设 DSH_VIDEO_COOKIES）。';
  }
  if (/This video is unavailable|not available|404/i.test(text)) return '视频不可用（可能被删、被锁区或链接错了）。';
  if (/Unsupported URL/i.test(text)) return 'yt-dlp 不认识这个链接。';
  if (/HTTP Error 403/i.test(text)) return '站点拒绝了请求（403），多半需要 cookies。';
  const last = text.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' / ');
  return last ? `yt-dlp 报错：${last}` : 'yt-dlp 跑失败了，没有更多信息。';
}
