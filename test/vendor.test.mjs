import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ensureVendor, vendorDir } from '../src/pipeline/vendor.js';

test('vendorDir respects DSH_SONGID_VENDOR from passed env', () => {
  const custom = path.join(os.tmpdir(), 'custom-songid-vendor');
  assert.equal(vendorDir({ DSH_SONGID_VENDOR: custom }), custom);
});

test('ensureVendor deduplicates concurrent installs for the same directory and propagates env', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'songid-vendor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { DSH_SONGID_VENDOR: dir };

  let installed = false;
  let pipCalls = 0;
  let releaseInstall;
  const installGate = new Promise((resolve) => { releaseInstall = resolve; });

  const _run = async (bin, args, options) => {
    if (args.includes('import shazamio')) {
      assert.equal(options.env.PYTHONPATH, dir);
      return { stdout: '', stderr: '', code: installed ? 0 : 1 };
    }
    if (args.includes('pip')) {
      pipCalls += 1;
      assert.ok(args.includes(dir));
      await installGate;
      installed = true;
      return { stdout: '', stderr: '', code: 0 };
    }
    throw new Error(`unexpected command: ${args.join(' ')}`);
  };

  const first = ensureVendor({ python: 'mock-python', env, _run });
  const second = ensureVendor({ python: 'mock-python', env, _run });
  // 等待第一个进入 pip
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(pipCalls, 1);
  releaseInstall();

  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(pipCalls, 1);
  assert.equal(r1.dir, dir);
  assert.equal(r2.dir, dir);
  assert.equal(r1.installed, true);
  assert.equal(r2.installed, true);
});
