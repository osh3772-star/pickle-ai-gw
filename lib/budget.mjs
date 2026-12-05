// ai-gw · lib/budget.mjs — how much of a run's remaining time one recovery rung may spend.
//
// The failure this answers (25차, 2026-12-05 실측):
//   4 Neon (this account's default) answered nothing — one turn painted the app's
//   error card, another left ESY5D on the wire with no model-response element at
//   all for the whole completion cap. The ladder's first turn therefore spent
//   ~107 s of a 180 s run, and by the time the last rung (4 Hydrogen, the model
//   that DOES answer here) was reached, `fallbackModel`'s own "at least 30 s left"
//   guard refused to switch. The run ended F-TIMEOUT at 178 s with
//   `fallback_low_failed` — the one rung that works was never tried.
//
// The rule here is arithmetic, not judgement: every rung still to be tried gets a
// share of what is left, and the last rung is guaranteed a reserve big enough to
// finish (measured: Hydrogen took 12 s of waiting and ~11 s of mode/tab work).
// Rung 1 is deliberately NOT planned — a healthy answer may legitimately need the
// whole cap (README: 112 s at 16,000자); the early exit for a dead rung is the
// adapter's stall rule, which reads the page instead of guessing from time.
//
// Pure, so it is tested without a browser (tests/budget.test.mjs).

// What the last rung keeps for itself: a Hydrogen turn was measured at ~23 s end
// to end (mode switch included), so 45 s leaves room for a slower page without
// letting the earlier rungs believe the whole budget is theirs.
export const HYDROGEN_RESERVE_MS = 45000;

// The tail a run needs after the answer settles: extract, verdict, chat cleanup.
export const RUN_TAIL_MS = 8000;

// No rung is given less than this: a cap under 15 s cannot tell "no answer" from
// "not measured yet" and would turn the ladder into a coin toss.
export const MIN_RUNG_MS = 15000;

// planRungCap({leftMs, rungsLeft, fullCapMs}) -> milliseconds for THIS rung.
//   leftMs     : the run's remaining budget
//   rungsLeft  : rungs including this one (1 = the last thing we will try)
//   fullCapMs  : the run's own completion cap (never exceeded)
export function planRungCap({ leftMs = 0, rungsLeft = 1, fullCapMs = 120000, reserveMs = HYDROGEN_RESERVE_MS, tailMs = RUN_TAIL_MS, minMs = MIN_RUNG_MS } = {}) {
  const left = Math.max(0, Number(leftMs) || 0);
  const n = Math.max(1, Math.floor(Number(rungsLeft) || 1));
  const full = Math.max(10000, Number(fullCapMs) || 120000);
  if (n === 1) {
    // Last rung: whatever is left, minus what the answer still needs to be written.
    return Math.max(10000, Math.min(full, left - tailMs));
  }
  const share = Math.floor((left - reserveMs - tailMs) / n);
  return Math.max(minMs, Math.min(full, share));
}

// How long a rung may sit with NO model-response element at all before it is
// called dead (adapters/gemini.mjs's stall rule). A short prompt never takes this
// long when it is really generating (live 2026-12-05: the app's error card at
// ~3 s, a working Hydrogen turn at ~2 s), but a long paste does take longer to
// paint its first turn (README 18th loop: 16,000자 first token at 59 s), so the
// window grows with the prompt instead of being one number for every send.
export const STALL_BASE_MS = 45000;
export const STALL_PER_CHAR_MS = 10;
export const STALL_MAX_MS = 110000;

export function stallWindowMs(promptChars = 0, baseMs = STALL_BASE_MS, minMs = 15000) {
  const n = Math.max(0, Number(promptChars) || 0);
  const base = Math.max(minMs, Number(baseMs) || STALL_BASE_MS);
  const grown = base + Math.floor(n * STALL_PER_CHAR_MS);
  return Math.min(grown, Math.max(base, STALL_MAX_MS));
}
