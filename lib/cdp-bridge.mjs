// ai-gw · lib/cdp-bridge.mjs
//
// Transport to the Pickle Ultra CDP daemon, matching its socket protocol
// exactly (read-only against pickle-ultra/bin/cdp-daemon.mjs and
// bin/cdp-client.mjs on 2026-11-29):
//
//   socket : <state-dir>/cdp-daemon.sock          (PICKLE_ULTRA_STATE_DIR)
//   send   : {"type":"run","script":"..."}\n
//   recv   : {"type":"out"|"err","text":"..."}\n ... {"type":"done","code":0}\n
//   also   : {"type":"status"}\n  →  out(status JSON) + done(0)
//
// Deliberate non-features:
//   * It never starts the daemon. cdp-client.mjs auto-starts one, which spawns
//     Chrome; a gateway that can silently launch a browser is a gateway that
//     can hit the container's RLIMIT_NPROC=256 ceiling on its own. Chromium and
//     its daemon are a supervised service here (see README), and a down service
//     is reported as F-NET/daemon_down instead of being fixed behind the
//     operator's back.
//   * It never writes into the state directory.

import { connect } from 'node:net';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ContractError, STATUS } from './contract.mjs';

export const PROTOCOL = 'pickle-ultra-cdp-daemon/ndjson-v1';

export function socketPath(stateDir) {
  return join(String(stateDir), 'cdp-daemon.sock');
}

export function inspectSocket(stateDir) {
  const path = socketPath(stateDir);
  let exists = false;
  let isSocket = false;
  try {
    const st = statSync(path);
    exists = true;
    isSocket = st.isSocket();
  } catch {
    exists = false;
  }
  return { path, exists, isSocket };
}

function connectOnce(path, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const sock = connect(path);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      reject(Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' }));
    }, Math.max(100, timeoutMs));
    timer.unref?.();
    sock.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(sock);
    });
    sock.once('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
  });
}

export class CdpBridge {
  constructor({ stateDir, connectTimeoutMs = 3000, defaultTimeoutMs = 120000, log = () => {} } = {}) {
    if (!stateDir) throw new Error('CdpBridge: stateDir is required');
    this.stateDir = stateDir;
    this.socket = socketPath(stateDir);
    this.connectTimeoutMs = connectTimeoutMs;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.log = log;
  }

  async connect() {
    try {
      return await connectOnce(this.socket, this.connectTimeoutMs);
    } catch (e) {
      const code = String((e && e.code) || e);
      throw new ContractError(STATUS.NET, 'daemon_down', {
        socket: this.socket,
        code,
        hint: 'start the Pickle Ultra CDP daemon for this state dir (pickle-ultra/bin/cdp-client.mjs --status) — ai-gw never launches Chrome itself',
      });
    }
  }

  // One request/response turn. `script` is a full daemon script body.
  async request(msg, { timeoutMs } = {}) {
    const budget = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.defaultTimeoutMs;
    const started = Date.now();
    let sock;
    try {
      sock = await this.connect();
    } catch (e) {
      throw e; // ContractError(F-NET, daemon_down)
    }

    return new Promise((resolve, reject) => {
      let buf = '';
      let stdout = '';
      let stderr = '';
      let settled = false;
      let sent = false;

      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { sock.end(); } catch {}
        fn(value);
      };

      const timer = setTimeout(() => {
        try { sock.destroy(); } catch {}
        finish(reject, new ContractError(STATUS.TIMEOUT, 'bridge_timeout', {
          timeout_ms: budget,
          elapsed_ms: Date.now() - started,
          // The daemon runs the script in its own process: a client-side timeout
          // does not prove the page action did not happen.
          outcome: 'unknown',
          stdout_tail: stdout.slice(-400),
        }));
      }, budget);
      timer.unref?.();

      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          let m;
          try { m = JSON.parse(line); } catch { continue; }
          if (m.type === 'out') stdout += String(m.text ?? '');
          else if (m.type === 'err') stderr += String(m.text ?? '');
          else if (m.type === 'done') {
            finish(resolve, {
              code: Number(m.code || 0),
              stdout,
              stderr,
              ms: Date.now() - started,
              socket: this.socket,
            });
          }
        }
      });

      sock.on('error', (e) => {
        if (sent && !settled) {
          finish(reject, new ContractError(STATUS.NET, 'connection_lost', {
            outcome: 'unknown',
            code: String((e && e.code) || e),
            stdout_tail: stdout.slice(-400),
          }));
          return;
        }
        finish(reject, new ContractError(STATUS.NET, 'daemon_down', {
          socket: this.socket,
          code: String((e && e.code) || e),
        }));
      });

      sock.on('close', () => {
        if (settled) return;
        finish(reject, new ContractError(STATUS.NET, 'connection_lost', {
          outcome: sent ? 'unknown' : 'not_delivered',
          stdout_tail: stdout.slice(-400),
        }));
      });

      const payload = JSON.stringify(msg) + '\n';
      sent = true;
      sock.write(payload, (err) => {
        if (err) {
          finish(reject, new ContractError(STATUS.NET, 'write_failed', {
            outcome: 'not_delivered',
            code: String((err && err.code) || err),
          }));
        }
      });
    });
  }

  // Run a daemon script. Returns {code, stdout, stderr, ms}.
  async run(script, opts = {}) {
    return this.request({ type: 'run', script: String(script) }, opts);
  }

  // Daemon health, parsed from the daemon's own status line.
  async status({ timeoutMs = 5000 } = {}) {
    const res = await this.request({ type: 'status' }, { timeoutMs });
    const line = res.stdout.split('\n').map((s) => s.trim()).filter(Boolean).pop() || '';
    let parsed = null;
    try { parsed = JSON.parse(line); } catch { parsed = null; }
    return {
      ...res,
      raw: line,
      parsed,
      up: !!(parsed && parsed.daemon === 'up'),
      chrome: parsed ? parsed.chrome : 'unknown',
    };
  }
}

// The gateway embeds the daemon's `taskSpace` / `acquirePage` surface. This
// helper builds the wrapper once so every phase has identical error plumbing:
// page-side failures arrive as {__error, __stack} and are mapped to F-JS with
// the phase name, instead of being lost in stderr.
export function buildScript({ space, pageLabel, body, keep = false }) {
  const S = JSON.stringify(String(space));
  const L = JSON.stringify(String(pageLabel));
  return `
const __aiGwEmit = (o) => console.log('@@AI-GW@@' + JSON.stringify(o));
let __aiGwSpace = null, __aiGwPage = null;
try {
  __aiGwSpace = await taskSpace(${S});
  __aiGwPage = await __aiGwSpace.acquirePage(${L});
  const __page = __aiGwPage;
${body}
} catch (e) {
  __aiGwEmit({ __error: String((e && e.stack) || e).slice(0, 1200) });
} finally {
  if (__aiGwSpace) {
    try { await __aiGwSpace.finish({ keep: ${keep ? '(__aiGwPage ? [__aiGwPage] : [])' : '[]'} }); } catch (e) {}
  }
}
`;
}

export const MARK = '@@AI-GW@@';

export function parseMarked(stdout) {
  const lines = String(stdout || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const at = line.indexOf(MARK);
    if (at < 0) continue;
    try {
      return JSON.parse(line.slice(at + MARK.length));
    } catch {
      continue;
    }
  }
  return null;
}
