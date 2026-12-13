import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renamePortableDirectory, waitForProcessExit } from '../scripts/binary-smoke-support.mjs';

function error(code) { return Object.assign(new Error(code), { code }); }

// These are lifecycle/OS-error fixtures, not substitutes for the actual SEA smoke.
test('binary smoke waits for the captured PID with signal zero, without terminating anything', async () => {
  let clock = 0, probes = 0;
  await waitForProcessExit(123456789, {
    probe(pid, signal) {
      assert.equal(pid, 123456789); assert.equal(signal, 0);
      if (++probes === 3) throw error('ESRCH');
    },
    now: () => clock,
    sleep: async milliseconds => { clock += milliseconds; },
  });
  assert.equal(probes, 3); assert.equal(clock, 50);
});

test('binary smoke rejects a still-live child at the absolute exit deadline', async () => {
  let clock = 0, probes = 0;
  await assert.rejects(waitForProcessExit(123456789, {
    timeoutMs: 40,
    probe: () => { probes++; },
    now: () => clock,
    sleep: async milliseconds => { clock += milliseconds; },
  }), /did not exit within 40ms/);
  assert.equal(clock, 40); assert.equal(probes, 3);
});

test('binary smoke never mistakes access errors for process exit or probes its own PID', async () => {
  const denied = error('EPERM');
  await assert.rejects(waitForProcessExit(123456789, { probe: () => { throw denied; } }), value => value === denied);
  for (const pid of [0, -1, process.pid]) {
    await assert.rejects(waitForProcessExit(pid, { probe: () => assert.fail('must not probe unsafe PID') }), /owned child PID/);
  }
});

test('portable directory move retries only transient Windows sharing errors and preserves all bytes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dynamicx-smoke-move-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const before = join(root, 'before'), after = join(root, 'after');
  await mkdir(before); await writeFile(join(before, 'evidence.json'), 'original evidence');
  let attempts = 0;
  const delays = [];
  await renamePortableDirectory(before, after, {
    platform: 'win32',
    renameDirectory: async (from, to) => {
      assert.equal(from, before); assert.equal(to, after);
      if (++attempts <= 2) {
        assert.equal(await readFile(join(before, 'evidence.json'), 'utf8'), 'original evidence');
        throw error(attempts === 1 ? 'EPERM' : 'EBUSY');
      }
      await rename(from, to);
    },
    sleep: async milliseconds => { delays.push(milliseconds); },
  });
  assert.equal(attempts, 3); assert.deepEqual(delays, [50, 100]);
  assert.equal(await readFile(join(after, 'evidence.json'), 'utf8'), 'original evidence');
  assert.deepEqual(await readdir(root), ['after']);
});

test('persistent Windows move errors stay failures after a bounded retry budget', async () => {
  const denied = error('EPERM');
  let attempts = 0, sleeps = 0;
  await assert.rejects(renamePortableDirectory('before', 'after', {
    platform: 'win32', maxRetries: 2,
    renameDirectory: async () => { attempts++; throw denied; },
    sleep: async () => { sleeps++; },
  }), value => value === denied);
  assert.equal(attempts, 3); assert.equal(sleeps, 2);
});

test('non-sharing failures and non-Windows move failures are never retried', async () => {
  for (const [platform, code] of [['win32', 'ENOENT'], ['win32', 'EEXIST'], ['linux', 'EPERM'], ['darwin', 'EBUSY']]) {
    const failure = error(code);
    let attempts = 0;
    await assert.rejects(renamePortableDirectory('before', 'after', {
      platform,
      renameDirectory: async () => { attempts++; throw failure; },
      sleep: async () => assert.fail('must not retry'),
    }), value => value === failure);
    assert.equal(attempts, 1);
  }
});
