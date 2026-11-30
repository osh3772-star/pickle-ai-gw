// ai-gw · lib/compat.mjs
//
// "Is the daemon that is running the daemon this gateway was written for?"
//
// The one failure a liveness check cannot see: a daemon that is up, answers
// `status` with daemon=up, and simply has a different script surface than the
// one lib/cdp-bridge.mjs builds against (2026-11-30: ai-gw emitted
// `space.acquirePage`, the tree in /workspace/pickle-ultra offered
// `space.newPage/page/pages/finish`, and doctor still said ok — the run then
// died several phases in). So the surface ai-gw needs is kept as data
// (lib/daemon-contract.json) and compared with what the daemon actually
// exposes, before a run, through the daemon's own `run` channel.
//
// How the surface is read, in order of preference:
//   1. the daemon advertises it in `status` (`methods: {globals, space, page}`,
//      `protocol`, `version`) — then that list is the truth;
//   2. otherwise a read-only probe script asks the daemon object model:
//      `typeof taskSpace`, the space's own+prototype function names, and the
//      same for an already-open page. The probe never creates a page and never
//      calls into Chrome, so it cannot start a browser on its own; when no page
//      is open the page surface is reported as unverified rather than assumed.
//
// Judgement is method-based on purpose: a daemon that reports no version at all
// is still judged, because the names it does or does not offer are what breaks
// a run.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ContractError, STATUS } from './contract.mjs';
import { parseMarked } from './cdp-bridge.mjs';

export const CONTRACT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'daemon-contract.json');

// A name only this check uses, so finish() on it can never close a live run's page.
export const PROBE_SPACE = 'ai-gw:contract-probe';

export function loadContract(path = CONTRACT_PATH) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    throw new ContractError(STATUS.INTERNAL, 'contract_unreadable', { path, code: String((e && e.code) || e) });
  }
  let c;
  try {
    c = JSON.parse(raw);
  } catch (e) {
    throw new ContractError(STATUS.INTERNAL, 'contract_malformed', { path, error: String((e && e.message) || e).slice(0, 200) });
  }
  for (const k of ['globals', 'space', 'page']) {
    if (!Array.isArray(c[k])) throw new ContractError(STATUS.INTERNAL, 'contract_malformed', { path, field: k });
  }
  return c;
}

// The probe runs inside the daemon, so it is generated from the contract: one
// guarded `typeof` per global, and function-name collection that walks own
// properties *and* the prototype chain (the real daemon puts its methods on the
// class prototype; a plain object carries them on itself).
export function probeScript(contract, { spaceNames = [], probeSpace = PROBE_SPACE } = {}) {
  const globals = (contract.globals || []).filter((n) => typeof n === 'string' && /^[A-Za-z_$][\w$]*$/.test(n));
  const others = (spaceNames || []).filter((n) => typeof n === 'string' && n && n !== probeSpace);
  const globalLines = globals
    .map((n) => `try { __probe.globals[${JSON.stringify(n)}] = typeof ${n}; } catch (e) { __probe.globals[${JSON.stringify(n)}] = 'error'; }`)
    .join('\n');
  return `
const __probe = { globals: {}, space: null, page: null, spaceError: null, pageSource: null };
${globalLines}
const __methods = (obj) => {
  const names = new Set();
  for (let o = obj; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    let own = [];
    try { own = Object.getOwnPropertyNames(o); } catch (e) {}
    for (const n of own) { try { if (typeof obj[n] === 'function') names.add(n); } catch (e) {} }
  }
  return [...names].sort();
};
const __probeSpaceName = ${JSON.stringify(probeSpace)};
let __space = null;
try { __space = await taskSpace(__probeSpaceName); } catch (e) { __probe.spaceError = String((e && e.message) || e).slice(0, 300); }
if (__space) __probe.space = __methods(__space);
for (const __name of ${JSON.stringify(others)}) {
  if (__probe.page) break;
  try {
    const __s = await taskSpace(__name);
    const __ps = (__s && typeof __s.pages === 'function') ? (await __s.pages()) : [];
    if (__ps && __ps.length) { __probe.page = __methods(__ps[0]); __probe.pageSource = __name; }
  } catch (e) {}
}
if (__space) { try { await __space.finish({ keep: [] }); } catch (e) {} }
console.log('@@AI-GW@@' + JSON.stringify(__probe));
`;
}

// Read the daemon's surface. `status` is the parsed bridge.status() result when
// the caller already has one (doctor does); without it the probe uses whatever
// spaces the daemon reports, which is only used to find an open page.
export async function probeDaemon(bridge, { contract = loadContract(), status = null, timeoutMs = 6000 } = {}) {
  const parsed = (status && status.parsed) || null;
  const spaces = parsed && Array.isArray(parsed.spaces) ? parsed.spaces : [];
  const spaceNames = spaces.map((s) => (s && (s.name || s.id))).filter(Boolean).map(String);
  const res = await bridge.run(probeScript(contract, { spaceNames }), { timeoutMs });
  const probe = parseMarked(res.stdout);
  if (!probe) {
    throw new ContractError(STATUS.INCOMPAT, 'probe_no_result', {
      missing: ['run(script→@@AI-GW@@)'],
      code: res.code,
      stderr: String(res.stderr || '').slice(0, 300),
      fix: 'the daemon accepted a run but returned no marked result — its script surface is not the one ai-gw drives',
    });
  }
  return probe;
}

