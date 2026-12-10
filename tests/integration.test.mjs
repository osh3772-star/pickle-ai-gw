// ai-gw · tests/integration.test.mjs — the whole gateway against the mock daemon.
//
// Every case here runs the real CLI process (`bin/ai-gw.mjs ask ...`), which
// runs the real adapter, which sends the real page scripts — only Chrome and
// gemini.google.com are replaced. What that buys: the phase order, the verdict
// line, the exit code, the lock, the output file and the mode guard are all
// exercised together, which is where a "works in pieces" gateway usually breaks.
import { join, basename, relative, sep } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { runSuite } from './lib/assert.mjs';
import { startMock, runCli, verdict, tempDir, cleanup, readIf, exists } from './lib/harness.mjs';
import { rebuildIndex, writeNote } from '../lib/notes.mjs';

const EXPECTED_MD = [
  '## 핵심 요약',
  '',
  '이 답변은 **테스트**용입니다.',
  '',
  '- 첫 항목',
  '- 둘째 항목',
  '  - 중첩',
  '',
  '```js',
  'const a = 1;',
  'console.log(a);',
  '```',
  '',
  '| 항목 | 값 |',
  '| --- | --- |',
  '| a | 1 |',
  '',
  '> 인용문',
  '',
  '[링크](https://example.com/x)',
  '',
].join('\n');

// The mock's chat list, as it stands after a run (2026-12-02 conversation cleanup).
function chats(stateDir) {
  try { return JSON.parse(readIf(join(stateDir, '.mock-chats')) || '{}'); } catch { return {}; }
}

