// ai-gw · tests/bridge.test.mjs — socket protocol against the mock daemon.
import { join } from 'node:path';
import { runSuite } from './lib/assert.mjs';
import { CdpBridge, buildScript, parseMarked, socketPath, inspectSocket } from '../lib/cdp-bridge.mjs';
import { ContractError } from '../lib/contract.mjs';
import { startMock, tempDir, cleanup } from './lib/harness.mjs';

await runSuite('bridge', async (t) => {
  const dir = tempDir('ai-gw-bridge-');
  const stateDir = join(dir, 'state');
  const mock = await startMock({ stateDir, scenario: {} });
  try {
    const sock = socketPath(stateDir);
    t.eq(inspectSocket(stateDir).isSocket, true, 'socket: mock daemon is listening');

    const bridge = new CdpBridge({ stateDir, connectTimeoutMs: 2000, defaultTimeoutMs: 5000 });

    const r = await bridge.run('console.log("hello-from-script");');
    t.eq(r.code, 0, 'run: done code 0');
    t.contains(r.stdout, 'hello-from-script', 'run: stdout streamed back');

    const marked = await bridge.run(buildScript({
      space: 'probe-space',
      pageLabel: 'probe',
      body: '__aiGwEmit({ ok: true, facts: 42 });\n',
      keep: true,
    }));
    t.eq(marked.code, 0, 'script: built script runs');
    const parsed = parseMarked(marked.stdout);
    t.eq(parsed && parsed.facts, 42, 'script: marked JSON parsed');

    const st = await bridge.status();
    t.ok(st.up, 'status: daemon reports up');
    t.eq(st.chrome, 'up', 'status: chrome reported');

    // A page-side throw must arrive as a marked error, not as a lost connection.
    const bad = await bridge.run(buildScript({
      space: 'probe-space', pageLabel: 'probe', body: 'throw new Error("boom-page");', keep: true,
    }));
    const badParsed = parseMarked(bad.stdout);
    t.ok(badParsed && /boom-page/.test(String(badParsed.__error)), 'script: page error surfaces as __error');

    // Timeout is F-TIMEOUT with outcome=unknown — the script may still be running.
    const slow = new CdpBridge({ stateDir, connectTimeoutMs: 2000, defaultTimeoutMs: 1000 });
    let timedOut = null;
    try {
      await slow.run('await new Promise(() => {});', { timeoutMs: 300 });
    } catch (e) {
      timedOut = e;
    }
    t.ok(timedOut instanceof ContractError, 'timeout: throws ContractError');
    t.eq(timedOut.status, 'F-TIMEOUT', 'timeout: status');
    t.eq(timedOut.reason, 'bridge_timeout', 'timeout: reason');
    t.eq(timedOut.detail.outcome, 'unknown', 'timeout: outcome is unknown, not failed');
  } finally {
    mock.stop();
  }

  // No socket → F-NET/daemon_down, never an attempt to start one.
  const empty = new CdpBridge({ stateDir: join(dir, 'no-daemon'), connectTimeoutMs: 500, defaultTimeoutMs: 1000 });
  let down = null;
  try {
    down = await empty.status();
  } catch (e) {
    down = e;
  }
  t.ok(down instanceof ContractError, 'down: throws');
  t.eq(down.status, 'F-NET', 'down: status'); 
  t.eq(down.reason, 'daemon_down', 'down: reason');
  t.contains(down.detail.hint, 'never launches Chrome', 'down: hint explains the boundary');

  cleanup(dir);
});
