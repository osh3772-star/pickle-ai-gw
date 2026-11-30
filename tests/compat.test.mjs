// ai-gw · tests/compat.test.mjs — the daemon contract check.
//
// Two layers, both against the real code paths: the judgement functions with a
// probe result shaped like the daemon's, and the whole CLI against the mock
// daemon pretending to be a different generation (hideSpaceMethods / status
// knobs). The point of the suite is that a live-but-different daemon is caught
// before a run, with the missing calls named.
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { runSuite } from './lib/assert.mjs';
import {
  loadContract,
  judge,
  probeDaemon,
  checkCompat,
  versionAtLeast,
  compatLine,
  PROBE_SPACE,
  CONTRACT_PATH,
} from '../lib/compat.mjs';
import { CdpBridge, parseMarked } from '../lib/cdp-bridge.mjs';
import { STATUS, exitCodeFor } from '../lib/contract.mjs';
import { startMock, runCli, verdict, tempDir, cleanup, exists } from './lib/harness.mjs';

async function withMock(scenario, fn) {
  const dir = tempDir('ai-gw-compat-');
  const stateDir = join(dir, 'state');
  const lockDir = join(dir, 'locks');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const mock = await startMock({ stateDir, scenario });
  try {
    return await fn({ dir, stateDir, lockDir, mock });
  } finally {
    mock.stop();
    cleanup(dir);
  }
}