// "2026-11-30" vs "2026-11-29", "1.2.0" vs "1.10.0": numeric segments. A tag
// that is not made of numbers is treated as "ordering unknown" and never fails
// the check on its own — the method names still have to match.
export function versionAtLeast(actual, min) {
  const seg = (v) => String(v).trim().split(/[.\-+]/).map((x) => (/^\d+$/.test(x) ? Number(x) : NaN));
  const a = seg(actual);
  const b = seg(min);
  if (!(a.length && b.length && a.every((n) => !Number.isNaN(n)) && b.every((n) => !Number.isNaN(n)))) return true;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] === undefined ? 0 : a[i];
    const y = b[i] === undefined ? 0 : b[i];
    if (x !== y) return x > y;
  }
  return true;
}

// Compare contract ↔ daemon. Returns {ok, missing, unverified, ...}; `detail`
// is what doctor and the ask verdict carry, so it names the exact gap.
export function judge({ contract, status = null, probe = {} } = {}) {
  const parsed = (status && status.parsed) || null;
  const daemonProtocol = parsed ? (parsed.protocol || parsed.protocol_version || null) : null;
  const daemonVersion = parsed ? (parsed.version || parsed.ultra_version || null) : null;
  const advertised = parsed && parsed.methods && typeof parsed.methods === 'object' ? parsed.methods : null;

  const list = (name) => {
    if (advertised && Array.isArray(advertised[name])) return advertised[name].map(String);
    return Array.isArray(probe[name]) ? probe[name] : null;
  };

  const missing = [];
  const unverified = [];

  if (daemonProtocol && contract.protocol && String(daemonProtocol) !== String(contract.protocol)) {
    missing.push(`protocol(${daemonProtocol}!${contract.protocol})`);
  }
  if (daemonVersion && contract.min_ultra_version && !versionAtLeast(daemonVersion, contract.min_ultra_version)) {
    missing.push(`version(${daemonVersion}<${contract.min_ultra_version})`);
  }

  if (advertised && Array.isArray(advertised.globals)) {
    for (const g of contract.globals || []) if (!advertised.globals.includes(g)) missing.push('global.' + g);
  } else {
    for (const g of contract.globals || []) {
      const seen = (probe.globals || {})[g];
      if (seen !== 'function') missing.push('global.' + g + (seen && seen !== 'undefined' ? `(${seen})` : ''));
    }
  }

  const spaceList = list('space');
  if (spaceList) {
    for (const m of contract.space || []) if (!spaceList.includes(m)) missing.push('space.' + m);
  } else {
    unverified.push('space');
  }

  const pageList = list('page');
  if (pageList) {
    for (const m of contract.page || []) if (!pageList.includes(m)) missing.push('page.' + m);
  } else {
    unverified.push('page');
  }

  const fix = missing.length
    ? missingFix({ missing, contract, daemonProtocol, daemonVersion, spaceList, pageList, probe })
    : '';

  return {
    ok: missing.length === 0,
    missing,
    unverified,
    fix,
    protocol: { gateway: contract.protocol || null, daemon: daemonProtocol },
    version: { min_ultra: contract.min_ultra_version || null, daemon: daemonVersion },
    source: advertised ? 'status' : 'probe',
    space_present: spaceList,
    page_present: pageList,
    page_source: probe.pageSource || null,
    space_error: probe.spaceError || null,
  };
}

function missingFix({ missing, contract, daemonProtocol, daemonVersion, spaceList, pageList, probe }) {
  const parts = [];
  if (missing.some((m) => m.startsWith('protocol('))) {
    parts.push(`protocol: gateway speaks ${contract.protocol}, daemon reports ${daemonProtocol}`);
  }
  if (missing.some((m) => m.startsWith('version('))) {
    parts.push(`version: daemon ${daemonVersion} < min_ultra_version ${contract.min_ultra_version}`);
  }
  const names = missing.filter((m) => !m.startsWith('protocol(') && !m.startsWith('version('));
  if (names.length) {
    const has = (kind) => {
      const l = kind === 'space' ? spaceList : pageList;
      return l ? `${kind}={${l.join(',')}}` : `${kind}=unverified`;
    };
    parts.push(
      `missing ${names.join(', ')} — daemon offers ${has('space')} ${has('page')}` +
        (probe && probe.spaceError ? ` (probe error: ${probe.spaceError})` : '') +
        '; update pickle-ultra (or point ai-gw at the call the daemon actually offers)'
    );
  }
  return parts.join('; ');
}

// The object doctor and the ask verdict put in `detail`.
export function compatDetail(report) {
  return {
    missing: report.missing,
    unverified: report.unverified,
    protocol: report.protocol,
    version: report.version,
    source: report.source,
    space_present: report.space_present,
    page_present: report.page_present,
    page_source: report.page_source,
    fix: report.fix,
  };
}

// One line for the doctor check list.
export function compatLine(report) {
  if (report.ok) {
    return (
      `contract ok (${report.source})` +
      (report.unverified.length ? ` page=unverified(no open page)` : '') +
      ` protocol=${report.protocol.daemon || 'unreported'} version=${report.version.daemon || 'unreported'}`
    );
  }
  return (`missing: ${report.missing.join(', ')}` + (report.fix ? ` · ${report.fix}` : '')).slice(0, 900);
}

// Whole check in one call. A dead daemon surfaces as the bridge's own
// F-NET/daemon_down; only a live daemon with the wrong surface is F-INCOMPAT.
export async function checkCompat(bridge, { contract = null, status = null, timeoutMs = 6000 } = {}) {
  const c = contract || loadContract();
  const st = status || (await bridge.status({ timeoutMs }));
  const probe = await probeDaemon(bridge, { contract: c, status: st, timeoutMs });
  return judge({ contract: c, status: st, probe });
}
