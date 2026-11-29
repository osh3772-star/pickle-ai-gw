// ai-gw · tests/integration.test.mjs — the whole gateway against the mock daemon.
//
// Every case here runs the real CLI process (`bin/ai-gw.mjs ask ...`), which
// runs the real adapter, which sends the real page scripts — only Chrome and
// gemini.google.com are replaced. What that buys: the phase order, the verdict
// line, the exit code, the lock, the output file and the mode guard are all
// exercised together, which is where a "works in pieces" gateway usually breaks.
import { join } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { runSuite } from './lib/assert.mjs';
import { startMock, runCli, verdict, tempDir, cleanup, readIf, exists } from './lib/harness.mjs';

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

  // 8. a generation that never ends → F-TIMEOUT and a *.partial.md.
  await withMock({ stopForever: true }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '-p', 'x', '-o', out, '--timeout', '3'], { stateDir, lockDir });
    const v = verdict(r.stdout);
    t.eq(r.code, 12, 'timeout: exit 12');
    t.eq(v.status, 'F-TIMEOUT', 'timeout: F-TIMEOUT');
    t.eq(v.reason, 'response_timeout', 'timeout: reason');
    t.ok(!exists(out), 'timeout: no finished answer file');
    const partial = join(dir, 'answer.partial.md');
    t.ok(exists(partial), 'timeout: partial answer kept');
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

  // 13. --keep-alive keeps the tab and thread; a second run reuses the document.
  await withMock({}, async ({ dir, stateDir, lockDir }) => {
    const first = await runCli(['ask', '-p', '첫 질문', '--keep-alive', '--json', '-o', join(dir, '1.md'), '--timeout', '20'], { stateDir, lockDir });
    const second = await runCli(['ask', '-p', '둘째 질문', '--keep-alive', '--json', '-o', join(dir, '2.md'), '--timeout', '20'], { stateDir, lockDir });
    let j1 = null, j2 = null;
    try { j1 = JSON.parse(first.stdout.trim().split('\n').pop()); } catch {}
    try { j2 = JSON.parse(second.stdout.trim().split('\n').pop()); } catch {}
    t.eq(j1 && j1.status, 'ok', 'keep-alive: first run ok');
    t.eq(j2 && j2.status, 'ok', 'keep-alive: second run ok');
    t.eq(j2 && j2.detail.reused, 1, 'keep-alive: second run reused the document');
    t.eq(j2 && j2.turns, 2, 'keep-alive: second run sees two turns');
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
});
