import { rename } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

export async function waitForProcessExit(pid, {
  timeoutMs = 5000,
  probe = process.kill.bind(process),
  now = Date.now,
  sleep = delay,
} = {}) {
  if (pid == null) return;
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid)
    throw new Error('Expected the owned child PID, not the smoke runner');
  const deadline = now() + timeoutMs;
  for (;;) {
    try { probe(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') return; throw error; }
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error(`Owned binary process ${pid} did not exit within ${timeoutMs}ms`);
    await sleep(Math.min(25, remaining));
  }
}

export async function renamePortableDirectory(from, to, {
  platform = process.platform,
  maxRetries = 20,
  renameDirectory = rename,
  sleep = delay,
} = {}) {
  for (let attempt = 0; ; attempt++) {
    try { await renameDirectory(from, to); return; }
    catch (error) {
      // Windows scanners can briefly retain executable/directory handles even
      // after the owned child exits. Never delete either directory to force a move.
      if (platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= maxRetries)
        throw error;
      await sleep(Math.min(250, 50 * (attempt + 1)));
    }
  }
}