await runSuite('compat', async (t) => {
  const contract = loadContract();

  // 1. The contract file itself: only what base.mjs/gemini.mjs call.
  t.eq(contract.protocol, 'pickle-ultra-cdp-daemon/ndjson-v1', 'contract: protocol id');
  t.eq(contract.globals, ['taskSpace'], 'contract: globals');
  t.ok(contract.space.includes('acquirePage'), 'contract: space.acquirePage required');
  t.ok(contract.space.includes('finish'), 'contract: space.finish required');
  for (const m of ['evaluate', 'goto', 'click', 'press', 'focus', 'typeText']) {
    t.ok(contract.page.includes(m), 'contract: page.' + m + ' required');
  }
  t.ok(typeof contract.min_ultra_version === 'string' && !!contract.min_ultra_version, 'contract: min_ultra_version set');

  // 2. Version comparison used only when the daemon reports a version.
  t.eq(versionAtLeast('2026-11-30', '2026-11-29'), true, 'version: newer tree date passes');
  t.eq(versionAtLeast('2026-11-28', '2026-11-29'), false, 'version: older tree date fails');
  t.eq(versionAtLeast('1.10.0', '1.9.0'), true, 'version: numeric segments, not string order');
  t.eq(versionAtLeast('weird-tag', '2026-11-29'), true, 'version: unparsable tag never blocks on its own (method check decides)');

  // 3. A daemon without a version is judged by its method names alone.
  const shape = judge({
    contract,
    status: { parsed: { daemon: 'up', chrome: 'up' } },
    probe: { globals: { taskSpace: 'function' }, space: ['acquirePage', 'finish', 'newPage'], page: null },
  });
  t.eq(shape.ok, true, 'judge: no version reported → method-only verdict is ok');
  t.eq(shape.unverified, ['page'], 'judge: page surface unverified when no page is open');
  t.eq(shape.source, 'probe', 'judge: source is the probe');
  t.contains(compatLine(shape), 'page=unverified', 'judge: doctor line says page is unverified');

  const gap = judge({
    contract,
    status: { parsed: { daemon: 'up' } },
    probe: { globals: { taskSpace: 'function' }, space: ['finish', 'newPage', 'page', 'pages'], page: null },
  });
  t.eq(gap.ok, false, 'judge: missing space call is incompatible');
  t.eq(gap.missing, ['space.acquirePage'], 'judge: names exactly the missing call');
  t.contains(gap.fix, 'space={finish,newPage,page,pages}', 'judge: fix lists what the daemon does offer');

  // 4. A daemon that advertises its surface/version: status wins over probing.
  const wrongProtocol = judge({
    contract,
    status: { parsed: { daemon: 'up', protocol: 'pickle-ultra-cdp-daemon/ndjson-v2' } },
    probe: { globals: { taskSpace: 'function' }, space: ['acquirePage', 'finish'], page: ['evaluate'] },
  });
  t.eq(wrongProtocol.ok, false, 'judge: protocol mismatch is incompatible');
  t.contains(wrongProtocol.missing.join(','), 'pickle-ultra-cdp-daemon/ndjson-v2!pickle-ultra-cdp-daemon/ndjson-v1', 'judge: both protocols named');

  const oldVersion = judge({
    contract,
    status: { parsed: { daemon: 'up', version: '2026-11-01' } },
    probe: { globals: { taskSpace: 'function' }, space: ['acquirePage', 'finish'], page: ['evaluate'] },
  });
  t.eq(oldVersion.ok, false, 'judge: reported version below minimum is incompatible');
  t.contains(oldVersion.missing.join(','), 'version(2026-11-01<', 'judge: names both versions');

  const advertised = judge({
    contract,
    status: {
      parsed: {
        daemon: 'up',
        methods: { globals: ['taskSpace'], space: ['acquirePage', 'finish'], page: ['evaluate', 'goto'] },
      },
    },
    // The probe would have seen the full prototype; the advertisement is the truth.
    probe: { globals: { taskSpace: 'function' }, space: ['acquirePage', 'finish'], page: ['evaluate', 'goto', 'click'] },
  });
  t.eq(advertised.source, 'status', 'judge: advertised surface is used');
  t.eq(advertised.missing, ['page.click', 'page.press', 'page.focus', 'page.typeText'], 'judge: advertised gap wins over the probe');

  // 5. Live mock: the probe reads the daemon object model without opening a page.
  await withMock({}, async ({ stateDir }) => {
    const bridge = new CdpBridge({ stateDir, connectTimeoutMs: 2000, defaultTimeoutMs: 6000 });
    const report = await checkCompat(bridge);
    t.eq(report.ok, true, 'mock: compliant daemon passes');
    t.ok(report.space_present.includes('acquirePage'), 'mock: acquirePage seen');
    t.eq(report.unverified.includes('page'), true, 'mock: page unverified with no page open');

    const probe = await probeDaemon(bridge, { contract });
    t.eq(probe.globals.taskSpace, 'function', 'probe: taskSpace read as a function');

    // The check must not leave a page behind: it asks for its own space name and
    // finishes it, so nothing it does can close a live run's tab.
    const r = await bridge.run(`const s = await taskSpace(${JSON.stringify(PROBE_SPACE)}); const ps = await s.pages(); console.log('@@AI-GW@@' + JSON.stringify({ pages: ps.length }));`);
    t.eq((parseMarked(r.stdout) || {}).pages, 0, 'probe: opened no page');
  });

  // 6. Doctor: a daemon that is up but lacks acquirePage → F-INCOMPAT (18),
  // and the check line says exactly what is missing.
  await withMock({ hideSpaceMethods: ['acquirePage'] }, async ({ stateDir, lockDir }) => {
    const d = await runCli(['doctor'], { stateDir, lockDir });
    const dv = verdict(d.stdout);
    t.eq(d.code, exitCodeFor(STATUS.INCOMPAT), 'doctor incompat: exit 18');
    t.eq(dv.status, 'F-INCOMPAT', 'doctor incompat: status');
    t.contains(d.stdout, 'check=daemon status=ok', 'doctor incompat: daemon itself is up');
    t.contains(d.stdout, 'check=daemon-contract status=fail', 'doctor incompat: contract check fails');
    t.contains(d.stdout, 'acquirePage', 'doctor incompat: names the missing call');

    const dj = await runCli(['doctor', '--json'], { stateDir, lockDir });
    let j = null;
    try { j = JSON.parse(dj.stdout.trim().split('\n').pop()); } catch {}
    t.eq(j && j.status, 'F-INCOMPAT', 'doctor incompat --json: status');
    t.eq(j && j.contract && j.contract.missing, ['space.acquirePage'], 'doctor incompat --json: contract.missing');
  });

  // 7. ask: refused up front, before any page work, and the lock is released.
  await withMock({ hideSpaceMethods: ['acquirePage'] }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '-p', '이건 보내면 안 됨', '-o', out, '--timeout', '20'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, exitCodeFor(STATUS.INCOMPAT), 'ask incompat: exit 18');
    t.eq(v.status, 'F-INCOMPAT', 'ask incompat: status');
    t.eq(v.reason, 'daemon_contract_mismatch', 'ask incompat: reason');
    t.eq(v.missing, 'space.acquirePage', 'ask incompat: verdict line names the missing call');
    t.ok(!!v.fix, 'ask incompat: verdict line carries a fix', r.stdout.trim());
    t.ok(!exists(out), 'ask incompat: no answer file');
    t.ok(!exists(join(stateDir, '.mock-last-prompt')), 'ask incompat: nothing was typed into the page');

    const again = await runCli(['ask', '-p', 'x', '--timeout', '20'], { stateDir, lockDir });
    t.eq(verdict(again.stdout).status, 'F-INCOMPAT', 'ask incompat: lock released (second run is not F-BUSY)');

    // A skeleton provider touches no daemon call, so its answer does not change.
    const skel = await runCli(['ask', '--provider', 'chatgpt', '-p', 'x', '--timeout', '10'], { stateDir, lockDir });
    t.eq(verdict(skel.stdout).status, 'F-UNSUPPORTED_YET', 'ask incompat: skeleton still answers F-UNSUPPORTED_YET');
  });

  // 8. With a page already open, the page surface is verified too — and the
  // coming generation is caught through status alone.
  await withMock({}, async ({ stateDir, lockDir }) => {
    const first = await runCli(['ask', '-p', '탭 유지', '--keep-alive', '-o', join(stateDir, 'a.md'), '--timeout', '25'], { stateDir, lockDir });
    t.eq(verdict(first.stdout).status, 'ok', 'page-verified: keep-alive run ok');
    const d = await runCli(['doctor'], { stateDir, lockDir });
    t.eq(verdict(d.stdout).status, 'ok', 'page-verified: doctor ok');
    t.contains(d.stdout, 'check=daemon-contract status=ok', 'page-verified: contract check ok with an open page');
    t.notContains(d.stdout, 'page=unverified', 'page-verified: page surface verified');
  });

  await withMock(
    { statusMethods: { globals: ['taskSpace'], space: ['acquirePage', 'finish'], page: ['evaluate'] } },
    async ({ stateDir, lockDir }) => {
      const d = await runCli(['doctor'], { stateDir, lockDir });
      const dv = verdict(d.stdout);
      t.eq(dv.status, 'F-INCOMPAT', 'advertised: doctor catches the page gap');
      t.contains(d.stdout, 'page.typeText', 'advertised: names the page call the daemon lacks');
    }
  );

  // 9. A down daemon is still F-NET/daemon_down — never F-INCOMPAT.
  {
    const dir = tempDir('ai-gw-compat-down-');
    const d = await runCli(['doctor'], { stateDir: join(dir, 'nope'), lockDir: join(dir, 'locks') });
    const dv = verdict(d.stdout);
    t.eq(d.code, 13, 'daemon down: doctor exit 13');
    t.eq(dv.status, 'F-NET', 'daemon down: doctor F-NET');
    t.notContains(d.stdout, 'check=daemon-contract', 'daemon down: contract check not run');
    cleanup(dir);
  }
});
