// ai-gw · lib/lock.mjs
//
// One gateway run per browser profile at a time.
//
// Why this exists at all: the browser under the gateway is a single Chrome with
// RLIMIT_NPROC=256. Two gateways driving it at once do not just interleave
// tabs — they each ask for renderers, and the thread ceiling turns a second
// renderer into `pthread_create: EAGAIN`, which takes the daemon (and every
// tab) down. So a second run is refused immediately instead of queueing: the
// caller gets F-BUSY and can retry, and the browser stays up.
//
// The lock is deliberately NOT written inside the browser state directory: that
// directory belongs to the browser (`PICKLE_ULTRA_STATE_DIR`), and the gateway
// must be able to run without creating anything there. The lock key is a hash
// of the state directory, so two gateways pointed at two profiles do not block
// each other.

import { mkdirSync, openSync, writeSync, closeSync, readFileSync, unlinkSync, renameSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_TTL_MS = 15 * 60 * 1000; // a run older than this is presumed dead
export const MALFORMED_GRACE_MS = 3000;       // an empty lock file younger than this is "being written"

export function defaultLockDir(root) {
  return join(root, '.run', 'locks');
}

export function lockKey(stateDir) {
  return createHash('sha256').update(String(stateDir)).digest('hex').slice(0, 16);
}

export function lockPath({ lockDir, stateDir }) {
  return join(lockDir, lockKey(stateDir) + '.lock');
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    // EPERM means the process exists but belongs to someone else: still alive.
    return !!(e && e.code === 'EPERM');
  }
}

function readLock(path) {
  let raw = '';
  let st = null;
  try {
    st = statSync(path);
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    return { exists: false, raw: '', info: null, ageMs: 0 };
  }
  let info = null;
  try { info = JSON.parse(raw); } catch { info = null; }
  return { exists: true, raw, info, ageMs: Date.now() - st.mtimeMs };
}

function staleReason(view, { ttlMs, now }) {
  if (!view.exists) return '';
  if (!view.info || !view.info.pid) {
    // A lock file whose owner never finished writing it. Give it a moment: the
    // winner writes within the same call, so an old empty file is a crash.
    return view.ageMs > MALFORMED_GRACE_MS ? 'malformed' : '';
  }
  if (Number(view.info.expires_at || 0) && Number(view.info.expires_at) < now) return 'expired';
  if (view.ageMs > ttlMs) return 'age';
  if (!pidAlive(view.info.pid)) return 'dead_pid';
  return '';
}

// Non-blocking acquire. Returns { ok:true, path, release } or
// { ok:false, status:'F-BUSY', holder } — never waits, never throws for
// contention.
export function acquireLock({
  lockDir,
  stateDir,
  ttlMs = DEFAULT_TTL_MS,
  pid = process.pid,
  now = Date.now(),
  command = '',
  tries = 3,
} = {}) {
  if (!lockDir || !stateDir) throw new Error('acquireLock: lockDir and stateDir are required');
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const path = lockPath({ lockDir, stateDir });

  for (let i = 0; i < tries; i++) {
    let fd = -1;
    try {
      fd = openSync(path, 'wx', 0o600); // O_CREAT|O_EXCL — atomic winner
      const info = {
        pid,
        host: hostname(),
        started_at: new Date(now).toISOString(),
        expires_at: now + ttlMs,
        state_dir: stateDir,
        command: String(command).slice(0, 200),
      };
      writeSync(fd, JSON.stringify(info));
      closeSync(fd);
      return {
        ok: true,
        path,
        info,
        release() { return releaseLock({ path, pid }); },
      };
    } catch (e) {
      if (fd >= 0) { try { closeSync(fd); } catch {} }
      if (!e || e.code !== 'EEXIST') throw e;
    }

    const view = readLock(path);
    const why = staleReason(view, { ttlMs, now });
    if (why) {
      // Rename first, unlink second: two reclaimers can both see a stale lock,
      // but only one rename succeeds, so nobody deletes a lock that another
      // process has just legitimately created.
      const tomb = path + '.stale-' + pid + '-' + now + '-' + i;
      try {
        renameSync(path, tomb);
        try { unlinkSync(tomb); } catch {}
        continue; // we won the reclaim — try to create the lock again
      } catch {
        continue; // someone else reclaimed/re-created it first; re-evaluate
      }
    }
    const holder = view.info || { raw: view.raw.slice(0, 200) };
    return {
      ok: false,
      status: 'F-BUSY',
      path,
      holder,
      why: why || 'held',
    };
  }
  return { ok: false, status: 'F-BUSY', path, holder: readLock(path).info, why: 'contended' };
}

export function releaseLock({ path, pid = process.pid }) {
  const view = readLock(path);
  if (!view.exists) return { released: false, reason: 'gone' };
  if (view.info && view.info.pid !== pid) return { released: false, reason: 'not_owner' };
  try {
    unlinkSync(path);
    return { released: true };
  } catch (e) {
    return { released: false, reason: String((e && e.code) || e) };
  }
}

export function inspectLock({ lockDir, stateDir, ttlMs = DEFAULT_TTL_MS }) {
  const path = lockPath({ lockDir, stateDir });
  const view = readLock(path);
  if (!view.exists) return { held: false, path };
  const why = staleReason(view, { ttlMs, now: Date.now() });
  return { held: !why, stale: why || null, path, holder: view.info, ageMs: view.ageMs };
}
