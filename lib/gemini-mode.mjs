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
  const m = raw.match(/(\d+(?:\.\d+)?)?\s*[-_. ]?\s*(neon|네온|flash|pro(?:\s*exp)?|ultra)/i);
  if (!m) {
    return { raw, version: null, name: raw.toLowerCase().replace(/\s+/g, '-'), label: raw, aliases: [raw] };
  }
  const name = canonicalModelName(m[2]);
  const version = m[1] || null;
  const label = [version, name].filter(Boolean).join(' ').replace(/\b\w/g, (c) => c.toUpperCase());
  return {
    raw,
    version,
    name,
    label: name === 'neon' ? (version ? 'Gemini ' + version + ' Neon' : 'Neon') : [version, name].filter(Boolean).join(' '),
    aliases: [
      [version, name].filter(Boolean).join(' '),
      [version, name].filter(Boolean).join('-'),
      name,
      'Gemini ' + [version, name].filter(Boolean).join(' '),
    ],
  };
}

function canonicalModelName(word) {
  const w = String(word || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (w === '네온') return 'neon';
  if (w.startsWith('pro')) return 'pro';
  return w;
}

const MODEL_WORDS = 'neon|네온|flash|pro(?:\\s*exp)?|ultra';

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
export function modeMatches(parsed, { model = DEFAULT_MODEL, reasoning = DEFAULT_REASONING, strictVersion = true } = {}) {
  const target = parseModelSpec(model);
  const reasons = [];
  const warnings = [];

  if (!parsed || !parsed.model) reasons.push('model_unknown');
  else {
    if (parsed.model.name !== target.name) reasons.push('model_name');
    if (target.version) {
      if (!parsed.model.version) {
        if (strictVersion) reasons.push('model_version_unknown');
        else warnings.push('model_version_unknown');
      } else if (!versionMatches(parsed.model.version, target.version)) {
        reasons.push('model_version');
      }
    }
  }

  const want = normalizeReasoning(reasoning);
  if (want) {
    if (!parsed || !parsed.reasoning) reasons.push('reasoning_unknown');
    else if (parsed.reasoning !== want) reasons.push('reasoning_level');
  }

  return { ok: reasons.length === 0, reasons, warnings, target };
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
