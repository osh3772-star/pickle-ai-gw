// ai-gw · lib/contract.mjs
//
// The one vocabulary every layer of the gateway speaks: status codes, exit
// codes and the two output shapes (a single-line verdict for humans/scripts,
// and one JSON object for machines).
//
// Why a fixed status set instead of raw errors: the caller of a web gateway is
// usually another program, and what it must do next differs per failure —
// re-login (F-AUTH), fix the mode flag (F-MODEL), retry later (F-BUSY /
// F-TIMEOUT / F-NET) or fix its own arguments (F-BADARG). A free-form error
// string forces every caller to re-invent that classification.

export const STATUS = Object.freeze({
  OK: 'ok',
  AUTH: 'F-AUTH',
  MODEL: 'F-MODEL',
  TIMEOUT: 'F-TIMEOUT',
  BUSY: 'F-BUSY',
  NET: 'F-NET',
  BADARG: 'F-BADARG',
  // Additions beyond the seven the brief names. They are extensions, not
  // redefinitions: a caller that only knows the seven can treat them as "some
  // gateway-side failure" and still be correct.
  JS: 'F-JS',                 // the page script / adapter itself failed
  EMPTY: 'F-EMPTY',           // the response was there but had no text
  UNSUPPORTED: 'F-UNSUPPORTED_YET',
  INCOMPAT: 'F-INCOMPAT',     // the daemon is up but its surface is not the one lib/daemon-contract.json needs
  INTERNAL: 'F-INTERNAL',
});

export const EXIT = Object.freeze({
  ok: 0,
  'F-BADARG': 2,
  'F-BUSY': 4,
  'F-AUTH': 10,
  'F-MODEL': 11,
  'F-TIMEOUT': 12,
  'F-NET': 13,
  'F-JS': 14,
  'F-EMPTY': 15,
  'F-UNSUPPORTED_YET': 16,
  'F-INTERNAL': 17,
  'F-INCOMPAT': 18,
});

export function exitCodeFor(status) {
  return Object.prototype.hasOwnProperty.call(EXIT, status) ? EXIT[status] : 1;
}

export class ContractError extends Error {
  constructor(status, reason = '', detail = {}) {
    super(status + (reason ? ': ' + reason : ''));
    this.name = 'ContractError';
    this.status = status;
    this.reason = String(reason || '');
    this.detail = detail && typeof detail === 'object' ? detail : {};
  }
}

export function fail(status, reason, detail) {
  throw new ContractError(status, reason, detail);
}

export function asContractError(e, fallback = STATUS.INTERNAL) {
  if (e instanceof ContractError) return e;
  const msg = String((e && e.message) || e || 'unknown error');
  return new ContractError(fallback, 'uncaught', { error: msg.slice(0, 800) });
}

// A verdict value is bare when it cannot be confused with a separator; anything
// else is JSON-quoted so one line stays parseable by `awk`-style readers.
const BARE = /^[A-Za-z0-9._:@/+=,~-]+$/;
export function formatValue(v) {
  if (v === undefined || v === null) return '-';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  const s = String(v);
  if (s === '') return '""';
  return BARE.test(s) ? s : JSON.stringify(s);
}

export function verdictLine(dict) {
  const parts = [];
  for (const [k, v] of Object.entries(dict)) {
    if (v === undefined) continue;
    parts.push(k + '=' + formatValue(v));
  }
  return parts.join(' ');
}

export function resultJson(r) {
  const out = {
    ok: r.status === STATUS.OK,
    status: r.status,
    provider: r.provider,
    model: r.model,
    reasoning: r.reasoning,
    ms: r.ms,
  };
  if (r.reason) out.reason = r.reason;
  if (r.out) out.out = r.out;
  if (r.reused) out.reused = r.reused;
  if (r.chars !== undefined) out.chars = r.chars;
  if (r.turns !== undefined) out.turns = r.turns;
  if (r.recovered !== undefined) out.recovered = r.recovered;
  if (r.tries !== undefined) out.tries = r.tries;
  if (r.fallback) out.fallback = r.fallback;
  if (r.cleanup) out.cleanup = r.cleanup;
  if (r.deleted !== undefined) out.deleted = r.deleted;
  if (r.warnings && r.warnings.length) out.warnings = r.warnings;
  if (r.detail && Object.keys(r.detail).length) out.detail = r.detail;
  if (r.lines && r.lines.length) out.checks = r.lines;
  return out;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

// Remaining time on a deadline, or a ContractError once it is gone.
export function remaining(deadline, status, reason, detail) {
  const left = deadline - Date.now();
  if (left <= 0) fail(status, reason, { ...detail, deadline_ms: 0 });
  return left;
}
