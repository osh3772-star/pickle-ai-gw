// ai-gw · lib/gemini-mode.mjs
//
// Reading and comparing the Gemini mode button. Pure functions only: the page
// hands us strings ("4 Neon\n높음", "현재 Neon 높음 모드 사용 중", "2.5 Pro 자동")
// and this module decides whether that is the mode the caller asked for.
//
// Everything here is string logic on purpose. The expensive mistakes in a model
// switch are not transport failures, they are misreadings: "4 Neon" accepted as
// "Neon" while the reasoning level is 자동, or 자동 accepted because the word
// "높음" appeared in a *description* of a different option. Those are testable
// without a browser, and tests/gemini-mode.test.mjs pins them.

export const DEFAULT_MODEL = '4-neon';
export const DEFAULT_REASONING = 'high';

const REASONING_ALIASES = {
  high: ['high', '높음', '높게', '깊게'],
  standard: ['standard', '보통', '기본', '중간'],
  low: ['low', '낮음', '최소', '빠르게'],
  auto: ['auto', '자동', '동적', 'adaptive'],
};

export function normalizeReasoning(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (!v) return '';
  for (const [canon, list] of Object.entries(REASONING_ALIASES)) {
    if (list.some((a) => a === v)) return canon;
  }
  // "사고 수준 높음" / "thinking=high" style input
  for (const [canon, list] of Object.entries(REASONING_ALIASES)) {
    if (list.some((a) => new RegExp('(^|[^a-z가-힣])' + escapeRe(a) + '($|[^a-z가-힣])', 'i').test(v))) return canon;
  }
  return '';
}

export function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// "4-neon" | "4 Neon" | "Neon" | "2.5-pro" -> {version, name, label, aliases}
export function parseModelSpec(spec) {
  const raw = String(spec ?? '').trim();
  const m = raw.match(/(\d+(?:\.\d+)?)?\s*[-_. ]?\s*(neon|네온|flash|pro(?:\s*exp)?|ultra|hydrogen|carbon|카본)/i);
  if (!m) {
    return { raw, version: null, name: raw.toLowerCase().replace(/\s+/g, '-'), label: raw, aliases: [raw] };
  }
  const name = canonicalModelName(m[2]);
  const version = m[1] || null;
  const cap = name ? name.charAt(0).toUpperCase() + name.slice(1) : name;
  const label = [version, name].filter(Boolean).join(' ').replace(/\b\w/g, (c) => c.toUpperCase());
  return {
    raw,
    version,
    name,
    label: name === 'neon' ? (version ? 'Gemini ' + version + ' Neon' : 'Neon') : [version, cap].filter(Boolean).join(' '),
    aliases: [
      [version, name].filter(Boolean).join(' '),
      [version, name].filter(Boolean).join('-'),
      [version, cap].filter(Boolean).join(' '),
      name,
      'Gemini ' + [version, name].filter(Boolean).join(' '),
    ],
  };
}

