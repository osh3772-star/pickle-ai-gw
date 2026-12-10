// ai-gw · tests/lib/harness.mjs — mock daemon process + CLI runner for tests.
import { spawn, execFile } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { connect } from 'node:net';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

export const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(TESTS_DIR, '..', '..');
export const BIN = join(ROOT, 'bin', 'ai-gw.mjs');
export const MOCK = join(ROOT, 'tests', 'mock-daemon.mjs');

// Fast timings for tests. Every one of these is a real adapter knob, not a test
// hook — the point is that the knobs are honoured.
export const FAST_ENV = {
  AI_GW_POLL_MS: '25',
  AI_GW_STABLE_MS: '60',
  AI_GW_APP_SETTLE_MS: '0',
  AI_GW_APP_WAIT_MS: '2500',
  AI_GW_MENU_MS: '400',
  AI_GW_SEND_MS: '2000',
  AI_GW_MODE_ATTEMPTS: '2',
  AI_GW_CHUNK: '200',
  AI_GW_STRICT_VERSION: '1',
  AI_GW_CHAT_STEP_MS: '10',
  // 26차: the pill wait is patience for a real browser; tests keep it short and
  // pin what they care about with `pillLagMs` in the scenario.
  AI_GW_PILL_MS: '600',
  AI_GW_PILL_RETRY_MS: '150',
  AI_GW_PILL_SETTLE_MS: '200',
  AI_GW_PILL_LATE_MS: '600',
};

export function tempDir(prefix = 'ai-gw-test-') {
  return mkdirSyncSafe(prefix);
}

let counter = 0;
function mkdirSyncSafe(prefix) {
  const dir = join(tmpdir(), `${prefix}${process.pid}-${Date.now()}-${counter++}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function writeScenario(stateDir, scenario) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(stateDir, '.mock-scenario.json'), JSON.stringify(scenario, null, 2));
}

function waitForSocket(path, timeoutMs = 5000) {
  const started = Date.now();
  return new Promise((resolveP, reject) => {
    const attempt = () => {
      const sock = connect(path);
      sock.once('connect', () => { sock.destroy(); resolveP(true); });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() - started > timeoutMs) reject(new Error('mock daemon did not open ' + path));
        else setTimeout(attempt, 40);
      });
    };
    attempt();
  });
}

export async function startMock({ stateDir, scenario = {} }) {
  writeScenario(stateDir, scenario);
  const proc = spawn(process.execPath, [MOCK, stateDir], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  let log = '';
  proc.stdout.on('data', (d) => { log += d.toString(); });
  proc.stderr.on('data', (d) => { log += d.toString(); });
  await waitForSocket(join(stateDir, 'cdp-daemon.sock'));
  return {
    proc,
    stateDir,
    log: () => log,
    stop() {
      try { proc.kill('SIGKILL'); } catch {}
    },
  };
}

export function runCli(args, { stateDir, lockDir, env = {}, timeout = 60000, outDir } = {}) {
  const fullEnv = { ...process.env, ...FAST_ENV, ...env };
  // Every run gets its own vault unless the caller names one. The vault is a
  // cache now (`--reuse`), and a shared cache would let one case answer another
  // case's question — the test would pass for the wrong reason.
  if (!fullEnv.AI_GW_OUT_DIR) fullEnv.AI_GW_OUT_DIR = outDir || mkdirSyncSafe('ai-gw-test-out-');
  if (stateDir) fullEnv.AI_GW_STATE_DIR = stateDir;
  if (lockDir) fullEnv.AI_GW_LOCK_DIR = lockDir;
  return new Promise((resolveP) => {
    execFile(process.execPath, [BIN, ...args], { env: fullEnv, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolveP({
        code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        err,
      });
    });
  });
}

export function verdict(stdout) {
  const line = String(stdout || '').split('\n').filter((l) => l.startsWith('status=')).pop() || '';
  const out = {};
  for (const m of line.matchAll(/(\w+)=("(?:[^"\\]|\\.)*"|\S+)/g)) {
    let v = m[2];
    if (v.startsWith('"')) {
      try { v = JSON.parse(v); } catch {}
    }
    out[m[1]] = v;
  }
  return out;
}

export function readIf(path) {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
}

export function cleanup(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

export function exists(path) {
  return existsSync(path);
}
