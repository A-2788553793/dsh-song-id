import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { findFfmpeg, runProcess } from '../src/pipeline/ytdlp.js';

const LIMIT = 8 * 1024 * 1024;
const IS_WIN = process.platform === 'win32';
const runNode = (source, args = [], options = {}) => runProcess(process.execPath, ['-e', source, ...args], options);

// Every PID below is obtained only from this test's own children, never a scan.
function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}
async function waitUntil(check, timeoutMs = 3_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail('condition not reached before test cleanup deadline');
}
async function cleanupOwnPids(pids) {
  // Kill descendants first so a still-running parent can reap them on POSIX.
  for (const pid of [...pids].reverse()) {
    if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) continue;
    if (IS_WIN) {
      const killer = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
      await new Promise((resolve) => {
        const timer = setTimeout(() => { killer.kill(); resolve(); }, 2_000);
        killer.once('error', () => { clearTimeout(timer); resolve(); });
        killer.once('close', () => { clearTimeout(timer); resolve(); });
      });
    } else {
      try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      await delay(50);
    }
  }
}

test('stdout/stderr, exit code and literal argv preserve the existing API', async () => {
  const literal = 'space & | ; $HOME "quoted" 中文';
  const result = await runNode(
    "process.stdout.write(process.argv[1]); process.stderr.write('diagnostic'); process.exitCode = 7;",
    [literal]);
  assert.deepEqual(result, { stdout: literal, stderr: 'diagnostic', code: 7 });
  assert.equal((await runNode('')).code, 0);
});

test('spawn failure rejects instead of masquerading as a successful exit', async () => {
  await assert.rejects(runProcess(path.join(tmpdir(), 'missing-runProcess-' + process.pid), []), /出错|起不来/);
  await assert.rejects(runProcess('', []), /起不来/);
});

test('StringDecoder preserves UTF-8 split across separate pipe writes', async () => {
  const result = await runNode(
    "const bytes = Buffer.from('A中🎵éZ'); let i = 0; " +
    "function next() { if (i === bytes.length) return; const b = bytes.subarray(i, ++i); " +
    "process.stdout.write(b); process.stderr.write(b); setTimeout(next, 20); } next();");
  assert.equal(result.stdout, 'A中🎵éZ');
  assert.equal(result.stderr, result.stdout);
  assert.equal(result.code, 0);
});

test('each output stream caps retained bytes at 8 MiB without splitting Unicode', async () => {
  const result = await runNode(
    "const limit = 8 * 1024 * 1024; " +
    "process.stdout.write('中'.repeat(Math.ceil((limit + 200000) / 3))); " +
    "process.stderr.write(Buffer.alloc(limit + 200000, 120));");
  assert.equal(result.code, 1);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.stderrTruncated, true);
  const marker = '\n[output truncated at 8 MiB]\n';
  const available = LIMIT - Buffer.byteLength(marker);
  assert.equal(result.stdout, '中'.repeat(Math.floor(available / 3)) + marker);
  assert.ok(Buffer.byteLength(result.stdout) <= LIMIT);
  assert.equal(result.stderr, 'x'.repeat(available) + marker);
  assert.equal(Buffer.byteLength(result.stderr), LIMIT);
});

test('invalid UTF-8 expansion also stays within the output byte cap', async () => {
  const result = await runNode('process.stdout.write(Buffer.alloc(4 * 1024 * 1024, 255));');
  assert.ok(Buffer.byteLength(result.stdout) <= LIMIT);
  assert.equal(result.code, 1);
  assert.equal(result.stdoutTruncated, true);
  assert.match(result.stderr, /output truncated/);
});

test('stdout-only truncation still puts a bounded diagnostic in stderr', async () => {
  const result = await runNode('process.stdout.write(Buffer.alloc(8 * 1024 * 1024 + 1, 120));');
  assert.equal(result.code, 1);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.stderrTruncated, false);
  assert.match(result.stderr, /output truncated/);
  assert.ok(Buffer.byteLength(result.stdout) <= LIMIT);
  assert.ok(Buffer.byteLength(result.stderr) <= LIMIT);
});