function canonicalModelName(word) {
  const w = String(word || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (w === '네온') return 'neon';
  if (w === '카본') return 'carbon';
  if (w.startsWith('pro')) return 'pro';
  return w;
}

// `hydrogen` added 21차(2026-12-02): the 2026-12 UI's second row is
// `일상생활 지원 / 4 Hydrogen`. It is the model that still answered while
// `4 Neon` returned the app's error card on every level, so the gateway has to
// be able to name it (the fallback ladder's last rung). `carbon` added 22차:
// `코드 및 복잡한 작업 / 4 카본` is a real row in the same picker, and a row the
// parser cannot name is a row a menu read mistakes for something else.
const MODEL_WORDS = 'neon|네온|flash|pro(?:\\s*exp)?|ultra|hydrogen|carbon|카본';

// Which models expose a 사고 수준 row.
//
// 22차(2026-12-02) — the 21차 line here was backwards. Measured live with
// `4 Hydrogen` selected: the picker's `사고 수준` row was still there, its submenu
// opened with the same three levels (낮음/보통/높음), and choosing `높음` moved the
// pill to `현재 Hydrogen 높음 모드 사용 중`. So Hydrogen has a level like every
// other model; what fed the 21차 misreading was the *pill*, which drops the
// level when it is 낮음 (`Neon`, `Hydrogen`) — see modeMatches(). The level is
// one global setting, not per model: changing it on Hydrogen and then switching
// to Neon leaves `Neon 높음`.
//
// `4 카본` is listed because it is a level-bearing model row too, but it is
// locked on a Pro account (자물쇠): it can be named and read, never relied on.
const REASONING_MODELS = new Set(['neon', 'flash', 'pro', 'ultra', 'hydrogen', 'carbon']);

export function modelSupportsReasoning(model) {
  const spec = parseModelSpec(model);
  return REASONING_MODELS.has(spec.name);
}

// Which model and reasoning level does this button label describe?
export function parseModeLabel(text) {
  const raw = String(text ?? '');
  const flat = raw.replace(/\s+/g, ' ').trim();

  let model = null;
  const m1 = flat.match(new RegExp('(\\d+(?:\\.\\d+)?)\\s*[-_. ]?\\s*(' + MODEL_WORDS + ')', 'i'));
  const m2 = flat.match(new RegExp('(' + MODEL_WORDS + ')\\s*' + '(\\d+(?:\\.\\d+)?)', 'i'));
  if (m1) model = { version: m1[1], name: canonicalModelName(m1[2]), pos: m1.index };
  else if (m2) model = { version: m2[2], name: canonicalModelName(m2[1]), pos: m2.index };
  else {
    const m3 = flat.match(new RegExp('(' + MODEL_WORDS + ')', 'i'));
    if (m3) model = { version: null, name: canonicalModelName(m3[1]), pos: m3.index };
  }

  let reasoning = null;
  const explicit = flat.match(
    /(?:사고\s*수준|thinking\s*level|reasoning(?:\s*level)?|level)\s*[:·=‑-]?\s*(높음|보통|낮음|자동|최소|높게|깊게|high|standard|low|auto)/i
  );
  if (explicit) reasoning = normalizeReasoning(explicit[1]);
  if (!reasoning) {
    // No "level:" prefix — take the earliest standalone token after the model.
    let best = null;
    for (const [canon, list] of Object.entries(REASONING_ALIASES)) {
      for (const a of list) {
        const re = new RegExp('(^|[^a-z가-힣])' + escapeRe(a) + '($|[^a-z가-힣])', 'gi');
        let hit;
        while ((hit = re.exec(flat))) {
          const at = hit.index + hit[1].length;
          if (model && at < model.pos) continue;
          if (!best || at < best.at) best = { canon, at };
        }
      }
    }
    if (best) reasoning = best.canon;
  }

  return {
    raw: flat,
    model: model ? { version: model.version, name: model.name } : null,
    reasoning,
  };
}

function versionMatches(parsed, target) {
  if (!target) return true;
  if (!parsed) return false;
  const a = String(parsed).trim();
  const b = String(target).trim();
  if (a === b) return true;
  if (/^\d+$/.test(a) && /^\d+\.\d+$/.test(b)) return b.split('.')[0] === a;
  if (/^\d+\.\d+$/.test(a) && /^\d+$/.test(b)) return a.split('.')[0] === b;
  return a.split('.')[0] === b.split('.')[0];
}

// Does the parsed state satisfy the requested model + reasoning?
// `strictVersion:false` lets a version-less label ("Neon 높음") pass with a
// warning — used only where the caller opted in.
//
// `attested` = the menu row this run itself just clicked (`{model: '심층 분석\n4 Neon'}`).
// 2026-12 UI: the pill paints only the model NAME and the level (`Neon\n보통`),
// the version (`4`) lives on the menu row and is gone from the screen once the
// picker closes. A version the run read off the row it clicked is not a guess,
// so a version-less pill is accepted when the clicked row names the requested
// version — with `model_version_from_click` as evidence. The menu readback is
// still tried first (readModeState); this only keeps a UI that no longer paints
// the version from turning into `F-MODEL` after a click that was correct.
export function modeMatches(parsed, { model = DEFAULT_MODEL, reasoning = DEFAULT_REASONING, strictVersion = true, attested = null } = {}) {
  const target = parseModelSpec(model);
  const reasons = [];
  const warnings = [];
  let effective = parsed;

  if (!parsed || !parsed.model) reasons.push('model_unknown');
  else {
    if (parsed.model.name !== target.name) reasons.push('model_name');
    if (target.version) {
      if (!parsed.model.version) {
        const clicked = !!(attested && attested.model && parsed.model.name === target.name && isModelOption(attested.model, model));
        if (clicked) {
          warnings.push('model_version_from_click');
          effective = { ...parsed, model: { ...parsed.model, version: String(target.version) } };
        } else if (strictVersion) reasons.push('model_version_unknown');
        else warnings.push('model_version_unknown');
      } else if (!versionMatches(parsed.model.version, target.version)) {
        reasons.push('model_version');
      }
    }
  }

  const want = normalizeReasoning(reasoning);
  if (want) {
    if (!parsed || !parsed.reasoning) {
      // 2026-12 UI, measured live 2026-12-02: the pill paints the level only when
      // it is NOT 낮음 — `Neon 높음`, but plain `Neon` for 낮음 (and `Hydrogen` for
      // Hydrogen at 낮음). A pill that names the model and paints no level
      // therefore reads as 낮음, not as "this model has no level". Without this,
      // every run in the default state ended `F-MODEL / reasoning_unknown`
      // (that is what 21차 blamed on Hydrogen having no 사고 수준 row).
      // The implication is a convention, so it is recorded as a warning; the
      // adapter confirms it against the menu's own selected 사고 수준 row when it
      // can (readModeState → `reasoning_from_menu`).
      if (want === 'low' && parsed && parsed.model && !/(^|[^a-z가-힣])(자동|auto|동적)($|[^a-z가-힣])/i.test(String(parsed.raw || ''))) {
        warnings.push('reasoning_low_implied');
        effective = { ...effective, reasoning: 'low' };
      } else {
        reasons.push('reasoning_unknown');
      }
    } else if (parsed.reasoning !== want) reasons.push('reasoning_level');
  }

  return { ok: reasons.length === 0, reasons, warnings, target, parsed: effective };
}

// Does this option name a model at all? Used to avoid treating a model row as
// a "모델 선택" submenu entry (and vice versa) when descending a menu.
export function looksLikeModel(text) {
  return !!(parseModeLabel(text) && parseModeLabel(text).model);
}

// Is this menu option the model we want?
export function isModelOption(text, model = DEFAULT_MODEL) {
  const target = parseModelSpec(model);
  const parsed = parseModeLabel(text);
  if (!parsed.model) return false;
  if (parsed.model.name !== target.name) return false;
  if (!target.version) return true;
  if (!parsed.model.version) return false;
  return versionMatches(parsed.model.version, target.version);
}

const LEVEL_TOKENS = {
  high: ['높음', '높게', '깊게', 'high'],
  standard: ['보통', '기본', '중간', 'standard'],
  low: ['낮음', '최소', '빠르게', 'low'],
  auto: ['자동', '동적', 'auto'],
};

// Which reasoning level does this menu option name? '' when it is not one.
//
// The label is the first line up to a separator (':' '·' '(' '—'): real menus
// put the level there and the description after/under it, e.g.
//   "높음\n매우 철저함"               → high   (2026-11 UI, 사고 수준 submenu)
//   "높음\n복잡한 작업에 적합"        → high
//   "사고 수준: 높음"                 → high
//   "복잡한 작업에 적합, 보통보다 느림" → ''     (NOT a level row)
// Conservative by design: a row this cannot read is never clicked, which ends
// the run as F-MODEL instead of silently sending on the wrong level.
export function parseReasoningOption(text) {
  const raw = String(text ?? '');
  const lines = raw.split('\n').map((s) => s.trim()).filter(Boolean);
  if (!lines.length) return '';

  const stripped = lines[0].replace(
    /^(사고\s*수준|thinking\s*level|reasoning(?:\s*level)?)\s*[:·=‑-]?\s*/i,
    ''
  ).trim();
  if (!stripped) return '';
  const label = stripped.split(/[:·(—–]/)[0].trim();
  if (!label) return '';

  const lab = label.toLowerCase();
  for (const [canon, tokens] of Object.entries(LEVEL_TOKENS)) {
    if (tokens.some((tok) => tok.toLowerCase() === lab)) return canon;
  }
  return '';
}

// Is this menu option a reasoning-level choice for `level`?
export function isReasoningOption(text, level = DEFAULT_REASONING) {
  const want = normalizeReasoning(level);
  if (!want) return false;
  const got = parseReasoningOption(text);
  if (got) return got === want;

  // A prefixed form on the same line ("thinking level: high").
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  const prefixed = new RegExp(
    '(?:사고\\s*수준|thinking\\s*level|reasoning(?:\\s*level)?)\\s*[:·=‑-]?\\s*(' +
      LEVEL_TOKENS[want].map(escapeRe).join('|') +
      ')',
    'i'
  );
  return prefixed.test(flat);
}

// Canonical, compact rendering of a parsed mode for verdicts:
//   "4 Neon · 높음" — what the run was actually pinned to.
export function formatMode(parsed) {
  const p = parsed || {};
  const m = p.model;
  if (!m) return '';
  const name = m.name ? m.name.charAt(0).toUpperCase() + m.name.slice(1) : '';
  const model = [m.version, name].filter(Boolean).join(' ');
  const level = p.reasoning ? reasoningLabel(p.reasoning) : '';
  return [model, level].filter(Boolean).join(' · ');
}

export function reasoningLabel(level) {
  const canon = normalizeReasoning(level) || level;
  return { high: '높음', standard: '보통', low: '낮음', auto: '자동' }[canon] || String(level);
}

// ---------------------------------------------------------------------------
// 25차(2026-12-05 실측). The last rung changes the MODEL, and the app does not
// always take the 사고 수준 row with it: live, three attempts clicked
// `일상생활 지원 4 Hydrogen` (taken — pill became `Hydrogen 높음`) and
// `낮음 / 속도 및 효율성` (ignored every time), so the run failed as
// `F-MODEL mode_not_applied` even though the model it needed was already on
// screen. These two readers let the caller tell "the model did not change" from
// "the model changed and the level did not", without guessing:
//
//   labelNamesModel('Hydrogen\n높음 모드 선택 도구 열기, …', '4-hydrogen') → true
//   pillLevelOf('Hydrogen\n높음 모드 선택 도구 열기, …') → 'high'
//   pillLevelOf('Hydrogen\n모드 선택 도구 열기, …') → 'low'   (omission rule)
export function labelNamesModel(label, spec) {
  const l = String(label ?? '').toLowerCase();
  if (!l) return false;
  const name = String(spec ?? '').toLowerCase().replace(/^\s*\d+(?:\.\d+)?\s*[-_. ]?\s*/, '');
  if (!name) return false;
  if (l.includes(name)) return true;
  const ko = { neon: '네온', hydrogen: '하이드로젠', carbon: '카본', flash: '플래시', pro: '프로' }[name];
  return !!(ko && l.includes(ko));
}

// Tokens that tell a waiter "the pill has painted the switch now".
//
// 26차(2026-12-10). Every readback used to be a single probe taken right after
// the click. The pill does not always carry the switch by then, so the run read
// the PREVIOUS mode and ended `F-MODEL mode_not_applied` on a switch that had in
// fact been applied (45차 실측: `4 Neon`을 눌렀는데 되읽기는 `Hydrogen`, 다음 런의
// 시작에는 `Neon`). Waiting inside the page needs a cheap yes/no, and these are
// it: the model NAME in either script, plus the level word when the pill paints
// one. `낮음` is never painted (the omission rule above), so for 낮음 the test is
// "the model is named and no other level is" — otherwise the stale `Neon 높음`
// would pass as `Neon` and the wait would be skipped.
//
//   pillTokensFor({model:'4-neon', reasoning:'high'}) → model 'neon|네온', level '높음|…'
//   pillTokensFor({model:'4-neon', reasoning:'low'})  → model 'neon|네온', negate '높음|…'
export function pillTokensFor({ model = DEFAULT_MODEL, reasoning = DEFAULT_REASONING } = {}) {
  const spec = parseModelSpec(model);
  const name = String(spec.name || '').toLowerCase();
  const ko = { neon: '네온', hydrogen: '하이드로젠', carbon: '카본', flash: '플래시', pro: '프로', ultra: '울트라' }[name];
  const modelRe = [name, ko].filter(Boolean).map(escapeRe).join('|');
  const want = normalizeReasoning(reasoning);
  const levelTokens = want ? REASONING_ALIASES[want] || [] : [];
  const levelRe = want && want !== 'low' ? levelTokens.map(escapeRe).join('|') : '';
  const others = Object.entries(REASONING_ALIASES)
    .filter(([canon]) => canon !== want)
    .flatMap(([, list]) => list)
    .map(escapeRe)
    .join('|');
  return { model: modelRe, level: levelRe, negate: want === 'low' ? others : '' };
}

// The level a pill/label is showing. The 2026-12 pill omits `낮음` entirely, so
// an omission means 낮음 — the same rule the mode matcher uses.
export function pillLevelOf(label) {
  const l = String(label ?? '');
  if (/높음|high/i.test(l)) return 'high';
  if (/보통|standard/i.test(l)) return 'standard';
  if (/낮음|low/i.test(l)) return 'low';
  if (/자동|auto/i.test(l)) return 'auto';
  return 'low';
}
