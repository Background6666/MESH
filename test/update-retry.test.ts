import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeUpdateStatus } from '../src/self-update-helper.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-status-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'status.json');
  writeFileSync(file, '{"step":1}');
  const step = (path: string) => JSON.parse(readFileSync(path, 'utf8')).step;
  return { dir, file, step };
}

test('Windows transient sharing failures retry only the atomic status rename', t => {
  const { dir, file, step } = fixture(t);
  const locks = ['EPERM', 'EACCES', 'EBUSY'];
  let calls = 0;
  writeUpdateStatus(file, { step: 2 }, (temp, dest) => {
    assert.equal(dest, file);
    assert.equal(step(file), 1);
    assert.equal(step(temp), 2);
    const code = locks[calls++];
    if (code) throw Object.assign(new Error('locked'), { code });
    renameSync(temp, dest);
  }, 'win32');
  assert.equal(calls, 4);
  assert.equal(step(file), 2);
  assert.deepEqual(readdirSync(dir), ['status.json']);
});

test('a permanent lock rethrows after bounded retries and leaves the previous status intact', t => {
  const { dir, file, step } = fixture(t);
  let tries = 0;
  const failure = Object.assign(new Error('locked'), { code: 'EPERM' });
  assert.throws(() => writeUpdateStatus(file, { step: 2 }, () => { tries++; throw failure; }, 'win32'), e => e === failure);
  assert.ok(tries > 1 && tries <= 7);
  assert.equal(step(file), 1);
  assert.deepEqual(readdirSync(dir), ['status.json']);
});

test('unrelated IO errors and non-Windows permission errors are never retried', t => {
  const { dir, file, step } = fixture(t);
  for (const [platform, code] of [['win32', 'ENOSPC'], ['linux', 'EPERM']] as const) {
    const failure = Object.assign(new Error('non-transient'), { code });
    let tries = 0;
    assert.throws(() => writeUpdateStatus(file, { step: 2 }, () => { tries++; throw failure; }, platform), e => e === failure);
    assert.equal(tries, 1);
    assert.equal(step(file), 1);
    assert.deepEqual(readdirSync(dir), ['status.json']);
  }
});
