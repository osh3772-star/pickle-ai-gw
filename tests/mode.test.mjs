// ai-gw · tests/mode.test.mjs — the mode button reader/matcher.
import { runSuite } from './lib/assert.mjs';
import {
  parseModeLabel,
  parseModelSpec,
  modeMatches,
  isModelOption,
  isReasoningOption,
  parseReasoningOption,
  looksLikeModel,
  normalizeReasoning,
  formatMode,
  reasoningLabel,
  modelSupportsReasoning,
  labelNamesModel,
  pillLevelOf,
  pillTokensFor,
} from '../lib/gemini-mode.mjs';

await runSuite('mode', async (t) => {
  // --- model spec
  const spec = parseModelSpec('4-neon');
  t.eq([spec.version, spec.name], ['4', 'neon'], 'spec: 4-neon splits into version+name');
  t.eq(parseModelSpec('4 Neon').version, '4', 'spec: space form accepted');
  t.eq(parseModelSpec('2.5-pro').name, 'pro', 'spec: 2.5-pro');
  t.eq(parseModelSpec('Neon').version, null, 'spec: versionless Neon');

  // --- label parsing
  const a = parseModeLabel('4 Neon\n높음');
  t.eq(a.model, { version: '4', name: 'neon' }, 'label: button text model');
  t.eq(a.reasoning, 'high', 'label: button text reasoning');

  const b = parseModeLabel('현재 4 Neon 높음 모드 사용 중');
  t.eq(b.reasoning, 'high', 'label: aria sentence reasoning');
  t.eq(b.model.version, '4', 'label: aria sentence version');

  const c = parseModeLabel('2.5 Pro · 자동');
  t.eq([c.model.version, c.model.name, c.reasoning], ['2.5', 'pro', 'auto'], 'label: pro + auto');

  const d = parseModeLabel('Gemini 4 Neon — 사고 수준: 높음');
  t.eq(d.reasoning, 'high', 'label: explicit 사고 수준');

  const e = parseModeLabel('3 Flash\n낮음');
  t.eq([e.model.name, e.reasoning], ['flash', 'low'], 'label: flash low');

  t.eq(parseModeLabel('').model, null, 'label: empty has no model');

  // --- matching
  const strict = modeMatches(parseModeLabel('4 Neon\n높음'), { model: '4-neon', reasoning: 'high' });
  t.ok(strict.ok, 'match: exact 4 Neon 높음');

  const versionless = parseModeLabel('Neon\n높음');
  t.ok(!modeMatches(versionless, { model: '4-neon', reasoning: 'high' }).ok, 'match: versionless is not trusted by default');
  t.ok(modeMatches(versionless, { model: '4-neon', reasoning: 'high', strictVersion: false }).ok, 'match: versionless allowed when opted in');
  t.ok(modeMatches(versionless, { model: '4-neon', reasoning: 'high', strictVersion: false }).warnings.includes('model_version_unknown'), 'match: versionless warns');

  const wrongModel = modeMatches(parseModeLabel('2.5 Pro\n자동'), { model: '4-neon', reasoning: 'high' });
  t.ok(!wrongModel.ok, 'match: wrong model rejected');
  t.ok(wrongModel.reasons.includes('model_name'), 'match: wrong model reason');
  t.ok(wrongModel.reasons.includes('reasoning_level'), 'match: wrong reasoning reason');

  const wrongLevel = modeMatches(parseModeLabel('4 Neon\n낮음'), { model: '4-neon', reasoning: 'high' });
  t.ok(!wrongLevel.ok && wrongLevel.reasons.includes('reasoning_level'), 'match: 4 Neon 낮음 rejected');

  const auto = modeMatches(parseModeLabel('4 Neon\n자동'), { model: '4-neon', reasoning: 'high' });
  t.ok(!auto.ok, 'match: 자동 is not 높음');

  // 4.0 vs 4 must not be treated as different majors
  t.ok(modeMatches(parseModeLabel('4.0 Neon\n높음'), { model: '4-neon', reasoning: 'high' }).ok, 'match: 4.0 satisfies 4');

  // --- option matching
  t.ok(isModelOption('4 Neon\n가장 강력한 사고', '4-neon'), 'option: 4 Neon row matches');
  t.ok(!isModelOption('4 Flash\n빠른 응답', '4-neon'), 'option: 4 Flash row does not');
  t.ok(!isModelOption('2.5 Pro\n복잡한 작업', '4-neon'), 'option: 2.5 Pro row does not');
  t.ok(!isModelOption('Neon\n최신', '4-neon'), 'option: versionless row is not accepted as 4 Neon');
  t.ok(looksLikeModel('2.5 Pro\n최고 성능 model'), 'option: a model row is recognised as a model');
  t.ok(!looksLikeModel('모델 선택'), 'option: a submenu entry is not a model row');

  t.ok(isReasoningOption('높음\n깊은 사고', 'high'), 'option: 높음 row');
  t.ok(isReasoningOption('사고 수준: 높음', 'high'), 'option: 사고 수준 높음 row');
  t.ok(isReasoningOption('High', 'high'), 'option: High row');
  t.ok(!isReasoningOption('보통\n균형', 'high'), 'option: 보통 row rejected');
  t.ok(!isReasoningOption('낮음\n빠른 응답', 'high'), 'option: 낮음 row rejected');
  t.ok(!isReasoningOption('높은 성능 모델', 'high'), 'option: prose with 높은 rejected');
  t.ok(isReasoningOption('높음: 복잡한 작업에 적합, 보통보다 느림', 'high'), 'option: label before a colon wins over the description');
  t.ok(!isReasoningOption('복잡한 작업에 적합, 보통보다 느림', 'high'), 'option: description-only row rejected');
  t.ok(!isReasoningOption('보통: 균형', 'high'), 'option: another level before a colon rejected');

  // --- 2026-11 UI: the pill carries the model name only ("Neon"), the menu row
  // carries the version ("4 Neon") and the level sits in a 사고 수준 submenu.
  const pill2 = parseModeLabel('Neon\n높음');
  t.eq(pill2.model, { version: null, name: 'neon' }, 'v2 pill: model name without version');
  t.eq(pill2.reasoning, 'high', 'v2 pill: level on the second line');
  t.ok(
    modeMatches(pill2, { model: '4-neon', reasoning: 'high' }).reasons.includes('model_version_unknown'),
    'v2 pill: version-less pill needs the menu'
  );
  const pill2aria = parseModeLabel('모드 선택 도구 열기, 현재 Neon 높음 모드 사용 중');
  t.eq([pill2aria.model.name, pill2aria.model.version, pill2aria.reasoning], ['neon', null, 'high'], 'v2 pill: aria sentence parses without a version');

  const neonRow = parseModeLabel('심층 분석\n4 Neon\n신규');
  t.eq([neonRow.model.version, neonRow.model.name], ['4', 'neon'], 'v2 row: 심층 분석 4 Neon 신규 carries the version');
  t.ok(isModelOption('심층 분석\n4 Neon\n신규', '4-neon'), 'v2 row: matches 4 Neon');
  t.ok(!isModelOption('자동 모드\n사용자의 요구에 맞게 조정', '4-neon'), 'v2 row: 자동 모드 is not a model row');
  t.ok(!looksLikeModel('자동 모드\n사용자의 요구에 맞게 조정'), 'v2 row: 자동 모드 is not treated as a model');

  t.eq(parseReasoningOption('높음\n매우 철저함'), 'high', 'v2 level row: 높음/매우 철저함');
  t.eq(parseReasoningOption('보통\n균형 잡힌 깊이'), 'standard', 'v2 level row: 보통');
  t.eq(parseReasoningOption('낮음\n속도 및 효율성'), 'low', 'v2 level row: 낮음');
  t.eq(parseReasoningOption(' 높음 매우 철저함'), '', 'v2 level row: the closed submenu\'s one-line form is not a level label');
  t.eq(parseReasoningOption('사고 수준'), '', 'v2 level row: the submenu entry itself is not a level');
  t.eq(parseReasoningOption('심층 분석\n4 Neon\n신규'), '', 'v2 level row: a model row is not a level');
  t.ok(isReasoningOption('높음\n매우 철저함', 'high'), 'v2 option: 높음 row matches high');
  t.ok(!isReasoningOption('낮음\n속도 및 효율성', 'high'), 'v2 option: 낮음 row rejected for high');

  // --- 21차(2026-12-02): `4 Hydrogen` — the model that still answered while
  // `4 Neon` drew its error card on every level. The run has to be able to name
  // it and to pin it.
  const hspec = parseModelSpec('4-hydrogen');
  t.eq([hspec.version, hspec.name, hspec.label], ['4', 'hydrogen', '4 Hydrogen'], 'hydrogen: 4-hydrogen parses to "4 Hydrogen"');
  t.eq(parseModelSpec('hydrogen').name, 'hydrogen', 'hydrogen: versionless name parses');
  t.eq(parseModelSpec('4 Hydrogen').version, '4', 'hydrogen: space form accepted');
  const pillH = parseModeLabel('모드 선택 도구 열기, 현재 Hydrogen 모드 사용 중');
  t.eq([pillH.model.name, pillH.model.version, pillH.reasoning], ['hydrogen', null, null], 'hydrogen: live pill paints the name only, no level');
  t.ok(isModelOption('일상생활 지원\n4 Hydrogen', '4-hydrogen'), 'hydrogen: the menu row matches 4 Hydrogen');
  t.ok(!isModelOption('일상생활 지원\n4 Hydrogen', '4-neon'), 'hydrogen: the Hydrogen row is not 4 Neon');
  t.ok(!isModelOption('심층 분석\n4 Neon\n신규', '4-hydrogen'), 'hydrogen: the Neon row is not Hydrogen');
  t.eq(parseModeLabel('일상생활 지원\n4 Hydrogen').model, { version: '4', name: 'hydrogen' }, 'hydrogen: menu row carries the version');

  // --- 22차(2026-12-02): live, `4 Hydrogen` DOES have a 사고 수준 row (same
  // 낮음/보통/높음 as Neon; `높음` moved the pill to `현재 Hydrogen 높음 모드 사용
  // 중`). The 21차 code mistook the pill's 낮음 omission for "this model has no
  // level", and that is the bug this block pins shut.
  t.ok(modelSupportsReasoning('4-hydrogen'), 'hydrogen: has a 사고 수준 row like every other model');
  t.ok(modelSupportsReasoning('4-neon'), 'reasoning: Neon still has a level');
  t.ok(modelSupportsReasoning('2.5-pro'), 'reasoning: Pro still has a level');
  t.ok(
    modeMatches(pillH, { model: '4-hydrogen', reasoning: 'low', attested: { model: '일상생활 지원\n4 Hydrogen' } }).ok,
    'hydrogen: 4 Hydrogen with the level omitted reads as 낮음'
  );
  const hHigh = parseModeLabel('모드 선택 도구 열기, 현재 Hydrogen 높음 모드 사용 중');
  t.eq(hHigh.reasoning, 'high', 'hydrogen: the pill paints the level when it is not 낮음');
  t.ok(
    modeMatches(hHigh, { model: '4-hydrogen', reasoning: 'high', attested: { model: '일상생활 지원\n4 Hydrogen' } }).ok,
    'hydrogen: Hydrogen 높음 is what --model 4-hydrogen --reasoning high asks for'
  );
  t.ok(!modeMatches(hHigh, { model: '4-hydrogen', reasoning: 'low' }).ok, 'hydrogen: Hydrogen 높음 is not 낮음');
  t.ok(
    !modeMatches(pillH, { model: '4-hydrogen', reasoning: 'high', attested: { model: '일상생활 지원\n4 Hydrogen' } }).ok,
    'hydrogen: a level-less Hydrogen pill is no proof of 높음'
  );
  const pinnedH = modeMatches(parseModeLabel('Hydrogen'), { model: '4-hydrogen', reasoning: '', attested: { model: '일상생활 지원\n4 Hydrogen' } });
  t.ok(pinnedH.ok, 'hydrogen: a version-less pill passes with no level when the run clicked the row');
  t.eq(formatMode(pinnedH.parsed), '4 Hydrogen', 'hydrogen: the verdict names the model the row carried');

  // --- 22차: `4 카본` is a real row in the picker, locked on this Pro account
  // (자물쇠). It must be nameable (a row the parser cannot name is a row a menu
  // read misreads) and must never satisfy a request for another model.
  t.eq([parseModelSpec('4-carbon').version, parseModelSpec('4-carbon').name], ['4', 'carbon'], 'carbon: 4-carbon parses');
  t.eq(parseModelSpec('4 카본').name, 'carbon', 'carbon: the Korean form parses too');
  t.ok(isModelOption('코드 및 복잡한 작업\n4 카본', '4-carbon'), 'carbon: the picker row matches 4 Carbon');
  t.ok(looksLikeModel('코드 및 복잡한 작업\n4 카본'), 'carbon: the row is a model row, not a submenu entry');
  t.ok(!isModelOption('코드 및 복잡한 작업\n4 카본', '4-neon'), 'carbon: the locked row is not 4 Neon');
  t.ok(modeMatches(parseModeLabel('코드 및 복잡한 작업\n4 카본'), { model: '4-neon' }).reasons.includes('model_name'), 'carbon: a page stuck on Carbon is never accepted as Neon');
  t.ok(modelSupportsReasoning('4-carbon'), 'carbon: the row carries levels as well');

  // --- 21차(2026-12-02): the pill lost the version (live: "모드 선택 도구 열기,
  // 현재 Neon 모드 사용 중", menu read gave nothing, strict=1 → F-MODEL
  // model_version_unknown even though the click was right).
  const clicked = { model: '심층 분석\n4 Neon\n신규' };
  const attested = modeMatches(pill2, { model: '4-neon', reasoning: 'high', attested: clicked });
  t.ok(attested.ok, 'attest: version-less pill + the clicked 4 Neon row passes under strict');
  t.ok(attested.warnings.includes('model_version_from_click'), 'attest: the verdict says where the version came from');
  t.eq(attested.parsed.model.version, '4', 'attest: the effective mode carries the version');
  t.ok(
    !modeMatches(pill2, { model: '4-neon', reasoning: 'high', attested: { model: '일상생활 지원\n4 Hydrogen' } }).ok,
    'attest: a row for another model attests nothing'
  );
  t.ok(
    !modeMatches(pill2, { model: '4-neon', reasoning: 'high', attested: { model: 'Neon\n최신' } }).ok,
    'attest: a version-less row attests nothing'
  );
  t.ok(!modeMatches(pill2, { model: '4-neon', reasoning: 'high' }).ok, 'attest: without a click the strict rule is unchanged');
  t.ok(
    !modeMatches(parseModeLabel('Neon\n낮음'), { model: '4-neon', reasoning: 'high', attested: clicked }).ok,
    'attest: the version cannot hide a wrong level'
  );

  // --- 22차(2026-12-02): the pill drops the level when it is 낮음 (`Neon`,
  // `Hydrogen`). Reading that as "level unknown" is what ended every run in the
  // default state as F-MODEL/reasoning_unknown — Hydrogen was only where it was
  // first noticed.
  const lowPill = parseModeLabel('모드 선택 도구 열기, 현재 Neon 모드 사용 중');
  t.eq(lowPill.reasoning, null, 'low pill: no level painted');
  const implied = modeMatches(lowPill, { model: '4-neon', reasoning: 'low', attested: clicked });
  t.ok(implied.ok, 'low pill: asked 낮음 + no level painted = a match');
  t.ok(implied.warnings.includes('reasoning_low_implied'), 'low pill: the verdict says the level was implied');
  t.eq(implied.parsed.reasoning, 'low', 'low pill: the effective mode carries 낮음');
  t.eq(formatMode(implied.parsed), '4 Neon · 낮음', 'low pill: the verdict mode names 낮음');
  t.ok(
    !modeMatches(lowPill, { model: '4-neon', reasoning: 'high', attested: clicked }).ok,
    'low pill: the omission is not evidence for 높음'
  );
  t.ok(
    modeMatches(lowPill, { model: '4-neon', reasoning: 'high' }).reasons.includes('reasoning_unknown'),
    'low pill: asking 높음 with no level on the pill still needs the menu'
  );
  t.ok(
    !modeMatches({ model: { version: '4', name: 'neon' }, reasoning: null, raw: 'Neon 자동 모드' }, { model: '4-neon', reasoning: 'low' }).ok,
    'low pill: a pill that mentions 자동 is never read as 낮음'
  );
  t.ok(
    !modeMatches({ model: null, reasoning: null, raw: '' }, { model: '4-neon', reasoning: 'low' }).ok,
    'low pill: no model, no implication (the model has to be named)'
  );

  // --- reasoning aliases
  t.eq(normalizeReasoning('높음'), 'high', 'reason: 높음 alias');
  t.eq(normalizeReasoning('HIGH'), 'high', 'reason: HIGH alias');
  t.eq(normalizeReasoning('보통'), 'standard', 'reason: 보통 alias');
  t.eq(normalizeReasoning('자동'), 'auto', 'reason: 자동 alias');
  t.eq(normalizeReasoning('turbo'), '', 'reason: unknown is empty');
  t.eq(reasoningLabel('high'), '높음', 'reason: high label is Korean UI text');
  t.eq(formatMode(parseModeLabel('4 Neon\n높음')), '4 Neon · 높음', 'format: verdict mode string');
  t.eq(formatMode(parseModeLabel('2.5 Pro\n자동')), '2.5 Pro · 자동', 'format: another model');
  t.eq(formatMode(parseModeLabel('아무 말')), '', 'format: unparseable is empty');

  // --- the answer-wait cap follows the caller's --timeout (20차, 2026-12-02)
  // Live: `--timeout 300` still stopped at 112 s because the adapter kept its
  // 120 s default. The CLI now passes `ctx.completionCapMs` = max(120 s, budget − 60 s).
  const { GeminiAdapter } = await import('../adapters/gemini.mjs');
  const capOf = (ctx, env) => {
    const saved = process.env.AI_GW_COMPLETION_MS;
    if (env === undefined) delete process.env.AI_GW_COMPLETION_MS;
    else process.env.AI_GW_COMPLETION_MS = String(env);
    try {
      const a = new GeminiAdapter({ ...ctx, deadline: Date.now() + 1000, log: () => {} });
      return a.completionCapMs;
    } finally {
      if (saved === undefined) delete process.env.AI_GW_COMPLETION_MS;
      else process.env.AI_GW_COMPLETION_MS = saved;
    }
  };
  t.eq(capOf({ completionCapMs: 240000 }), 240000, 'cap: a raised --timeout reaches the answer wait');
  t.eq(capOf({ completionCapMs: 120000 }), 120000, 'cap: the default stays 120 s');
  t.eq(capOf({ completionCapMs: 240000 }, 24000), 24000, 'cap: AI_GW_COMPLETION_MS still wins (tests pin it)');
  t.eq(capOf({}), 120000, 'cap: no ctx value and no env is the historical 120 s');

  // --- 25차(2026-12-05): reading a pill whose level row did not take
  const PILL_HIGH = 'Hydrogen\n높음 모드 선택 도구 열기, 현재 Hydrogen 높음 모드 사용 중';
  const PILL_LOW = 'Hydrogen\n모드 선택 도구 열기, 현재 Hydrogen 모드 사용 중';
  t.eq(labelNamesModel(PILL_HIGH, '4-hydrogen'), true, 'pill: the model name is in the label');
  t.eq(labelNamesModel(PILL_HIGH, '4-neon'), false, 'pill: another model is not');
  t.eq(labelNamesModel('Neon\n높음 모드 선택 도구 열기, 현재 Neon 높음 모드 사용 중', '4-neon'), true, 'pill: Neon');
  t.eq(labelNamesModel('하이드로젠', '4-hydrogen'), true, 'pill: the Korean name counts');
  t.eq(labelNamesModel('', '4-hydrogen'), false, 'pill: empty is no');
  t.eq(pillLevelOf(PILL_HIGH), 'high', 'pill: 높음 is high');
  t.eq(pillLevelOf(PILL_LOW), 'low', 'pill: an omitted level is 낮음 (2026-12 rule)');
  t.eq(pillLevelOf('Neon\n보통 모드 선택 도구 열기'), 'standard', 'pill: 보통 is standard');

  // --- 26차(2026-12-10): what a readback waits for before it believes the pill
  const highTok = pillTokensFor({ model: '4-neon', reasoning: 'high' });
  t.ok(new RegExp(highTok.model, 'i').test('Neon / 현재 Neon 모드 사용 중'), 'tokens: Neon names the model');
  t.ok(new RegExp(highTok.model, 'i').test('네온'), 'tokens: the Korean name too');
  t.ok(!new RegExp(highTok.model, 'i').test('Hydrogen / 현재 Hydrogen 모드 사용 중'), 'tokens: another model does not');
  t.ok(new RegExp(highTok.level, 'i').test('Neon / 높음'), 'tokens: 높음 satisfies the level');
  t.ok(!new RegExp(highTok.level, 'i').test('Neon'), 'tokens: a level-less pill does not');
  t.eq(highTok.negate, '', 'tokens: 높음 needs no negative rule');

  const lowTok = pillTokensFor({ model: '4-hydrogen', reasoning: 'low' });
  t.ok(new RegExp(lowTok.model, 'i').test('Hydrogen / 현재 Hydrogen 모드 사용 중'), 'tokens(low): the model is named');
  t.eq(lowTok.level, '', 'tokens(low): 낮음 is never painted, so there is no level word to wait for');
  t.ok(new RegExp(lowTok.negate, 'i').test('Neon 높음'), 'tokens(low): another level on the pill means not yet');
  t.ok(!new RegExp(lowTok.negate, 'i').test('Neon / 모드 선택 도구 열기, 현재 Neon 모드 사용 중'), 'tokens(low): a level-less pill is ready');

  const proTok = pillTokensFor({ model: '2.5-pro', reasoning: 'auto' });
  t.ok(new RegExp(proTok.model, 'i').test('2.5 Pro'), 'tokens: Pro');
  t.ok(new RegExp(proTok.level, 'i').test('2.5 Pro 자동'), 'tokens: 자동 is the level word');

  // --- 26차 wiring: the readback and the post-reload read go through the waiter
  // (the behaviour itself is pinned by the integration `pill-lag` cases; this
  // catches a future edit that quietly turns either back into a single probe).
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../adapters/gemini.mjs', import.meta.url), 'utf8');
  t.ok(/async waitPillFor\(phaseName, \{ tokens/.test(src), 'wiring: the pill waiter exists');
  t.ok(/mode_readback:' \+ attempt, wanted, attested, \{ wait:/.test(src), 'wiring: the readback waits for the paint');
  t.ok(/mode_read_after_reload', wanted, null, \{ wait:/.test(src), 'wiring: the pill-late retry polls instead of reading once');
});
