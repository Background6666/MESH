import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const buildDir = mkdtempSync(join(tmpdir(), 'mesh-verify-mobile-'));

function run(args, timeout) {
  return execFileSync(process.execPath, args, {
    cwd: root, windowsHide: true, stdio: 'pipe', encoding: 'utf8', timeout,
  });
}

try {
  run(['mobile-ios/build.mjs', '--out-dir', buildDir], 60_000);
  const index = readFileSync(join(buildDir, 'index.html'), 'utf8');
  assert.match(index, /<script src="\/native-entry\.js" type="module"><\/script>/);
  assert.match(index, /Content-Security-Policy/);
  const assets = [...index.matchAll(/(?:href|src)="\/([^"]+)"/g)].map(match => match[1]);
  assert.ok(assets.length > 1, 'Expected bundled app assets');
  for (const asset of new Set([...assets, 'mobile.js'])) {
    assert.ok(statSync(join(buildDir, asset)).size > 0, 'Missing or empty app asset: ' + asset);
  }
  for (const script of ['native-entry.js', 'mobile.js']) {
    run(['--check', join(buildDir, script)], 15_000);
  }
  console.log('PASS iPhone app assets: bundled entry and every referenced resource.');

  const relay = run(['--test', '--test-reporter=tap', 'remote-relay/smoke.test.mjs'], 90_000);
  assert.match(relay, /^# pass [1-9]\d*$/m, relay);
  for (const count of ['fail', 'cancelled', 'skipped', 'todo']) {
    assert.match(relay, new RegExp('^# ' + count + ' 0$', 'm'), relay);
  }
  console.log('PASS local encrypted relay, reconnection, deduplication and simulated Apple push.');

  const browser = run(['test/smoke-real.mjs', '--mobile-only'], 180_000);
  assert.match(browser, /^PASS mobile UI regression with no cloud model calls\.$/m, browser);
  process.stdout.write(browser);
} catch (error) {
  if (error.stdout) process.stderr.write(error.stdout);
  if (error.stderr) process.stderr.write(error.stderr);
  throw error;
} finally {
  rmSync(buildDir, { recursive: true, force: true });
}