test('exact byte cap without discarded data is not marked as truncated', async () => {
  const result = await runNode('process.stdout.write(Buffer.alloc(8 * 1024 * 1024, 120));');
  assert.equal(result.code, 0);
  assert.equal(Buffer.byteLength(result.stdout), LIMIT);
  assert.equal(result.stdoutTruncated, undefined);
  assert.equal(result.stderr, '');
});

test('signal termination never becomes code 0', async () => {
  const result = await runNode("process.kill(process.pid, 'SIGTERM'); setInterval(() => {}, 1000);");
  assert.notEqual(result.code, 0);
  // Windows can report a numeric exit code instead of a POSIX signal.
  if (!IS_WIN) assert.equal(result.signal, 'SIGTERM');
});

test('timeout waits for real parent/child termination before rejecting', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'song-id-process-'));
  const pidFile = path.join(dir, 'pids.json');
  let pids = [];
  // On POSIX the parent ignores TERM, forcing group escalation; the child
  // exits on group TERM and is reaped before the parent receives SIGKILL.
  // Killing only the parent would leave the child alive and fail this test.
  const grandchild = "process.stdout.write('ready'); setInterval(() => {}, 1000);";
  const source = 
    "const {spawn} = require('node:child_process'); const fs = require('node:fs'); " +
    "const child = spawn(process.execPath, ['-e', " + JSON.stringify(grandchild) + "], {stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true}); " +
    "const hold = setInterval(() => {}, 1000); " +
    "process.on('SIGTERM', () => {}); " +
    "child.stdout.once('data', () => { fs.writeFileSync(process.argv[1], JSON.stringify([process.pid, child.pid])); });";
  // Attach a rejection handler immediately while polling the readiness file.
  const outcome = runNode(source, [pidFile], { timeoutMs: 1_500 }).then(
    () => ({ error: null }), (error) => ({ error }));
  try {
    await waitUntil(async () => {
      try { pids = JSON.parse(await readFile(pidFile, 'utf8')); return pids.length === 2; }
      catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return false; throw error; }
    });
    assert.ok(pids.every(alive), 'both test-owned processes are alive before timeout');
    const { error } = await outcome;
    assert.ok(error instanceof Error);
    assert.match(error.message, /没结束/);
    assert.match(error.message, /进程树清理/);
    assert.doesNotMatch(error.message, /兜底到期/, 'ordinary process trees should close without fallback');
    assert.ok(pids.every((pid) => !alive(pid)), 'both processes are gone at rejection, not merely signaled');
  } finally {
    // Recover the PIDs even when an assertion/readiness check failed.
    try { pids = JSON.parse(await readFile(pidFile, 'utf8')); } catch { /* no child ready */ }
    await cleanupOwnPids(pids);
    await outcome;
    await rm(dir, { recursive: true, force: true });
  }
});

test('findFfmpeg prefers explicit DSH_FFMPEG_PATH over PATH', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'song-id-ffmpeg-'));
  try {
    const exeName = IS_WIN ? 'ffmpeg.exe' : 'ffmpeg';
    const pathBin = path.join(dir, exeName);
    const explicitBin = path.join(dir, 'custom-ffmpeg.bin');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(pathBin, 'path');
    await writeFile(explicitBin, 'explicit');
    const resolved = findFfmpeg({ PATH: dir, DSH_FFMPEG_PATH: explicitBin });
    assert.equal(resolved, explicitBin);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('AbortSignal terminates a running process tree and rejects', { timeout: 10_000 }, async () => {
  const controller = new AbortController();
  const pending = runNode('setInterval(() => {}, 1000);', [], { timeoutMs: 30_000, signal: controller.signal });
  setTimeout(() => controller.abort(new Error('cancelled by test')), 150);
  await assert.rejects(pending, /cancelled by test/);
});