async function withMock(scenario, fn) {
  const dir = tempDir('ai-gw-it-');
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

await runSuite('integration', async (t) => {
  // 1. happy path: already on 4 Neon 높음 → no mode reset, answer written.
  await withMock({}, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '-p', '테스트 질문입니다', '-o', out, '--timeout', '20'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'ok: exit code 0');
    t.eq(v.status, 'ok', 'ok: verdict status');
    t.eq(v.provider, 'gemini', 'ok: provider');
    t.eq(v.model, '4-neon', 'ok: model');
    t.eq(v.reasoning, 'high', 'ok: reasoning');
    t.eq(v.attempts, '0', 'ok: mode already correct → no reset attempts');
    t.eq(v.turns, '1', 'ok: one answer turn');
    t.eq(readIf(out), EXPECTED_MD, 'ok: answer file is the extracted markdown');
    t.eq(readIf(join(stateDir, '.mock-last-prompt')), '테스트 질문입니다', 'ok: prompt arrived intact');
  });

  // 2. wrong mode → the adapter resets it through the menu before sending.
  await withMock({ model: '2.5 Pro', reasoning: '자동' }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '-p', '모드 재설정', '-o', out, '--timeout', '20'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'reset: exit code 0');
    t.eq(v.status, 'ok', 'reset: status ok');
    t.ok(Number(v.attempts) >= 1, 'reset: attempts recorded', 'attempts=' + v.attempts);
    t.contains(v.mode, '4 Neon', 'reset: readback shows 4 Neon');
    t.contains(v.mode, '높음', 'reset: readback shows 높음');
    t.eq(readIf(out), EXPECTED_MD, 'reset: answer still extracted');
  });

  // 2b. 2026-11 UI: the pill paints only the model name, the picker closes when
  // a model is chosen, and the level lives behind 사고 수준. The adapter has to
  // read the menu's own `selected` marks instead of the (version-less) pill.
  await withMock({ ui: 'v2', model: '4 Neon', reasoning: '낮음' }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '-p', 'v2 모드 재설정', '-o', out, '--timeout', '25'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'v2 reset: exit code 0');
    t.eq(v.status, 'ok', 'v2 reset: status ok');
    t.ok(Number(v.attempts) >= 1, 'v2 reset: attempts recorded', 'attempts=' + v.attempts);
    t.contains(v.mode, '4 Neon', 'v2 reset: version read back from the menu row');
    t.contains(v.mode, '높음', 'v2 reset: level read back from the submenu');
    t.eq(readIf(join(stateDir, '.mock-last-prompt')), 'v2 모드 재설정', 'v2 reset: prompt sent only after the readback');
  });

  // 2c. 2026-11 UI already correct → no reset, and the verdict still names the
  // version the pill does not paint.
  await withMock({ ui: 'v2' }, async ({ dir, stateDir, lockDir }) => {
    const r = await runCli(['ask', '-p', 'v2 그대로', '-o', join(dir, 'a.md'), '--timeout', '25'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'v2 ok: exit code 0');
    t.eq(v.attempts, '0', 'v2 ok: no reset attempts');
    t.eq(v.mode, '4 Neon · 높음', 'v2 ok: verdict carries model+level from the menu');
  });

  // 2d. 2026-11 UI where the level never sticks → F-MODEL, nothing sent.
  await withMock({ ui: 'v2', model: '4 Neon', reasoning: '낮음', reasoningStuck: true }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '-p', 'v2 보내면 안 됨', '-o', out, '--timeout', '25'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 11, 'v2 level-stuck: exit 11');
    t.eq(v.status, 'F-MODEL', 'v2 level-stuck: F-MODEL');
    t.eq(v.reason, 'mode_not_applied', 'v2 level-stuck: reason');
    t.ok(!exists(out), 'v2 level-stuck: no answer file');
    t.ok(!exists(join(stateDir, '.mock-last-prompt')), 'v2 level-stuck: prompt never sent');
  });

  // 2e. 21차(2026-12-02): the live shape that used to end as
  // F-MODEL mode_not_applied(model_version_unknown) — the pill paints the model
  // NAME only ("Neon\n높음") and the menu no longer marks its rows, so the
  // readback cannot read the version from the screen. The run clicked
  // "심층 분석 / 4 Neon" itself, and that row is the attestation.
  await withMock({ ui: 'v2', menuNoSelection: true }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '-p', 'pill에 버전이 없어도', '-o', out, '--timeout', '25'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'v2 no-selection: exit 0');
    t.eq(v.status, 'ok', 'v2 no-selection: strict version still passes after the click');
    t.contains(v.mode, '4 Neon', 'v2 no-selection: the verdict names the version the row carried');
    t.contains(v.warnings || '', 'model_version_from_click', 'v2 no-selection: the warning says where the version came from');
    t.eq(readIf(out), EXPECTED_MD, 'v2 no-selection: the answer is written');
  });

  // 2f. 21차(2026-12-02): `4 Hydrogen` — the model the live session still
  // answered on. 22차 corrected it: Hydrogen has the same 사고 수준 row as Neon,
  // so the run pins a level for it too (default 높음, and `--reasoning low`
  // sticks — the pill then paints `Hydrogen` without a level).
  await withMock({ ui: 'v2', model: '4 Hydrogen' }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '--model', '4-hydrogen', '-p', '수소 한 번', '-o', out, '--timeout', '25'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'hydrogen: exit 0');
    t.eq(v.status, 'ok', 'hydrogen: status ok');
    t.eq(v.model, '4-hydrogen', 'hydrogen: the verdict names the model');
    t.eq(v.reasoning, 'high', 'hydrogen: the default level is pinned like any other model');
    t.contains(v.mode, '4 Hydrogen', 'hydrogen: the mode readback names 4 Hydrogen');
    t.contains(v.mode, '높음', 'hydrogen: the mode readback names the level');
    t.eq(v.attempts, '0', 'hydrogen: an already-pinned Hydrogen needs no reset');
    t.ok(!String(v.warnings || '').includes('reasoning_ignored'), 'hydrogen: the level is no longer dropped');
    t.eq(readIf(out), EXPECTED_MD, 'hydrogen: the answer is written');
    // A level the caller asks for is applied, not ignored: from 높음 to 낮음, and
    // the readback then comes from the menu because the pill drops 낮음.
    const r2 = await runCli(['ask', '--model', '4-hydrogen', '--reasoning', 'low', '-p', '수소 낮음', '-o', join(dir, 'b.md'), '--timeout', '25'], { stateDir, lockDir });
    const v2 = verdict(r2.stdout);
    t.eq(r2.code, 0, 'hydrogen+level: exit 0');
    t.eq(v2.status, 'ok', 'hydrogen+level: still answers');
    t.eq(v2.reasoning, 'low', 'hydrogen+level: 낮음 is what the run reports');
    t.contains(v2.mode, '4 Hydrogen · 낮음', 'hydrogen+level: the readback names Hydrogen at 낮음');
    t.contains(v2.warnings || '', 'reasoning_from_menu', 'hydrogen+level: the level came from the menu selection');
  });

  // 2h2. 26차(2026-12-10): the pill paints a switch a beat late — the 45차 live
  // shape (`4 Neon`을 눌렀는데 되읽기는 `Hydrogen`, 그리고 picker 는 rows 를 marked
  // 하지 못해 `row_missing`). The readback must wait for the paint instead of
  // declaring the switch rejected: one attempt, on the model that was asked for.
  // `pillLagMs` makes the mock's pill show the mode as it was a second ago, and
  // `menuNoSelection` takes away the menu's own marks — the combination that made
  // the live run read `mode_not_applied` on an applied switch.
  await withMock({ ui: 'v2', model: '4 Hydrogen', menuNoSelection: true, pillLagMs: 2500 }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '-p', 'pill이 늦게 칠해져도', '-o', out, '--timeout', '40'], { stateDir, lockDir, env: { AI_GW_PILL_MS: '5000' } });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'pill-lag: exit 0');
    t.eq(v.status, 'ok', 'pill-lag: status ok');
    t.eq(v.attempts, '1', 'pill-lag: one switch, not three (the readback waited for the paint)');
    t.contains(v.mode, '4 Neon', 'pill-lag: the verdict names 4 Neon');
    t.contains(v.mode, '높음', 'pill-lag: and 높음');
    t.eq(v.reasoning, 'high', 'pill-lag: the level the run reports is 높음');
    t.eq(readIf(out), EXPECTED_MD, 'pill-lag: the answer is written');
    t.eq(readIf(join(stateDir, '.mock-last-prompt')), 'pill이 늦게 칠해져도', 'pill-lag: the prompt went out once');
  });

  // 2h3. the same lag on a level-only switch (Neon 높음 → Neon 낮음). The pill
  // drops `낮음` entirely, so the waiter must not accept the stale `Neon 높음` as
  // "Neon" — otherwise it reads a level that is one switch behind.
  await withMock({ ui: 'v2', model: '4 Neon', reasoning: '높음', menuNoSelection: true, pillLagMs: 2500 }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '--reasoning', 'low', '-p', '수준만 늦게 칠해져도', '-o', out, '--timeout', '40'], { stateDir, lockDir, env: { AI_GW_PILL_MS: '5000' } });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'pill-lag level: exit 0');
    t.eq(v.status, 'ok', 'pill-lag level: status ok');
    t.eq(v.attempts, '1', 'pill-lag level: one switch attempt');
    t.eq(v.reasoning, 'low', 'pill-lag level: the run reports 낮음');
    t.contains(v.mode, '4 Neon · 낮음', 'pill-lag level: the readback names Neon at 낮음');
  });

  // 2h4. the regression guard the other way round: with the wait turned off
  // (`AI_GW_PILL_MS=0`) the same lag makes the run read a stale pill and click
  // again. Pinning it keeps the two tests above from passing for the wrong
  // reason (a mock that no longer lags).
  await withMock({ ui: 'v2', model: '4 Hydrogen', menuNoSelection: true, pillLagMs: 2500 }, async ({ stateDir, lockDir }) => {
    const r = await runCli(['ask', '-p', '대기 없이 읽기', '--timeout', '40'], { stateDir, lockDir, env: { AI_GW_PILL_MS: '0' } });
    const v = verdict(r.stdout);
    t.ok(Number(v.attempts) >= 2, 'pill-lag no-wait: the stale pill costs a re-click', 'attempts=' + v.attempts);
  });

  // 2f2. 22차: the live E2E shape as a mock — Hydrogen sitting at 낮음 (pill
  // `Hydrogen`) and `--reasoning high` must move it to `Hydrogen 높음`.
  await withMock({ ui: 'v2', model: '4 Hydrogen', reasoning: '낮음' }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '--model', '4-hydrogen', '--reasoning', 'high', '-p', '수소 높음', '-o', out, '--timeout', '25'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'hydrogen-high: exit 0');
    t.ok(Number(v.attempts) >= 1, 'hydrogen-high: a reset attempt is recorded', 'attempts=' + v.attempts);
    t.eq(v.reasoning, 'high', 'hydrogen-high: the run reports 높음');
    t.contains(v.mode, '4 Hydrogen · 높음', 'hydrogen-high: the pill came back as Hydrogen 높음');
    t.eq(readIf(out), EXPECTED_MD, 'hydrogen-high: the answer is written');
  });

  // 2f3. 22차: the same trap at 낮음 for Neon, which is the default state — a run
  // that asks for 낮음 must accept the level-less pill instead of F-MODEL.
  await withMock({ ui: 'v2', reasoning: '낮음' }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '--reasoning', 'low', '-p', '낮음 그대로', '-o', out, '--timeout', '25'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'low-state: exit 0');
    t.eq(v.status, 'ok', 'low-state: status ok');
    t.eq(v.attempts, '0', 'low-state: already on 낮음, no reset');
    t.eq(v.reasoning, 'low', 'low-state: the verdict reports 낮음');
    t.contains(v.mode, '4 Neon · 낮음', 'low-state: the level-less pill reads as 낮음');
    t.eq(readIf(out), EXPECTED_MD, 'low-state: the answer is written');
  });

  // 2f4. 22차: `4 카본` is locked on a Pro account — pressing the row selects
  // nothing, so a run that asks for it must end F-MODEL and send no prompt.
  await withMock({ ui: 'v2', lockedModels: ['4 Carbon'] }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '--model', '4-carbon', '--reasoning', 'high', '-p', '카본 잠김', '-o', out, '--timeout', '25'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 11, 'carbon-locked: exit 11');
    t.eq(v.status, 'F-MODEL', 'carbon-locked: F-MODEL');
    t.eq(v.reason, 'mode_not_applied', 'carbon-locked: reason');
    t.ok(!exists(out), 'carbon-locked: no answer file');
    t.ok(!exists(join(stateDir, '.mock-last-prompt')), 'carbon-locked: prompt never sent');
  });

  // 2g. asking for 4 Neon when the app sits on Hydrogen → the adapter switches
  // the model row (no level row exists for the old one, and none is needed).
  await withMock({ ui: 'v2', model: '4 Hydrogen' }, async ({ dir, stateDir, lockDir }) => {
    const r = await runCli(['ask', '-p', '수소에서 네온으로', '-o', join(dir, 'a.md'), '--timeout', '25'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'hydrogen→neon: exit 0');
    t.ok(Number(v.attempts) >= 1, 'hydrogen→neon: a reset attempt is recorded', 'attempts=' + v.attempts);
    t.contains(v.mode, '4 Neon', 'hydrogen→neon: readback names 4 Neon');
    t.contains(v.mode, '높음', 'hydrogen→neon: readback names 높음');
  });

  // 3. mode cannot be applied → F-MODEL, and nothing is sent.
  await withMock({ model: '2.5 Pro', reasoning: '자동', modeStuck: true }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '-p', '보내면 안 됨', '-o', out, '--timeout', '20'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 11, 'model-stuck: exit 11');
    t.eq(v.status, 'F-MODEL', 'model-stuck: F-MODEL');
    t.eq(v.reason, 'mode_not_applied', 'model-stuck: reason');
    t.ok(!exists(out), 'model-stuck: no answer file written');
    t.ok(!exists(join(stateDir, '.mock-last-prompt')), 'model-stuck: prompt never sent');
  });

  // 4. reasoning alone sticks → still F-MODEL (a model match is not enough).
  await withMock({ model: '2.5 Pro', reasoning: '자동', reasoningStuck: true }, async ({ stateDir, lockDir }) => {
    const r = await runCli(['ask', '-p', 'x', '--timeout', '20'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(v.status, 'F-MODEL', 'reasoning-stuck: F-MODEL');
    t.eq(v.reason, 'mode_not_applied', 'reasoning-stuck: reason');
  });

  // 5. no mode button at all → F-MODEL with a specific reason.
  await withMock({ modeVisible: false }, async ({ stateDir, lockDir }) => {
    const r = await runCli(['ask', '-p', 'x', '--timeout', '20'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(v.status, 'F-MODEL', 'no-mode: F-MODEL');
    t.eq(v.reason, 'mode_button_missing', 'no-mode: reason');
  });

  // 6. signed out (redirect to accounts.google.com) → F-AUTH.
  await withMock({ auth: 'login' }, async ({ stateDir, lockDir }) => {
    const r = await runCli(['ask', '-p', 'x', '--timeout', '20'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 10, 'auth-login: exit 10');
    t.eq(v.status, 'F-AUTH', 'auth-login: F-AUTH');
    t.eq(v.reason, 'login_required', 'auth-login: reason');
  });

  // 7. app shell without a session (Gemini page, sign-in link) → F-AUTH.
  await withMock({ auth: 'signedout' }, async ({ stateDir, lockDir }) => {
    const r = await runCli(['ask', '-p', 'x', '--timeout', '20'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(v.status, 'F-AUTH', 'auth-signedout: F-AUTH');
  });

  // 8. a generation that never ends → F-TIMEOUT and a partial in failed/.
  await withMock({ stopForever: true }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '-p', 'x', '-o', out, '--timeout', '3'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 12, 'timeout: exit 12');
    t.eq(v.status, 'F-TIMEOUT', 'timeout: F-TIMEOUT');
    t.eq(v.reason, 'response_timeout', 'timeout: reason');
    t.ok(!exists(out), 'timeout: no finished answer file');
    // A dead run's text belongs under failed/, never beside finished answers.
    const partial = join(dir, 'failed', 'answer.partial.md');
    t.ok(exists(partial), 'timeout: partial answer kept in failed/');
    t.ok(!exists(join(dir, 'answer.partial.md')), 'timeout: no partial beside the answer file');
    t.eq(v.partial, partial, 'timeout: verdict names the partial file');
    if (exists(partial)) t.contains(readFileSync(partial, 'utf8'), '핵심 요약', 'timeout: partial has the streamed body');
  });

  // 9. the send never leaves the editor → F-JS send_not_observed (not a timeout).
  await withMock({ sendNoop: true }, async ({ stateDir, lockDir }) => {
    const r = await runCli(['ask', '-p', 'x', '--timeout', '20'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 14, 'not-sent: exit 14');
    t.eq(v.status, 'F-JS', 'not-sent: F-JS');
    t.eq(v.reason, 'send_not_observed', 'not-sent: reason');
  });

  // 9b. the app threw the prompt away — composer empty, no turn, no response, no
  // stop button (2026-12-01 live: 16,000자, stop painted locally, ZERO generation
  // requests, 120s). A visible stop button alone no longer blocks the retry, so
  // the gateway re-sends once and the second send is the answer.
  await withMock({ dropFirstSend: true }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(
      ['ask', '-p', '버려진 전송 재시도', '-o', out, '--timeout', '60'],
      { stateDir, lockDir, env: { AI_GW_COMPLETION_MS: '24000' } },
    );
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'dropped: exit 0 after the re-send');
    t.eq(v.status, 'ok', 'dropped: status ok');
    t.eq(v.reask, '1', 'dropped: the verdict says a second send happened');
    t.contains(r.stderr, '응답이 시작되지 않았다', 'dropped: the re-send note is on stderr');
    t.eq(readIf(join(stateDir, '.mock-sends')), '2', 'dropped: exactly two sends');
    t.eq(readIf(join(stateDir, '.mock-last-prompt')), '버려진 전송 재시도', 'dropped: the second send carried the prompt');
    t.eq(readIf(out), EXPECTED_MD, 'dropped: the answer is extracted and written');
  });

  // 9c. it stays dropped → one retry, then F-TIMEOUT through the whole ladder.
  // The retry must not become a loop: four sends at most on the user's account.
  await withMock({ dropSend: true }, async ({ dir, stateDir, lockDir }) => {
    const r = await runCli(
      ['ask', '-p', '계속 버려지는 질문', '--json', '--timeout', '60'],
      { stateDir, lockDir, env: { AI_GW_COMPLETION_MS: '24000' } },
    );
    let j = null;
    try { j = JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
    t.eq(r.code, 12, 'dropped-twice: exit 12');
    t.eq(j && j.status, 'F-TIMEOUT', 'dropped-twice: F-TIMEOUT');
    t.eq(j && j.reason, 'response_timeout', 'dropped-twice: reason is the timeout vocabulary');
    // 25차: a dead rung no longer ends the run — the ladder tries the next mode
    // before giving up, so the send count can reach the documented ceiling rather
    // than the re-send alone. What must hold: bounded (no loop), and the run still
    // ends F-TIMEOUT honestly.
    const sends = Number(readIf(join(stateDir, '.mock-sends')));
    t.ok(sends >= 2 && sends <= 4, 'dropped-twice: bounded — the re-send and at most the ladder', 'sends=' + sends);
    t.ok(!!(j && j.tries >= 2), 'dropped-twice: the tally counts the turns that reached the page');
    t.eq(j && j.detail && j.detail.turns, 0, 'dropped-twice: no turn was ever created');
    t.eq(j && j.detail && j.detail.stop_seen, false, 'dropped-twice: no stop button seen either');
  });

  // 9d. P6 — the app says "sent" but asks the server nothing (2026-12-01 live:
  // composer empty, stop button from 0.98s for 120s, ZERO batchexecute POSTs, no
  // conversation). With the tab's network watched, that is a dropped send after
  // ~8s even though the stop button is painted; the fake stop state is cleared
  // through the app's own stop gesture and the ONE re-send lands.
  await withMock({ fakeStopFirst: true }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(
      ['ask', '-p', '가짜 중지 상태 재전송', '-o', out, '--json', '--timeout', '60'],
      { stateDir, lockDir, env: { AI_GW_COMPLETION_MS: '24000' } },
    );
    let j = null;
    try { j = JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
    t.eq(r.code, 0, 'fake-stop: exit 0 after the re-send');
    t.eq(j && j.status, 'ok', 'fake-stop: status ok');
    t.eq(j && j.detail && j.detail.reask, 1, 'fake-stop: one re-send');
    t.eq(readIf(join(stateDir, '.mock-sends')), '2', 'fake-stop: exactly two sends on the account');
    t.contains(r.stderr, '생성 요청(POST)은 0건', 'fake-stop: the reason is on stderr');
    t.ok((j && j.warnings || []).includes('stale_stop_cleared'), 'fake-stop: the verdict warns the stop state was cleared');
    t.eq(j && j.detail && j.detail.gen_posts, 1, 'fake-stop: the answer that landed left a generation POST');
    t.eq(j && j.detail && j.detail.net_on, 1, 'fake-stop: the network was watched');
    t.eq(readIf(out), EXPECTED_MD, 'fake-stop: the answer is extracted and written');
  });

  // 9e. P6 — it keeps faking: two sends, no loop, and the JSON names the P6
  // evidence (a painted stop with zero POSTs) rather than "stop never seen".
  await withMock({ fakeStop: true }, async ({ stateDir, lockDir }) => {
    const r = await runCli(
      ['ask', '-p', '계속 가짜 중지', '--json', '--timeout', '60'],
      { stateDir, lockDir, env: { AI_GW_COMPLETION_MS: '24000' } },
    );
    let j = null;
    try { j = JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
    t.eq(r.code, 12, 'fake-stop-twice: exit 12');
    t.eq(j && j.status, 'F-TIMEOUT', 'fake-stop-twice: F-TIMEOUT');
    t.eq(j && j.reason, 'response_timeout', 'fake-stop-twice: reason');
    t.eq(j && j.detail && j.detail.dropped, 1, 'fake-stop-twice: dropped');
    t.eq(j && j.detail && j.detail.gen_posts, 0, 'fake-stop-twice: zero generation POSTs is the evidence');
    t.eq(j && j.detail && j.detail.stop_seen, true, 'fake-stop-twice: the stop button WAS painted');
    t.eq(readIf(join(stateDir, '.mock-sends')), '2', 'fake-stop-twice: one re-send, not a loop');
  });

  // 9f. P6 — the other side of the line: a generation POST IS on the wire and the
  // answer is merely slow (no turn yet). The gateway must wait, never re-send:
  // a second question in the person's chat is the failure mode being prevented.
  await withMock({ slowNoTurn: true }, async ({ stateDir, lockDir }) => {
    const r = await runCli(
      ['ask', '-p', '느린 진짜 생성', '--json', '--timeout', '60'],
      { stateDir, lockDir, env: { AI_GW_COMPLETION_MS: '24000' } },
    );
    let j = null;
    try { j = JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
    t.eq(r.code, 12, 'slow-real: exit 12');
    t.eq(j && j.status, 'F-TIMEOUT', 'slow-real: F-TIMEOUT');
    t.eq(j && j.detail && j.detail.dropped, undefined, 'slow-real: not a dropped send');
    t.eq(j && j.detail && j.detail.gen_posts, 1, 'slow-real: the POST was seen');
    t.eq(j && j.detail && j.detail.reask, undefined, 'slow-real: no re-send');
    t.eq(readIf(join(stateDir, '.mock-sends')), '1', 'slow-real: one send only');
  });

  // 9g. 25차(2026-12-05 실측): a mode that paints NOTHING (no turn, no response,
  // no stop) while its generation POST is on the wire is dead — the wait ends at
  // the stall window instead of the run's whole cap, and the ladder moves on. One
  // dead rung, then the next one answers: the run succeeds and says so.
  await withMock({ stallFirst: true }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(
      ['ask', '-p', '죽은 모드 다음에 답', '-o', out, '--timeout', '90'],
      { stateDir, lockDir, env: { AI_GW_COMPLETION_MS: '20000' } },
    );
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'stall: exit 0 after the ladder moved on');
    t.eq(v.status, 'ok', 'stall: status ok');
    t.eq(v.tries, '2', 'stall: two turns (the dead rung, then the answer)');
    t.eq(v.fallback, 'low', 'stall: the level fallback is the rung that answered');
    t.eq(v.recovered, '1', 'stall: recovered=1');
    t.contains(v.warnings || '', 'no_content_retry', 'stall: the notes name the empty rung');
    t.eq(readIf(join(stateDir, '.mock-sends')), '2', 'stall: two sends');
    t.eq(readIf(out), EXPECTED_MD, 'stall: the answer is extracted and written');
    t.ok(!/F-TIMEOUT|F-EMPTY/.test(v.status || ''), 'stall: the dead rung did not fail the run');
  });

  // 9g2. 25차, the exact live shape that failed: `4 Neon` dead on every rung (here
  // with a stall instead of a card), so the last rung switches the MODEL. What
  // this pins is the arithmetic: with a 120 s budget the run still REACHES
  // `4 Hydrogen` (before the fix the early rungs spent the budget and the switch
  // was refused), and it stops there — four turns, no loop.
  await withMock({ ui: 'v2', stallNoStop: true, answers: [{ t: 'p', c: [{ t: '#text', v: '요청을 처리하는 데 어려움이 있습니다. 대신 다른 것을 도와드릴까요?' }] }, { t: 'p', c: [{ t: '#text', v: '요청을 처리하는 데 어려움이 있습니다. 대신 다른 것을 도와드릴까요?' }] }, { t: 'p', c: [{ t: '#text', v: '요청을 처리하는 데 어려움이 있습니다. 대신 다른 것을 도와드릴까요?' }] }, { t: 'p', c: [{ t: '#text', v: '요청을 처리하는 데 어려움이 있습니다. 대신 다른 것을 도와드릴까요?' }] }] }, async ({ stateDir, lockDir }) => {
    const r = await runCli(
      ['ask', '-p', '죽은 모드 사다리', '--json', '--timeout', '120'],
      { stateDir, lockDir, env: { AI_GW_COMPLETION_MS: '20000' } },
    );
    let j = null;
    try { j = JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
    t.eq(r.code, 12, 'ladder-budget: exit 12 (nothing answered)');
    t.eq(j && j.status, 'F-TIMEOUT', 'ladder-budget: F-TIMEOUT');
    // The no-answer shape climbs three rungs (the dead one, 낮음, then the model
    // switch) — live it is card→retry→low→hydrogen, four. What matters here is
    // that the LAST rung ran at all, with a planned cap of its own.
    t.eq(j && j.tries, 3, 'ladder-budget: the dead rung, the level fallback and the model switch');
    t.eq(j && j.fallback, 'hydrogen', 'ladder-budget: the model switch was actually reached');
    t.eq(j && j.detail && j.detail.fallback_model, '4-hydrogen', 'ladder-budget: the JSON names the model tried');
    t.ok(Array.isArray(j && j.detail && j.detail.rung_caps) && j.detail.rung_caps.length === 2, 'ladder-budget: the planned rung caps are in the JSON');
    t.ok(j && j.detail && j.detail.rung_caps.every((c) => c.cap_ms > 0), 'ladder-budget: every planned cap is a real budget');
    t.eq(readIf(join(stateDir, '.mock-sends')), '3', 'ladder-budget: three sends, never a loop');
  });

  // 9h. 20차(2026-12-02): Gemini answers with its OWN failure card where the
  // answer would be. Live, that card is painted by the server's empty generation
  // and every later send in the same conversation gets it again. One retry, in a
  // fresh chat, and the verdict says which happened (`recovered=1 tries=2`).
  const CARD = { t: 'p', c: [{ t: '#text', v: '죄송합니다. 문제가 발생했습니다. 요청을 다시 시도해 주세요.' }] };
  const REAL = { t: 'p', c: [{ t: '#text', v: '커밋 실패' }] };
  // 9g3. 25차 실측(2026-12-05): the app takes the MODEL row and ignores the 사고 수준
  // row (live pill: `Hydrogen 높음`, reasons `reasoning_level`, three attempts).
  // The rung still runs — on the level the app kept — and says so, instead of
  // failing with the model it needed already on screen.
  await withMock({ ui: 'v2', reasoningStuck: true, answers: [CARD, CARD, CARD, REAL] }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '-p', '수준 행이 안 먹어도', '-o', out, '--timeout', '120'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'stuck-level: exit 0 (the model switch answered)');
    t.eq(v.model, '4-hydrogen', 'stuck-level: the model that answered is named');
    t.eq(v.reasoning, 'high', 'stuck-level: the level is the one the app kept, not the one we asked for');
    t.eq(v.fallback, 'hydrogen', 'stuck-level: the model switch is named');
    t.eq(v.tries, '4', 'stuck-level: four turns');
    t.contains(v.warnings || '', 'reasoning_not_applied', 'stuck-level: the mismatch is a warning, never silent');
    t.contains(r.stderr, '사고 수준 행이 먹지 않았다', 'stuck-level: the reason is on stderr');
    t.contains(readIf(out) || '', '커밋 실패', 'stuck-level: the real answer is written');
  });

  await withMock({ answers: [CARD, REAL] }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '-p', '오류 카드 뒤 재시도', '-o', out, '--timeout', '90'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'card: exit 0 after the retry');
    t.eq(v.status, 'ok', 'card: status ok');
    t.eq(v.recovered, '1', 'card: the verdict says the retry produced the answer');
    t.eq(v.tries, '2', 'card: two turns reached the page');
    t.contains(r.stderr, '오류 카드를 그렸다', 'card: the retry note is on stderr');
    t.eq(readIf(join(stateDir, '.mock-sends')), '2', 'card: exactly two sends');
    t.eq(readIf(join(stateDir, '.mock-last-prompt')), '오류 카드 뒤 재시도', 'card: the second send carried the same prompt');
    t.contains(readIf(out) || '', '커밋 실패', 'card: the real answer is what gets written');
    t.ok(!/new_chat_not_found/.test(v.warnings || ''), 'card: the new chat was found and clicked');
  });

  // 9i. it keeps answering with the card → exactly two turns, then F-EMPTY with
  // the reason and the honest tally (never a loop on the person's account).
  await withMock({ answers: [CARD] }, async ({ stateDir, lockDir }) => {
    const r = await runCli(['ask', '-p', '계속 오류 카드', '--json', '--timeout', '90'], { stateDir, lockDir });
    let j = null;
    try { j = JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
    t.eq(r.code, 15, 'card-twice: exit 15');
    t.eq(j && j.status, 'F-EMPTY', 'card-twice: F-EMPTY');
    t.eq(j && j.reason, 'app_error_text', 'card-twice: the reason names the card');
    t.eq(j && j.recovered, 0, 'card-twice: recovered=0');
    t.eq(j && j.tries, 3, 'card-twice: the new-chat retry, then the one low fallback');
    t.eq(j && j.fallback, 'low', 'card-twice: the fallback is named');
    t.eq(readIf(join(stateDir, '.mock-sends')), '3', 'card-twice: two retries at most, never a loop');
  });

  // 9i2. AI_GW_NO_FALLBACK=1 → the new-chat retry only, no level change.
  await withMock({ answers: [CARD] }, async ({ stateDir, lockDir }) => {
    const r = await runCli(['ask', '-p', '낮추지 않기', '--json', '--timeout', '90'], {
      stateDir, lockDir, env: { AI_GW_NO_FALLBACK: '1' },
    });
    let j = null;
    try { j = JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
    t.eq(r.code, 15, 'card-nofallback: exit 15');
    t.eq(j && j.tries, 2, 'card-nofallback: two turns (the retry only)');
    t.eq(j && j.fallback, undefined, 'card-nofallback: no level change claimed');
    t.eq(readIf(join(stateDir, '.mock-sends')), '2', 'card-nofallback: two sends');
  });

  // 9j. AI_GW_NO_RECOVER=1 → the caller asked for one turn only.
  await withMock({ answers: [CARD] }, async ({ stateDir, lockDir }) => {
    const r = await runCli(['ask', '-p', '재시도 끄기', '--timeout', '90'], {
      stateDir, lockDir, env: { AI_GW_NO_RECOVER: '1' },
    });
    const v = verdict(r.stdout);
    t.eq(r.code, 15, 'card-norecover: exit 15');
    t.eq(v.reason, 'app_error_text', 'card-norecover: same reason');
    t.eq(v.recovered, undefined, 'card-norecover: no retry claimed');
    t.eq(readIf(join(stateDir, '.mock-sends')), '1', 'card-norecover: one send only');
  });

  // 9j2. 21차(2026-12-02): the level ladder is exhausted and the model still
  // draws the card → the last rung switches the MODEL to `4 Hydrogen` (live: the
  // same question answered there while `4 Neon` failed on every level). Four
  // turns at most, and the note carries the model that actually answered.
  await withMock({ ui: 'v2', answers: [CARD, CARD, CARD, REAL] }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '-p', '수소로 마지막 시도', '-o', out, '--timeout', '120'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'hydrogen ladder: exit 0 after the model switch');
    t.eq(v.status, 'ok', 'hydrogen ladder: status ok');
    t.eq(v.model, '4-hydrogen', 'hydrogen ladder: the verdict names the model that answered');
    t.eq(v.reasoning, 'low', 'hydrogen ladder: the last rung pins 낮음, the level that answered');
    t.eq(v.recovered, '1', 'hydrogen ladder: recovered=1');
    t.eq(v.tries, '4', 'hydrogen ladder: card, retry, low, hydrogen');
    t.eq(v.fallback, 'hydrogen', 'hydrogen ladder: the last rung is named');
    t.contains(v.warnings || '', 'fallback_hydrogen_answered', 'hydrogen ladder: the warning says the switch produced the answer');
    t.contains(v.mode, '4 Hydrogen', 'hydrogen ladder: the mode readback names 4 Hydrogen');
    t.contains(r.stderr, '4 Hydrogen', 'hydrogen ladder: the reason is on stderr');
    t.eq(readIf(join(stateDir, '.mock-sends')), '4', 'hydrogen ladder: four sends, never a loop');
    t.contains(readIf(out) || '', '커밋 실패', 'hydrogen ladder: the real answer is written');
  });

  // 9j3. even Hydrogen draws the card → stop, honestly: four turns, F-EMPTY,
  // the requested model in `model`, and the tried ladder in the detail.
  await withMock({ ui: 'v2', answers: [CARD] }, async ({ stateDir, lockDir }) => {
    const r = await runCli(['ask', '-p', '수소도 실패', '--json', '--timeout', '120'], { stateDir, lockDir });
    let j = null;
    try { j = JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
    t.eq(r.code, 15, 'hydrogen-fail: exit 15');
    t.eq(j && j.reason, 'app_error_text', 'hydrogen-fail: the reason is the card');
    t.eq(j && j.model, '4-neon', 'hydrogen-fail: the verdict still names what was asked for');
    t.eq(j && j.tries, 4, 'hydrogen-fail: four turns reached the page');
    t.eq(j && j.fallback, 'hydrogen', 'hydrogen-fail: the last rung is named');
    t.eq(j && j.detail && j.detail.fallbacks, 'low,hydrogen', 'hydrogen-fail: the ladder is in the detail');
    t.eq(j && j.detail && j.detail.fallback_model, '4-hydrogen', 'hydrogen-fail: the tried model is in the detail');
    t.eq(readIf(join(stateDir, '.mock-sends')), '4', 'hydrogen-fail: four sends, never a loop');
  });

  // 9g. P6 fallback — a daemon whose page object cannot be watched (no cdp/
  // events) must keep the P1~P5 behaviour: the run still answers, and the
  // verdict says the network was not read.
  await withMock({ hidePageMethods: ['cdp'] }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '-p', '감시 없는 데몬', '-o', out, '--json', '--timeout', '20'], { stateDir, lockDir });
    let j = null;
    try { j = JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
    t.eq(r.code, 0, 'net-off: exit 0');
    t.eq(j && j.status, 'ok', 'net-off: status ok');
    t.eq(j && j.detail && j.detail.net_on, 0, 'net-off: the verdict says the network was not watched');
    t.eq(readIf(out), EXPECTED_MD, 'net-off: answer still extracted');
  });
  // 9h. P6 — a turn that arrives with no captured POST is still an answer: the
  // drop rule needs "nothing appeared", not just "no request seen".
  await withMock({ netPosts: 'none' }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '-p', '관측 안 된 POST', '-o', out, '--json', '--timeout', '20'], { stateDir, lockDir });
    let j = null;
    try { j = JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
    t.eq(r.code, 0, 'net-none: exit 0');
    t.eq(j && j.status, 'ok', 'net-none: the answer still counts');
    t.eq(j && j.detail && j.detail.gen_posts, 0, 'net-none: no POST was counted');
    t.eq(j && j.detail && j.detail.net_on, 1, 'net-none: the watch was on');
  });

  // 10. a long prompt (many chunks, newlines) arrives exactly.
  await withMock({}, async ({ dir, stateDir, lockDir }) => {
    const prompt = Array.from({ length: 30 }, (_, i) => `줄 ${i + 1}: 마크다운 **굵게** 와 \`code\` — ${'가나다라'.repeat(6)}`).join('\n');
    const r = await runCli(['ask', '-p', prompt, '-o', join(dir, 'a.md'), '--timeout', '25'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(v.status, 'ok', 'long-prompt: ok');
    t.eq(readIf(join(stateDir, '.mock-last-prompt')), prompt, 'long-prompt: every chunk and newline arrived');
  });

  // 11. --json shape.
  await withMock({}, async ({ dir, stateDir, lockDir }) => {
    const r = await runCli(['ask', '-p', 'json', '-o', join(dir, 'a.md'), '--json', '--timeout', '20'], { stateDir, lockDir });
    let j = null;
    try { j = JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
    t.ok(j, 'json: stdout is one JSON object');
    if (j) {
      t.eq(j.ok, true, 'json: ok');
      t.eq(j.status, 'ok', 'json: status');
      t.eq(j.model, '4-neon', 'json: model');
      t.ok(j.chars > 0, 'json: chars');
      t.eq(j.detail.insert, 'exact', 'json: insert verification');
    }
  });

  // 12. --stdout: body on stdout, verdict on stderr.
  await withMock({}, async ({ stateDir, lockDir }) => {
    const r = await runCli(['ask', '-p', 'stdout', '--stdout', '--timeout', '20'], { stateDir, lockDir });
    t.contains(r.stdout, '## 핵심 요약', 'stdout: body printed');
    t.notContains(r.stdout, 'status=ok', 'stdout: verdict kept off stdout');
    t.contains(r.stderr, 'status=ok', 'stdout: verdict on stderr');
  });

  // 13. --keep-alive keeps the TAB; the THREAD lasts only with --keep-chat
  // (2026-12-02: a run deletes the conversation it made by default, so a
  // second keep-alive run starts on a blank chat in the same tab).
  await withMock({}, async ({ dir, stateDir, lockDir }) => {
    const a1 = await runCli(['ask', '-p', '첫 질문', '--keep-alive', '--keep-chat', '--json', '-o', join(dir, '1.md'), '--timeout', '20'], { stateDir, lockDir });
    const a2 = await runCli(['ask', '-p', '둘째 질문', '--keep-alive', '--keep-chat', '--json', '-o', join(dir, '2.md'), '--timeout', '20'], { stateDir, lockDir });
    let k1 = null, k2 = null;
    try { k1 = JSON.parse(a1.stdout.trim().split('\n').pop()); } catch {}
    try { k2 = JSON.parse(a2.stdout.trim().split('\n').pop()); } catch {}
    t.eq(k1 && k1.status, 'ok', 'keep-alive: first run ok');
    t.eq(k2 && k2.status, 'ok', 'keep-alive: second run ok');
    t.eq(k2 && k2.detail.reused, 1, 'keep-alive: second run reused the document');
    t.eq(k2 && k2.turns, 2, 'keep-alive+keep-chat: second run sees two turns');
    t.eq(k2 && k2.cleanup, 'kept', 'keep-alive+keep-chat: the thread was kept');
  });

  // 13b. --keep-alive alone: same tab, fresh thread (the default cleanup).
  await withMock({}, async ({ dir, stateDir, lockDir }) => {
    const b1 = await runCli(['ask', '-p', '첫 질문', '--keep-alive', '--json', '-o', join(dir, '1.md'), '--timeout', '20'], { stateDir, lockDir });
    const b2 = await runCli(['ask', '-p', '둘째 질문', '--keep-alive', '--json', '-o', join(dir, '2.md'), '--timeout', '20'], { stateDir, lockDir });
    let j1 = null, j2 = null;
    try { j1 = JSON.parse(b1.stdout.trim().split('\n').pop()); } catch {}
    try { j2 = JSON.parse(b2.stdout.trim().split('\n').pop()); } catch {}
    t.eq(j1 && j1.cleanup, 'deleted', 'keep-alive: the first run deleted its chat');
    t.eq(j1 && j1.deleted, 1, 'keep-alive: one chat deleted');
    t.eq(j2 && j2.detail && j2.detail.reused, 1, 'keep-alive: the tab was still reused');
    t.eq(j2 && j2.turns, 1, 'keep-alive: the second run starts a blank chat');
    t.eq(chats(stateDir).ids, [], 'keep-alive: no rows piled up in the list');
  });

  // 14. without --keep-alive the tab is closed (a fresh run starts clean).
  await withMock({}, async ({ dir, stateDir, lockDir }) => {
    await runCli(['ask', '-p', '일회성', '-o', join(dir, '1.md'), '--timeout', '20'], { stateDir, lockDir });
    const second = await runCli(['ask', '-p', '다시', '--json', '-o', join(dir, '2.md'), '--timeout', '20'], { stateDir, lockDir });
    let j = null;
    try { j = JSON.parse(second.stdout.trim().split('\n').pop()); } catch {}
    t.eq(j && j.detail.reused, 0, 'no-keep-alive: each run opens its own document');
  });

  // 15. skeleton providers answer F-UNSUPPORTED_YET, with the provider named.
  await withMock({}, async ({ stateDir, lockDir }) => {
    for (const provider of ['chatgpt', 'claude']) {
      const r = await runCli(['ask', '--provider', provider, '-p', 'x', '--timeout', '10'], { stateDir, lockDir });
      const v = verdict(r.stdout);
      t.eq(r.code, 16, provider + ': exit 16');
      t.eq(v.status, 'F-UNSUPPORTED_YET', provider + ': status');
      t.eq(v.provider, provider, provider + ': provider named');
      t.eq(v.reason, 'adapter_skeleton', provider + ': reason');
    }
  });

  // 16. daemon down → F-NET, and it does not try to start one.
  {
    const dir = tempDir('ai-gw-down-');
    const r = await runCli(['ask', '-p', 'x', '--timeout', '5'], { stateDir: join(dir, 'nope'), lockDir: join(dir, 'locks') });
    const v = verdict(r.stdout);
    t.eq(r.code, 13, 'daemon-down: exit 13');
    t.eq(v.status, 'F-NET', 'daemon-down: F-NET');
    t.eq(v.reason, 'daemon_down', 'daemon-down: reason');
    cleanup(dir);
  }

  // 17. lock contention → F-BUSY immediately, with the holder named.
  await withMock({}, async ({ dir, stateDir, lockDir }) => {
    const { acquireLock } = await import('../lib/lock.mjs');
    const held = acquireLock({ lockDir, stateDir, pid: process.pid, command: 'other-gateway' });
    t.ok(held.ok, 'busy: lock acquired for the test');
    const r = await runCli(['ask', '-p', 'x', '--timeout', '5'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 4, 'busy: exit 4');
    t.eq(v.status, 'F-BUSY', 'busy: F-BUSY');
    t.eq(v.reason, 'state_dir_locked', 'busy: reason');
    held.release();
    const after = await runCli(['ask', '-p', 'x', '--timeout', '20'], { stateDir, lockDir });
    t.eq(verdict(after.stdout).status, 'ok', 'busy: runs again once released');
  });

  // 18. bad args → F-BADARG before touching the browser.
  await withMock({}, async ({ stateDir, lockDir }) => {
    const cases = [
      { args: ['ask', '--timeout', '20'], reason: 'no_prompt' },
      { args: ['ask', '-p', 'x', '--reasoning', 'turbo'], reason: 'invalid_reasoning' },
      { args: ['ask', '-p', 'x', '-f', '/nope.md'], reason: 'prompt_ambiguous' },
      { args: ['ask', '-f', '/definitely/missing.md'], reason: 'prompt_file_unreadable' },
      { args: ['ask', '-p', '   '], reason: 'empty_prompt' },
    ];
    for (const c of cases) {
      const r = await runCli([...c.args], { stateDir, lockDir });
      const v = verdict(r.stdout);
      t.eq(r.code, 2, 'badarg: ' + c.reason + ' exit 2');
      t.eq(v.status, 'F-BADARG', 'badarg: ' + c.reason + ' status');
      t.eq(v.reason, c.reason, 'badarg: ' + c.reason + ' reason');
    }
  });

  // 19. providers + doctor against a live mock daemon.
  await withMock({}, async ({ stateDir, lockDir }) => {
    const p = await runCli(['providers', '--json'], { stateDir, lockDir });
    let pj = null;
    try { pj = JSON.parse(p.stdout.trim().split('\n').pop()); } catch {}
    t.eq(pj && pj.implemented, 1, 'providers: one implemented');
    t.eq(pj && pj.skeleton, 2, 'providers: two skeletons');

    const d = await runCli(['doctor'], { stateDir, lockDir });
    const dv = verdict(d.stdout);
    t.eq(dv.status, 'ok', 'doctor: status ok with daemon up');
    t.contains(d.stdout, 'check=daemon status=ok', 'doctor: daemon check ok');
    t.contains(d.stdout, 'check=adapters status=ok', 'doctor: adapters check ok');
  });

  // 20. the vault: a default ask leaves a note, a month MOC and a manifest —
  // and the same question asked again is answered from the note, with the
  // daemon already dead (that is the point: no cold start).
  await withMock({}, async ({ dir, stateDir, lockDir, mock }) => {
    const vault = join(dir, 'vault');
    mkdirSync(vault, { recursive: true });
    const env = { AI_GW_OUT_DIR: vault };

    const r1 = await runCli(['ask', '-p', '노트 질문: 표로 정리해줘', '--timeout', '20'], { stateDir, lockDir, env });
    const v1 = verdict(r1.stdout);
    t.eq(r1.code, 0, 'vault: first ask exit 0');
    t.eq(v1.status, 'ok', 'vault: first ask ok');
    t.eq(v1.reused, undefined, 'vault: first ask is not a reuse');
    t.ok(String(v1.out).includes('/notes/'), 'vault: out points into notes/', String(v1.out));
    t.ok(!String(v1.out).includes('/failed/'), 'vault: out is not debris');

    const notePath = String(v1.out);
    const note = readFileSync(notePath, 'utf8');
    t.ok(note.startsWith('---\n'), 'vault: note opens with frontmatter');
    t.contains(note, 'provider: gemini', 'vault: provider recorded');
    t.contains(note, 'model: 4-neon', 'vault: model recorded');
    t.contains(note, 'reasoning: high', 'vault: reasoning recorded');
    t.contains(note, 'status: ok', 'vault: status recorded');
    t.contains(note, 'source: ai-gw', 'vault: source recorded');
    t.contains(note, 'prompt: "노트 질문: 표로 정리해줘"', 'vault: the prompt is kept, colon quoted');
    t.contains(note, '## 핵심 요약', 'vault: the answer body is the note body');
    t.ok(/tags: \[gemini, 4-neon, high,/.test(note), 'vault: tags come from model and prompt', note.split('\n')[10]);

    const relNote = relative(vault, notePath).split(sep).join('/');
    const month = relNote.split('/')[1].slice(0, 7);
    const manifestPath = join(vault, 'index', 'notes.manifest.json');
    const mocPath = join(vault, 'index', month + '.md');
    t.ok(exists(manifestPath), 'vault: manifest written');
    t.ok(exists(mocPath), 'vault: month MOC written');
    const mocText = readFileSync(mocPath, 'utf8');
    t.contains(mocText, '[[' + basename(notePath, '.md') + ']] — 노트 질문: 표로 정리해줘', 'vault: MOC carries the wikilink and summary');
    const man1 = JSON.parse(readFileSync(manifestPath, 'utf8'));
    t.eq(man1.count, 1, 'vault: manifest counts one note');
    t.eq(man1.notes[0].path, relNote, 'vault: manifest path is vault-relative');
    t.eq(man1.notes[0].id, basename(notePath, '.md'), 'vault: manifest id is the file name');
    t.eq(man1.notes[0].prompt, '노트 질문: 표로 정리해줘', 'vault: manifest prompt is normalised');

    // The browser is gone. The answer is not.
    mock.stop();
    const r2 = await runCli(['ask', '-p', '  노트 질문:   표로\n정리해줘  ', '--timeout', '20'], { stateDir, lockDir, env });
    const v2 = verdict(r2.stdout);
    t.eq(r2.code, 0, 'reuse: exit 0 with the daemon down');
    t.eq(v2.status, 'ok', 'reuse: status ok');
    t.eq(v2.reused, relNote, 'reuse: the verdict names the reused note');
    t.eq(v2.out, notePath, 'reuse: the note itself is the answer');
    t.eq(v2.turns, '0', 'reuse: no page turn');
    t.eq(v2.attempts, '0', 'reuse: no mode reset');
    const notesNow = readdirSync(join(vault, 'notes'), { recursive: true }).map(String).filter((f) => f.endsWith('.md'));
    t.eq(notesNow.length, 1, 'reuse: no duplicate note');
    t.eq(JSON.parse(readFileSync(manifestPath, 'utf8')).count, 1, 'reuse: manifest untouched');
    t.eq(readFileSync(mocPath, 'utf8'), mocText, 'reuse: MOC untouched');

    // A -o shape after a hit writes the body, not frontmatter.
    const raw = join(dir, 'raw.md');
    const r3 = await runCli(['ask', '-p', '노트 질문: 표로 정리해줘', '-o', raw, '--timeout', '20'], { stateDir, lockDir, env });
    t.eq(r3.code, 0, 'reuse to -o: exit 0');
    t.eq(verdict(r3.stdout).reused, relNote, 'reuse to -o: reuse still reported');
    t.eq(readIf(raw), EXPECTED_MD, 'reuse to -o: the file is the answer body, verbatim');
  });

  // 20b. reuse does not become a lie: --no-reuse and --max-age 0 both ask the
  // browser again, and a note older than the window is not an answer.
  await withMock({}, async ({ dir, stateDir, lockDir }) => {
    const vault = join(dir, 'vault');
    mkdirSync(join(vault, 'notes'), { recursive: true });
    const env = { AI_GW_OUT_DIR: vault };
    const ask = (extra = []) => runCli(['ask', '-p', '같은 질문', '--timeout', '20', ...extra], { stateDir, lockDir, env });

    const a = await ask();
    t.eq(verdict(a.stdout).reused, undefined, 'no-reuse: first ask hits the browser');
    const b = await ask(['--no-reuse']);
    const vb = verdict(b.stdout);
    t.eq(vb.status, 'ok', 'no-reuse: still ok');
    t.eq(vb.reused, undefined, 'no-reuse: the note is ignored');
    t.ne(vb.out, verdict(a.stdout).out, 'no-reuse: a second note is written');
    const c = await ask(['--max-age', '0']);
    t.eq(verdict(c.stdout).reused, undefined, 'max-age 0: reuse disabled');

    // An old note: same question, 2 days old → outside the 24h window.
    const oldVault = join(dir, 'old');
    mkdirSync(oldVault, { recursive: true });
    const at = new Date(Date.now() - 2 * 86400 * 1000);
    const old = writeNote({ outRoot: oldVault, at, provider: 'gemini', model: '4-neon', reasoning: 'high', prompt: '지난 질문', chars: 3, body: '옛 답\n' });
    rebuildIndex({ outRoot: oldVault });
    const oldEnv = { AI_GW_OUT_DIR: oldVault };
    const d = await runCli(['ask', '-p', '지난 질문', '--timeout', '20'], { stateDir, lockDir, env: oldEnv });
    const vd = verdict(d.stdout);
    t.eq(vd.status, 'ok', 'stale: asks the browser');
    t.eq(vd.reused, undefined, 'stale: a 2-day-old note is not reused');
    t.ne(vd.out, old.path, 'stale: a new note is written');
    const man = JSON.parse(readFileSync(join(oldVault, 'index', 'notes.manifest.json'), 'utf8'));
    t.eq(man.count, 2, 'stale: the vault now holds both answers');
  });

  // 20c. case is meaning: the same words in another case are another question,
  // so they go to the browser; only whitespace is layout (audit GW-02).
  await withMock({}, async ({ dir, stateDir, lockDir }) => {
    const vault = join(dir, 'vault');
    mkdirSync(vault, { recursive: true });
    const env = { AI_GW_OUT_DIR: vault };
    const ask = (prompt) => runCli(['ask', '-p', prompt, '--timeout', '20'], { stateDir, lockDir, env });

    const a = await ask('SELECT id FROM users WHERE id = 1');
    const va = verdict(a.stdout);
    t.eq(a.code, 0, 'case: first ask exit 0');
    const relNote = relative(vault, String(va.out)).split(sep).join('/');

    const ws = await ask('  SELECT id FROM users\n   WHERE id = 1  ');
    t.eq(verdict(ws.stdout).reused, relNote, 'case: whitespace-only difference is the same question');

    const lower = await ask('select id from users where id = 1');
    const vl = verdict(lower.stdout);
    t.eq(vl.reused, undefined, 'case: a lowercase question is asked of the browser');
    t.ne(vl.out, va.out, 'case: and it is a new note, not the old answer');
    t.eq(JSON.parse(readFileSync(join(vault, 'index', 'notes.manifest.json'), 'utf8')).count, 2, 'case: the vault holds both, the manifest says so');
  });
});
