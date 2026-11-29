// ai-gw · tests/lock.test.mjs — one run per browser profile.
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runSuite } from './lib/assert.mjs';
import { acquireLock, releaseLock, inspectLock, lockPath, lockKey } from '../lib/lock.mjs';

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'ai-gw-lock-'));
  return { lockDir: join(dir, 'locks'), stateDir: join(dir, 'state') };
}

await runSuite('lock', async (t) => {
  const { lockDir, stateDir } = fresh();

  t.ok(lockKey(stateDir).length === 16, 'key: 16 hex chars');
  t.eq(lockPath({ lockDir, stateDir }).startsWith(lockDir), true, 'path: inside lock dir');

  const a = acquireLock({ lockDir, stateDir, pid: process.pid, command: 'first' });
  t.ok(a.ok, 'acquire: first wins');
  t.ok(existsSync(a.path), 'acquire: lock file exists');

  // A live holder (real pid) must block; a made-up pid would look dead and be
  // reclaimed, which is the behaviour tested separately below.
  const b = acquireLock({ lockDir, stateDir, pid: process.pid + 1 });
  t.ok(!b.ok, 'busy: second run refused');
  t.eq(b.status, 'F-BUSY', 'busy: status is F-BUSY');
  t.eq(b.holder.pid, process.pid, 'busy: holder pid reported');

  const inspected = inspectLock({ lockDir, stateDir });
  t.ok(inspected.held, 'inspect: held');
  t.eq(inspected.holder.command, 'first', 'inspect: holder command');

  // Wrong owner cannot release someone else's lock.
  const wrong = releaseLock({ path: a.path, pid: 99999 });
  t.ok(!wrong.released, 'release: non-owner refused');
  t.ok(inspectLock({ lockDir, stateDir }).held, 'release: lock still held');

  const rel = a.release();
  t.ok(rel.released, 'release: owner releases');
  t.ok(!inspectLock({ lockDir, stateDir }).held, 'release: lock gone');

  const c = acquireLock({ lockDir, stateDir, pid: process.pid });
  t.ok(c.ok, 'acquire: re-acquire after release');
  c.release();

  // A lock whose owner process is gone is stale and must be reclaimed: a
  // crashed gateway cannot be allowed to block the profile forever.
  const deadPath = lockPath({ lockDir, stateDir });
  writeFileSync(deadPath, JSON.stringify({ pid: 999999, started_at: new Date().toISOString(), expires_at: Date.now() + 600000 }));
  const stale = acquireLock({ lockDir, stateDir, pid: 33333 });
  t.ok(stale.ok, 'stale: dead pid reclaimed');
  t.eq(JSON.parse(readFileSync(deadPath, 'utf8')).pid, 33333, 'stale: new owner recorded');
  stale.release();

  // TTL expiry
  writeFileSync(deadPath, JSON.stringify({ pid: process.pid, started_at: new Date(Date.now() - 7200000).toISOString(), expires_at: Date.now() - 1000 }));
  const expired = acquireLock({ lockDir, stateDir, pid: 44444, ttlMs: 60000 });
  t.ok(expired.ok, 'stale: expired ttl reclaimed');
  expired.release();

  // A half-written lock (crash between O_EXCL and write) is reclaimed only
  // after a grace period, so a live creator is never robbed.
  writeFileSync(deadPath, '');
  const young = acquireLock({ lockDir, stateDir, pid: 55555 });
  t.ok(!young.ok, 'malformed: young empty lock is respected');
  const old = new Date(Date.now() - 60000);
  writeFileSync(deadPath, '');
  const { utimesSync } = await import('node:fs');
  utimesSync(deadPath, old, old);
  const reclaimed = acquireLock({ lockDir, stateDir, pid: 66666 });
  t.ok(reclaimed.ok, 'malformed: old empty lock reclaimed');
  reclaimed.release();

  // Different state dirs do not block each other (two profiles, two gateways).
  const other = acquireLock({ lockDir, stateDir: stateDir + '-b', pid: 77777 });
  const main = acquireLock({ lockDir, stateDir, pid: 88888 });
  t.ok(other.ok && main.ok, 'isolation: different state dirs are independent locks');
  other.release();
  main.release();

  rmSync(lockDir, { recursive: true, force: true });
});
