#!/usr/bin/env node
// ai-gw · lib/cli.mjs
//
// The gateway CLI: argument parsing, the run sequence, the verdict, and the
// three subcommands (ask / providers / doctor).
//
// Run sequence for `ask` — the order is the product:
//   lock → connect → auth → [new chat] → pin model+reasoning → insert → send
//   → wait → extract → write
// A failure at any step ends the run with that step's status; nothing after it
// happens. In particular a prompt is only typed once the mode readback matched,
// and a second send is never attempted on an unknown outcome.

import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, accessSync, constants as fsConstants } from 'node:fs';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  STATUS,
  ContractError,
  asContractError,
  verdictLine,
  resultJson,
  exitCodeFor,
  sleep,
} from './contract.mjs';
import { acquireLock, releaseLock, inspectLock, defaultLockDir } from './lock.mjs';
import { CdpBridge, inspectSocket } from './cdp-bridge.mjs';
import { checkCompat, compatDetail, compatLine } from './compat.mjs';
import { normalizeReasoning, parseModelSpec, modelSupportsReasoning, DEFAULT_REASONING } from './gemini-mode.mjs';
// "Did the app drop the prompt?" — the one automatic re-send, and its narrow
// conditions (18th loop): a timeout with no turn, no response and no text.
import { shouldReask, REASK_NOTE } from './reask.mjs';

// The sentence the person gets when Gemini answered with its own failure card
// instead of an answer (20th loop, 2026-12-02). The card is not a product fault
// on either side: the server accepted the generation request and returned no
// content, and the app paints the card in the answer bubble — so the run tries
// ONE more turn in a fresh chat and says which happened.
export const APP_ERROR_NOTE =
  'ai-gw: Gemini가 답 대신 자기 오류 카드를 그렸다(서버 생성 실패). 새 대화에서 한 번만 다시 시도한다 — 결과는 recovered=1|0 · tries=2 로 적는다';

// The second line of recovery (20th loop, 2026-12-02): live, the same question in
// the same tab answered at `낮음` in 19.7 s while `보통`/`높음` produced no body at
// all for 100 s+ (and sometimes the card). So when a non-low level has produced
// nothing twice, one last turn at `low` is tried — a real (if shallower) answer
// instead of nothing, clearly marked in the verdict and in the note.
export const NO_CONTENT_NOTE =
  'ai-gw: 생성 요청은 나갔는데 답 본문이 끝까지 없었다(사고 수준 쪽 생성이 비어 돌아옴). 낮은 사고 수준으로 한 번만 다시 보낸다 (fallback=low)';

export const FALLBACK_NOTE =
  'ai-gw: 같은 모드로 두 번 답이 없어 사고 수준을 낮음으로 내려 마지막 한 번만 더 보낸다 (fallback=low)';

// The third line of recovery (21차, 2026-12-02): live, the same session answered
// nothing on `4 Neon` at any level (보통 → card, 새 대화 → card, 낮음 → card,
// 2 min+) while the SAME question answered on `4 Hydrogen`
// ("지구에서 가장 큰 바다는 태평양입니다.", manually switched and screenshotted).
// So when the level ladder is exhausted the run switches the MODEL itself, once,
// and names it in the verdict (`fallback=hydrogen`, `model=4-hydrogen`).
export const HYDROGEN_NOTE =
  'ai-gw: 낮음 폴백도 오류 카드/빈 응답이었다. 마지막으로 모델을 4 Hydrogen으로 바꿔 한 번만 더 보낸다 (fallback=hydrogen)';
// The sentence the person gets when the last rung could not even start (stderr,
// once per run). Its job is to make the reason legible instead of "failed".
function HYDROGEN_SKIP_NOTE(fm) {
  const f = fm || {};
  if (f.why === 'no_time') return 'ai-gw: 4 Hydrogen으로 바꾸려 했지만 남은 시간이 부족하다 (남은 ' + Math.round((Number(f.left_ms) || 0) / 1000) + 's)';
  if (f.why === 'switch_failed') return `ai-gw: 4 Hydrogen 모드 전환이 실패했다 (${f.error || 'mode_switch'}) — 앱이 그 행을 받지 않았다`;
  return 'ai-gw: 4 Hydrogen 마지막 시도에 들어가지 못했다 (' + String(f.why || 'unknown') + ')';
}

export const HYDROGEN_MODEL = '4-hydrogen';

// The sentence when the model switch took but the level row did not (stderr, once).
function HYDROGEN_LEVEL_NOTE(fm) {
  const lvl = { high: '높음', standard: '보통', low: '낮음', auto: '자동' }[fm && fm.level] || (fm && fm.level) || '? ';
  return 'ai-gw: 4 Hydrogen 모델은 바뀌었지만 사고 수준 행이 먹지 않았다 — 지금 화면의 ' + lvl + '으로 한 번 시도한다 (reasoning_not_applied)';
}

// Switch the adapter's model (and pin the level that goes with the last rung —
// the level is one global setting, so a switch that left it alone would carry a
// level that just produced nothing), letting ensureModelAndReasoning pick the
// row and verify the pill. A switch that fails is reported as a failure of the
// switch, never as a turn on the old mode.
//
// 22차(2026-12-02): `4 Hydrogen` does have a 사고 수준 row (실측), so the rung no
// longer blanks the level — it pins `낮음`, the level that answered live.
// 25차(2026-12-05): answers {ok, why, error} instead of a bare boolean. Live, a
// switch that failed was reported as nothing at all, so an operator could not tell
// "out of time" from "the menu would not take the row" — and 4 Hydrogen is the
// only model that answers some days, which makes that difference the whole run.
async function fallbackModel(adapter, deadline, model, mode, reasoning = 'low') {
  if (!adapter || !adapter.ctx) return { ok: false, why: 'no_adapter' };
  if ((deadline - Date.now()) < 30000) return { ok: false, why: 'no_time', left_ms: Math.max(0, deadline - Date.now()) };
  const before = { model: adapter.ctx.model, reasoning: adapter.ctx.reasoning };
  adapter.ctx.model = model;
  adapter.ctx.reasoning = reasoning;
  try {
    const m = await adapter.ensureModelAndReasoning();
    if (m && m.mode) {
      mode.mode = m.mode;
      mode.attempts = (mode.attempts || 0) + (m.attempts || 0);
    }
    return { ok: true };
  } catch (e) {
    const cx = asContractError(e);
    // 25차(2026-12-05 실측): 앱이 모델 행은 받고 사고 수준 행은 안 받는 상태가 있다
    // (pill `Hydrogen 높음`, reasons `reasoning_level`, 3회 모두). 같은 전환이 런
    // 시작에서는 통했다(`--model 4-hydrogen` → `Hydrogen 낮음`, 실측) — 즉 앱 UI가
    // 스톨 뒤의 상태에 갇힌 것이다. 페이지를 한 번 새로 불러와 같은 전환을 다시 한다.
    // 그래도 수준이 안 먹으면 그 사실을 숨기지 않고 지금 수준으로 시도한다.
    if (cx.reason === 'mode_not_applied' && adapter && typeof adapter.goto === 'function' && !adapter.fallbackReloaded) {
      adapter.fallbackReloaded = true;
      try {
        await adapter.goto('https://gemini.google.com/app');
        await sleep(1500);
        const m = await adapter.ensureModelAndReasoning();
        if (m && m.mode) {
          mode.mode = m.mode;
          mode.attempts = (mode.attempts || 0) + (m.attempts || 0);
        }
        adapter.ctx.model = model;
        adapter.ctx.reasoning = reasoning;
        return { ok: true, reloaded: true };
      } catch {}
    }
    if (cx.reason === 'mode_not_applied' && adapter && typeof adapter.probe === 'function') {
      try {
        const facts = await adapter.probe('fallback_pill');
        const label = String((facts && facts.mode && ((facts.mode.text || '') + '\n' + (facts.mode.aria || ''))) || '');
        if (labelNamesModel(label, model)) {
          const level = pillLevelOf(label);
          adapter.ctx.model = model;
          adapter.ctx.reasoning = level;
          return { ok: true, model_only: true, level, seen: label.replace(/\s+/g, ' ').slice(0, 90) };
        }
      } catch {}
    }
    // Leave the context on the model it really is on: a failed switch must not
    // make the verdict claim a model that never answered.
    adapter.ctx.model = before.model;
    adapter.ctx.reasoning = before.reasoning;
    return {
      ok: false,
      why: 'switch_failed',
      error: String(cx.reason || cx.message || e).slice(0, 120),
      status: cx.status || '',
      detail: cx.detail || undefined,
    };
  }
}

// Lower the reasoning level of an adapter in place, switching the app's picker to
// match. A mode switch that fails leaves the ctx at `low` anyway — the turn that
// follows then runs at whatever the app shows and its own mode guard decides
// (never a silent mismatch: ensureModelAndReasoning re-reads before sending).
async function fallbackTo(adapter, deadline, mode) {
  const cur = String((adapter && adapter.ctx && adapter.ctx.reasoning) || '');
  if (cur === 'low') return false;
  if ((deadline - Date.now()) < 30000) return false;
  adapter.ctx.reasoning = 'low';
  try {
    const m = await adapter.ensureModelAndReasoning();
    if (m && m.mode && mode) mode.mode = m.mode;
  } catch {}
  return true;
}
import { REGISTRY, PROVIDERS, makeAdapter, providerInfo } from '../adapters/index.mjs';
import { planRungCap } from './budget.mjs';
import { labelNamesModel, pillLevelOf } from './gemini-mode.mjs';
import { treeToMarkdown } from './dom2md.mjs';
import {
  DEFAULT_MAX_AGE_S,
  buildTags,
  failedPathFor,
  findReusableNote,
  listNotes,
  planNotePath,
  readManifest,
  rebuildIndex,
  writeNote,
} from './notes.mjs';
import { runNotesCli, defaultVaultRoot } from './notes-cli.mjs';

export const VERSION = '1.0.0';
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_STATE_DIR = '/workspace/pickle-ultra/.state';
export const DEFAULT_TIMEOUT_S = 180;

const HELP = `ai-gw ${VERSION} — multi-AI web gateway (adapter #1: Gemini 4 Neon · high)

usage:
  ai-gw ask --provider gemini -p "질문" [options]
  ai-gw ask --provider gemini -f prompt.md -o answer.md [options]
  ai-gw notes search "<질의>" [--tag t] [--limit N]
  ai-gw notes rebuild
  ai-gw providers [--json]
  ai-gw doctor [--json]

ask options:
  --provider gemini|chatgpt|claude   provider (default: gemini)
  --model <name>                     model spec (default: gemini 4-neon; 4-hydrogen
                                     has the same 사고 수준 row as 4 Neon)
  --reasoning <level>                high|standard|low|auto (default: high)
  -p, --prompt <text>                prompt text
  -f, --prompt-file <path>           prompt from a UTF-8 file ('-' = stdin)
  -o, --out <path>                   a .md path = write the answer body there verbatim;
                                     a directory = a vault root (notes/ + index/)
      --no-reuse                     always ask the browser (default: reuse a note)
      --reuse                        reuse a matching note (the default; for scripts)
      --max-age <dur>                reuse window, e.g. 24h 90m 3600s (default: ${DEFAULT_MAX_AGE_S / 3600}h; 0 = never)
      --json                         print one JSON object instead of a verdict line
      --stdout                       print the answer body to stdout, verdict to stderr
      --state-dir <path>             browser state dir (default: ${DEFAULT_STATE_DIR})
      --timeout <sec>                whole-run budget in seconds (default: ${DEFAULT_TIMEOUT_S})
      --keep-alive                   keep the conversation tab after the run
      --new-chat                     open a fresh chat before asking
      --keep-chat                    do NOT delete the conversation this run made
                                     (default: delete it — the answer is the file)
      --lock-dir <path>              lock directory (default: <ai-gw>/.run/locks)
      --space <name>                 daemon task-space name (default: ai-gw:<provider>)

status codes:
  ok  F-AUTH  F-MODEL  F-TIMEOUT  F-BUSY  F-NET  F-BADARG
  (+ extensions F-JS  F-EMPTY  F-UNSUPPORTED_YET  F-INCOMPAT  F-INTERNAL)

The gateway never starts or stops Chrome. A down CDP daemon is F-NET/daemon_down;
a daemon whose script surface does not match lib/daemon-contract.json is
F-INCOMPAT/daemon_contract_mismatch, naming the missing calls in missing=.
See README.md for the supervisor setup and the live-verification recipe.
`;

const BOOLEAN_FLAGS = new Set([
  'json', 'keep-alive', 'stdout', 'new-chat', 'help', 'version', 'quiet',
  'no-frontmatter', 'verbose', 'no-reuse', 'reuse', 'keep-chat',
]);

const VALUE_FLAGS = new Set([
  'provider', 'model', 'reasoning', 'prompt', 'prompt-file', 'out',
  'state-dir', 'timeout', 'lock-dir', 'space', 'max-age', 'tag', 'limit',
]);

// Commands that take a positional word (the verb, then the query). `ask` does
// not: a stray word there is a mistake, not a question.
const POSITIONAL_COMMANDS = new Set(['notes']);

// Short options. Kept as a separate map so `-p` and `--prompt` are one key and
// a duplicated prompt is caught instead of silently overwriting.
const SHORT_FLAGS = { p: 'prompt', f: 'prompt-file', o: 'out', h: 'help', v: 'version' };

export function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv.slice() : [];
  const opt = {
    command: '',
    provider: 'gemini',
    model: '',
    reasoning: '',
    prompt: undefined,
    promptFile: undefined,
    out: '',
    json: false,
    stdout: false,
    keepAlive: false,
    newChat: false,
    keepChat: false,
    stateDir: process.env.AI_GW_STATE_DIR || DEFAULT_STATE_DIR,
    timeoutS: DEFAULT_TIMEOUT_S,
    lockDir: process.env.AI_GW_LOCK_DIR || defaultLockDir(ROOT),
    space: '',
    help: false,
    version: false,
    quiet: false,
    verbose: false,
    positionals: [],
    tags: [],
    limit: 20,
    reuse: true,
    maxAgeS: DEFAULT_MAX_AGE_S,
  };

  if (!args.length) return { opt, error: null, command: '' };
  let i = 0;
  if (!args[0].startsWith('-')) {
    opt.command = args[0];
    i = 1;
  }

  const seen = new Set();
  for (; i < args.length; i++) {
    const raw = args[i];
    if (!raw.startsWith('-')) {
      if (POSITIONAL_COMMANDS.has(opt.command)) { opt.positionals.push(raw); continue; }
      return { opt, error: { flag: raw, reason: 'unexpected_positional' }, command: opt.command };
    }
    let name = raw.replace(/^-+/, '');
    let value;
    const eq = name.indexOf('=');
    if (eq >= 0) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    if (name === 'h') name = 'help';
    if (name === 'v') name = 'version';
    if (Object.prototype.hasOwnProperty.call(SHORT_FLAGS, name)) name = SHORT_FLAGS[name];

    if (value === undefined && BOOLEAN_FLAGS.has(name)) {
      applyBoolean(opt, name);
      continue;
    }
    if (value === undefined) {
      if (!VALUE_FLAGS.has(name)) {
        return { opt, error: { flag: '--' + name, reason: 'unknown_flag' }, command: opt.command };
      }
      const next = args[i + 1];
      if (next === undefined || (next.startsWith('--') && next.length > 2)) {
        return { opt, error: { flag: '--' + name, reason: 'missing_value' }, command: opt.command };
      }
      value = next;
      i++;
    } else if (!VALUE_FLAGS.has(name) && !BOOLEAN_FLAGS.has(name)) {
      return { opt, error: { flag: '--' + name, reason: 'unknown_flag' }, command: opt.command };
    }

    if (VALUE_FLAGS.has(name)) {
      // --tag repeats on purpose (every tag must match); a second --prompt does not.
      if (name !== 'tag' && seen.has(name)) return { opt, error: { flag: '--' + name, reason: 'duplicate_flag' }, command: opt.command };
      seen.add(name);
      const invalid = applyValue(opt, name, value);
      if (invalid) return { opt, error: { flag: '--' + name, reason: invalid, value }, command: opt.command };
    } else {
      applyBoolean(opt, name);
    }
  }
  return { opt, error: null, command: opt.command };
}

function applyBoolean(opt, name) {
  if (name === 'json') opt.json = true;
  else if (name === 'keep-alive') opt.keepAlive = true;
  else if (name === 'stdout') opt.stdout = true;
  else if (name === 'new-chat') opt.newChat = true;
  else if (name === 'keep-chat') opt.keepChat = true;
  else if (name === 'help') opt.help = true;
  else if (name === 'version') opt.version = true;
  else if (name === 'quiet') opt.quiet = true;
  else if (name === 'verbose') opt.verbose = true;
  else if (name === 'no-reuse') opt.reuse = false;
  else if (name === 'reuse') opt.reuse = true;
}

// "--max-age 24h" — a duration, not a bare number, because "24" in seconds is
// almost never what someone means by a cache window.
export function parseDurationS(value) {
  const m = String(value == null ? '' : value).trim().toLowerCase().match(/^(\d+(?:\.\d+)?)([smhd])?$/);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2] || 's';
  const mul = unit === 'd' ? 86400 : unit === 'h' ? 3600 : unit === 'm' ? 60 : 1;
  return n * mul;
}

function applyValue(opt, name, value) {
  if (name === 'provider') {
    const p = String(value).trim().toLowerCase();
    if (!PROVIDERS.includes(p)) return 'invalid_provider';
    opt.provider = p;
  } else if (name === 'model') {
    if (!String(value).trim()) return 'empty_model';
    opt.model = String(value).trim();
  } else if (name === 'reasoning') {
    if (!String(value).trim()) return 'empty_reasoning';
    opt.reasoning = String(value).trim();
  } else if (name === 'prompt') {
    opt.prompt = String(value);
  } else if (name === 'prompt-file') {
    opt.promptFile = String(value);
  } else if (name === 'out') {
    opt.out = String(value);
  } else if (name === 'state-dir') {
    if (!String(value).trim()) return 'empty_state_dir';
    opt.stateDir = String(value).trim();
  } else if (name === 'timeout') {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 'invalid_timeout';
    opt.timeoutS = n;
  } else if (name === 'lock-dir') {
    opt.lockDir = String(value).trim();
  } else if (name === 'space') {
    opt.space = String(value).trim();
  } else if (name === 'max-age') {
    const s = parseDurationS(value);
    if (s === null) return 'invalid_max_age';
    opt.maxAgeS = s;
  } else if (name === 'tag') {
    for (const t of String(value).split(',')) {
      const v = t.trim();
      if (v) opt.tags.push(v);
    }
  } else if (name === 'limit') {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 'invalid_limit';
    opt.limit = Math.floor(n);
  }
  return '';
}

// ------------------------------------------------------------------ output
function emit(result, opt) {
  const line = verdictLine({
    status: result.status,
    provider: result.provider,
    model: result.model,
    reasoning: result.reasoning,
    ms: result.ms,
    reason: result.reason || undefined,
    mode: result.mode || undefined,
    attempts: result.attempts,
    turns: result.turns,
    chars: result.chars,
    out: result.out,
    // A reused answer says so in the verdict: a caller that expected a browser
    // run must be able to see that this one never touched one.
    reused: result.reused || undefined,
    partial: result.partial,
    // A second send that the caller did not ask for is a fact about the run.
    reask: result.reask || undefined,
    // ...and so is a second TURN after the app answered with its own error card:
    // `recovered=1` says the retry produced the answer, `recovered=0` says both
    // turns failed, and `tries=2` says the page was asked twice either way.
    recovered: result.recovered,
    tries: result.tries,
    fallback: result.fallback,
    // What happened to the conversation the run made: deleted | kept |
    // skipped_existing | skipped_none | partial | failed. Silent on success is
    // the safe direction, but a caller that wants to know sees it here.
    cleanup: result.cleanup,
    deleted: result.deleted,
    warnings: result.warnings && result.warnings.length ? result.warnings.join(',') : undefined,
    // A contract mismatch is only useful if the verdict itself says what to
    // align: the missing calls, then the one-line fix.
    missing: result.detail && Array.isArray(result.detail.missing) && result.detail.missing.length ? result.detail.missing.join(',') : undefined,
    fix: result.detail && result.detail.fix ? result.detail.fix : undefined,
  });
  if (opt.json) {
    process.stdout.write(JSON.stringify(resultJson(result)) + '\n');
  } else if (opt.stdout && result.body) {
    process.stdout.write(result.body);
    process.stderr.write(line + '\n');
  } else {
    process.stdout.write(line + '\n');
  }
  return exitCodeFor(result.status);
}

// What the conversation cleanup did, written onto the result object the caller
// already holds (the object is shared with `finally`, so the verdict, the JSON
// and the note agree). `cleanup=` always names the outcome; only a failure gets
// a line on stderr, so `--quiet`-style scripted use stays quiet on success.
export const CLEANUP_FAILED_NOTE =
  'ai-gw: 대화 정리에 실패했다 — 결과 파일은 정상이고, 대화 목록에 그 스레드가 남아 있다 (cleanup=failed|partial)';

function attachCleanup(result, outcome, warnings) {
  const state = String((outcome && outcome.state) || 'skipped_none');
  const deleted = (outcome && outcome.deleted) || [];
  const failed = (outcome && outcome.failed) || [];
  result.cleanup = state;
  if (deleted.length) result.deleted = deleted.length;
  if (failed.length && !warnings.includes('cleanup_failed')) warnings.push('cleanup_failed');
  if (state === 'skipped_existing' && !warnings.includes('cleanup_skipped_existing_chat')) {
    warnings.push('cleanup_skipped_existing_chat');
  }
  result.detail = {
    ...(result.detail || {}),
    cleanup: {
      state,
      start: (outcome && outcome.start) || '',
      created: outcome && outcome.created ? outcome.created.length : 0,
      deleted: deleted.map((d) => (typeof d === 'string' ? d : d.id)),
      failed: failed.map((f) => ({ id: f.id, reason: f.reason, why: f.why || undefined, seen: f.seen || undefined })),
    },
  };
  if (failed.length) process.stderr.write(CLEANUP_FAILED_NOTE + '\n');
  return result;
}

// Where this answer goes, and what kind of file that is.
//
//   default           <vault>/notes/<date>/<HHMMSS>-<provider>-<slug>.md  (a note)
//   -o <dir>/         <dir>/notes/<date>/…                                 (a note in that vault)
//   -o <file.md>      exactly that file, answer body verbatim              (a pipe)
//
// The last case is the scripting contract that existed before the vault, kept
// deliberately: `-o out.md` means "put these bytes here", and a caller that
// pipes the file into something else must not receive frontmatter it did not
// ask for. A directory is a vault root, so it gets the vault's layout.
function resolveOutTarget(opt, prompt, at = new Date()) {
  const vault = defaultVaultRoot();
  if (!opt.out) {
    return { kind: 'note', root: vault, path: planNotePath({ outRoot: vault, at, provider: opt.provider, prompt }) };
  }
  let p = opt.out;
  if (!isAbsolute(p)) p = resolve(process.cwd(), p);
  let dirLike = /[\\/]$/.test(opt.out);
  try {
    if (statSync(p).isDirectory()) dirLike = true;
  } catch {}
  if (dirLike) {
    return { kind: 'note', root: p, path: planNotePath({ outRoot: p, at, provider: opt.provider, prompt }) };
  }
  return { kind: 'file', root: vault, path: p };
}

function readPrompt(opt) {
  if (opt.prompt !== undefined && opt.promptFile !== undefined) {
    throw new ContractError(STATUS.BADARG, 'prompt_ambiguous', {});
  }
  if (opt.prompt !== undefined) return String(opt.prompt);
  if (opt.promptFile === undefined) throw new ContractError(STATUS.BADARG, 'no_prompt', {});
  if (opt.promptFile === '-') return readFileSync(0, 'utf8');
  let path = opt.promptFile;
  if (!isAbsolute(path)) path = resolve(process.cwd(), path);
  try {
    return readFileSync(path, 'utf8');
  } catch (e) {
    throw new ContractError(STATUS.BADARG, 'prompt_file_unreadable', { path, code: String((e && e.code) || e) });
  }
}

// --------------------------------------------------------------------- ask
async function cmdAsk(opt) {
  const started = Date.now();
  const provider = opt.provider;
  const entry = REGISTRY[provider];
  const model = opt.model || entry.defaults.model;
  const spec = parseModelSpec(model);
  // Every model the 2026-12 picker shows carries a 사고 수준 row (22차 실측:
  // Hydrogen 포함). The gate stays for a model the gateway can name but the UI
  // does not level (or one added to MODEL_WORDS before REASONING_MODELS): such a
  // run pins the model alone and records the dropped `--reasoning` as
  // `reasoning_ignored`.
  const supportsReasoning = modelSupportsReasoning(model);
  const requestedReasoning = opt.reasoning || entry.defaults.reasoning;
  const reasoning = supportsReasoning ? normalizeReasoning(requestedReasoning) || '' : '';

  const base = { provider, model, reasoning: supportsReasoning ? reasoning || requestedReasoning : '' };
  if (!spec.name) {
    return { ...base, status: STATUS.BADARG, reason: 'invalid_model', ms: 0 };
  }
  if (supportsReasoning && !reasoning) {
    return { ...base, status: STATUS.BADARG, reason: 'invalid_reasoning', ms: 0 };
  }

  let prompt;
  try {
    prompt = readPrompt(opt);
  } catch (e) {
    const ce = asContractError(e, STATUS.BADARG);
    return { ...base, status: ce.status, reason: ce.reason, detail: ce.detail, ms: Date.now() - started };
  }
  if (!prompt.trim()) return { ...base, status: STATUS.BADARG, reason: 'empty_prompt', ms: Date.now() - started };

  const at = new Date(started);
  const target = resolveOutTarget(opt, prompt, at);
  let outPath = target.path;

  // Before the lock, before the socket, before anything that could wake a
  // browser: did the vault already answer exactly this? A note that matches on
  // prompt (whitespace/case-normalised), provider, model and reasoning, is an
  // `ok` answer and is inside the age window is returned as-is — no daemon call,
  // no second note, no MOC churn.
  if (opt.reuse !== false && opt.maxAgeS > 0) {
    const hit = findReusableNote({
      outRoot: target.root,
      provider,
      model,
      reasoning: base.reasoning,
      prompt,
      maxAgeMs: opt.maxAgeS * 1000,
      now: at,
    });
    if (hit) {
      // A note target needs no file: the note that answered IS the answer, and
      // writing a twin would make the vault say the same thing twice.
      if (target.kind === 'file') writeAnswerFile(target.path, hit.body);
      return {
        ...base,
        status: STATUS.OK,
        reason: '',
        turns: 0,
        attempts: 0,
        chars: Number(hit.meta.chars) || hit.body.length,
        out: target.kind === 'file' ? target.path : hit.path,
        reused: hit.rel,
        body: hit.body,
        warnings: [],
        ms: Date.now() - started,
        detail: {
          reused_from: hit.path,
          reuse_age_s: Math.round(hit.ageMs / 1000),
          browser: 'not_touched',
        },
      };
    }
  }

  const timeoutMs = Math.round(opt.timeoutS * 1000);
  const deadline = started + timeoutMs;
  // The answer wait gets the caller's budget, not only the 120 s default: the
  // prepare/send phases need some of the run, so the completion loop is capped
  // at (run budget − 60 s) whenever that is larger. AI_GW_COMPLETION_MS still
  // overrides both (tests pin it; a caller tuning for a slow page keeps it).
  const completionCapMs = Math.max(120000, timeoutMs - 60000);

  const lock = acquireLock({
    lockDir: opt.lockDir,
    stateDir: opt.stateDir,
    command: `ai-gw ask --provider ${provider}`,
  });
  if (!lock.ok) {
    return {
      ...base,
      status: STATUS.BUSY,
      reason: 'state_dir_locked',
      ms: Date.now() - started,
      detail: {
        lock: lock.path,
        holder_pid: lock.holder && lock.holder.pid,
        holder_started: lock.holder && lock.holder.started_at,
        holder_command: lock.holder && lock.holder.command,
      },
    };
  }

  const warnings = [];
  // A level asked for a model that has none is ignored, and the verdict says so
  // rather than silently dropping the caller's flag.
  if (!supportsReasoning && normalizeReasoning(opt.reasoning || '')) warnings.push('reasoning_ignored');
  let adapter = null;
  let keepForRun = true; // the tab must survive between phases of this run
  // The run's own tally: how many TURNS reached the page, and whether the
  // app-error recovery was what answered. Declared here (not inside the try)
  // so a failed second turn can still report `tries=2 recovered=0`.
  let answerTries = 0;
  // Per-rung budget plans, for the JSON (`rung_caps`) — an operator can see what
  // each rung was allowed instead of guessing why a model switch happened late.
  const ctxCompletionPlans = [];
  let recovered = 0;
  let recoveryVia = '';
  let fallback = '';
  let reasked = 0;
  // The result of the run, shared with `finally` so the cleanup step can add
  // what it did to the same object the caller receives.
  let result = null;
  let cleanupOutcome = null;
  try {
    const bridge = new CdpBridge({
      stateDir: opt.stateDir,
      connectTimeoutMs: Math.min(5000, timeoutMs),
      defaultTimeoutMs: timeoutMs,
    });
    const ctx = {
      bridge,
      stateDir: opt.stateDir,
      model,
      reasoning,
      timeoutMs,
      deadline,
      completionCapMs,
      keepAlive: opt.keepAlive,
      newChat: opt.newChat,
      keepChat: opt.keepChat,
      space: opt.space || `ai-gw:${provider}`,
      pageLabel: provider,
      log: opt.verbose ? (o) => process.stderr.write(JSON.stringify(o) + '\n') : () => {},
    };
    adapter = makeAdapter(provider, ctx);
    if (!adapter) throw new ContractError(STATUS.BADARG, 'unknown_provider', { provider });

    // Contract preflight: the daemon is reachable, but is it the daemon this
    // gateway drives? Checked before checkAuth so a surface mismatch never
    // types into a page. A dead daemon still surfaces as F-NET/daemon_down
    // from bridge.status(), which is the status it had before this check.
    // Skips skeletons: they answer F-UNSUPPORTED_YET and touch no daemon call.
    if (entry.state === 'implemented') {
      const compat = await checkCompat(bridge, { timeoutMs: Math.min(5000, timeoutMs) });
      if (!compat.ok) {
        return {
          ...base,
          status: STATUS.INCOMPAT,
          reason: 'daemon_contract_mismatch',
          ms: Date.now() - started,
          detail: compatDetail(compat),
        };
      }
    }

    const auth = await adapter.checkAuth();
    // What conversation is the tab on BEFORE this run types anything? That id is
    // "existing" and is never deleted; an id that appears afterwards was created
    // by this run and is the only thing the cleanup touches.
    const trackChatSafe = async (phaseName) => {
      if (!adapter || typeof adapter.trackChat !== 'function') return null;
      try { return await adapter.trackChat(phaseName); } catch { return null; }
    };
    await trackChatSafe('chat_start');
    if (opt.newChat) {
      const nc = await adapter.startNewChat();
      if (!nc.ok) warnings.push('new_chat_not_found');
    }
    const mode = await adapter.ensureModelAndReasoning();
    if (mode && mode.warnings && mode.warnings.length) warnings.push(...mode.warnings);

    // Insert → send → wait, with ONE re-send when the app threw the prompt away
    // (18th loop). The condition is lib/reask.mjs's, not this shell's: a timeout
    // that produced no turn, no response element and no text is the only shape a
    // second send can safely repeat, and only while there is time to wait. The
    // verdict and the JSON carry `reask=1` so a caller sees the second send
    // happened rather than reading it as a slow answer that arrived.
    //
    // One TURN is insert → send → wait → extract, and the recovery below repeats
    // the whole turn — a send the app threw away is not a failed answer.
    //
    // 25차(2026-12-05): each recovery rung gets a planned share of what is left
    // (lib/budget.mjs), so the last rung (4 Hydrogen — measured today as the only
    // model that answers on this account) can no longer be starved by the rungs
    // before it. `rungsLeft` counts rungs INCLUDING the one about to run.
    const fallbackAllowed = !process.env.AI_GW_NO_FALLBACK;
    const planRung = (rungsLeft) => {
      const plan = planRungCap({ leftMs: deadline - Date.now(), rungsLeft, fullCapMs: completionCapMs });
      if (adapter && adapter.ctx) adapter.ctx.completionCapMs = plan;
      ctxCompletionPlans.push({ rung: rungsLeft, cap_ms: plan, left_ms: deadline - Date.now() });
      return plan;
    };
    const runTurn = async () => {
      answerTries += 1;
      let sub = await adapter.submitPrompt(prompt);
      // The app mints the conversation id when the first prompt lands, so this is
      // where a run-created chat shows up (a blank /app becomes /app/<id>).
      await trackChatSafe('chat_after_send');
      let done;
      try {
        done = await adapter.waitForCompletion({ turnsBefore: sub.turns_before, lenBefore: sub.len_before });
      } catch (e) {
        const verdict = shouldReask(e, { deadline, minLeftMs: 20000, alreadyReasked: false });
        if (!verdict.reask) throw e;
        process.stderr.write(REASK_NOTE + '\n');
        reasked = 1;
        warnings.push('reask_prompt_dropped');
        sub = await adapter.submitPrompt(prompt);
        done = await adapter.waitForCompletion({ turnsBefore: sub.turns_before, lenBefore: sub.len_before });
      }
      // The stop state a dropped send leaves behind is not an error, but a caller
      // deciding what to do with a `reask` run should see it happened (19th loop).
      if (adapter.staleStopCleared && !warnings.includes('stale_stop_cleared')) warnings.push('stale_stop_cleared');
      const md = await adapter.extractMarkdown();
      await trackChatSafe('chat_after_wait');
      return { sub, done, md };
    };
    let turn;
    try {
      turn = await runTurn();
    } catch (e) {
      // 20차(2026-12-02): Gemini가 답 대신 자기 오류 카드를 그리거나, 사고 수준이
      // 있는 모드(보통/높음)에서 아무 본문도 내지 않는다. 실측(같은 질문·같은 탭):
      // `낮음` 19.7s에 답, `보통`/`높음` 100s 넘게 0자. 그래서 두 가지 복구를
      // 상한과 함께 둔다 —
      //   카드 → 새 대화에서 같은 모드로 한 번 더 (`recovered=1`, `tries=2`)
      //   무응답 → 같은 모드로 또 기다리는 것은 예산만 태우므로 곧바로 `낮음`
      //            (`fallback=low`), 그래도 실패하면 `recovered=0`으로 정직하게.
      // 결과는 `tries`·`recovered`·`fallback`으로 줄과 JSON에 그대로 적는다.
      const ce = asContractError(e);
      const isCard = ce.status === STATUS.EMPTY && ce.reason === 'app_error_text';
      // "Dead" and not merely "slow": no turn, no text, and the app is not even
      // painting its stop button any more. A page that still shows "generating"
      // is a slow answer and is left alone (the P6 rule the 18th loop set).
      // 25차: the adapter's stall exit (`stalled: 1`) ends the WAIT early, but it is
      // not by itself permission to change models — a rung that still paints its
      // stop button may be a real generation (measured: 16,000자, first token at
      // 59 s) and the next rung could not even send (F-BUSY, the app busy). Live,
      // the dead Neon rung had `stop_visible: false`, so this rule takes it.
      const isDead = ce.status === STATUS.TIMEOUT && ce.reason === 'response_timeout'
        && Number((ce.detail && ce.detail.turns) || 0) === 0
        && Number((ce.detail && ce.detail.chars) || 0) === 0
        && (ce.detail && ce.detail.stop_visible) === false;
      // 25차: the stall exit makes a dead rung cheap (~45 s), so the ladder no
      // longer needs the old '45 s left or give up' gate as its budget guard;
      // the per-rung plan keeps the last rung's reserve instead.
      if (process.env.AI_GW_NO_RECOVER || (!isCard && !isDead) || (deadline - Date.now()) < 25000) throw e;
      process.stderr.write(isCard ? APP_ERROR_NOTE + '\n' : NO_CONTENT_NOTE + '\n');
      warnings.push(isCard ? 'app_error_retry' : 'no_content_retry');
      const failWith = (err, extra) => {
        const cx = asContractError(err);
        cx.detail = { ...(cx.detail || {}), ...extra };
        return cx;
      };
      let second = null;
      // The last rung of the ladder (21차, 2026-12-02): the level fallback also
      // failed (card / empty), so switch the MODEL once. What was asked for is
      // kept in `asked_model`/`asked_reasoning`; what answered is what the note
      // and the verdict carry.
      const hydrogenRung = async (err, extra) => {
        const wi = warnings.indexOf('fallback_low');
        if (wi >= 0) warnings[wi] = 'fallback_low_failed';
        const fm = process.env.AI_GW_NO_FALLBACK ? { ok: false, why: 'disabled' } : await fallbackModel(adapter, deadline, HYDROGEN_MODEL, mode);
        if (!fm.ok) {
          // Name WHY the last rung never ran: without this the run looks like it
          // simply gave up on the model that answers.
          if (fm.why !== 'disabled') {
            warnings.push('fallback_hydrogen_unavailable:' + (fm.why || 'unknown'));
            process.stderr.write(HYDROGEN_SKIP_NOTE(fm) + '\n');
          }
          throw failWith(err, {
            ...extra,
            fallbacks: 'low',
            ...(fm.why ? { hydrogen_why: fm.why } : {}),
            ...(fm.error ? { hydrogen_error: fm.error } : {}),
            ...(fm.left_ms !== undefined ? { hydrogen_left_ms: fm.left_ms } : {}),
            ...(fm.detail ? { hydrogen_detail: fm.detail } : {}),
          });
        }
        process.stderr.write(HYDROGEN_NOTE + '\n');
        warnings.push('fallback_hydrogen');
        fallback = 'hydrogen';
        const asked = { model: base.model, reasoning: base.reasoning };
        base.model = HYDROGEN_MODEL;
        base.reasoning = 'low';
        if (fm.model_only) {
          // The model took, the level did not. Say both, and record the level the
          // answer will really be produced at — never the one we asked for.
          base.reasoning = fm.level || 'low';
          warnings.push('reasoning_not_applied');
          process.stderr.write(HYDROGEN_LEVEL_NOTE(fm) + '\n');
        }
        try { const nc = await adapter.startNewChat(); if (nc && nc.ok) recoveryVia = 'new_chat'; } catch {}
        let t = null;
        try {
          planRung(1);
          t = await runTurn();
          const hi = warnings.indexOf('fallback_hydrogen');
          if (hi >= 0) warnings[hi] = 'fallback_hydrogen_answered';
        } catch (e4) {
          // The run failed on the last rung too: report what the caller ASKED for
          // (base) and name the tried fallback in the detail, never a model that
          // produced no answer as if it were the run's mode.
          base.model = asked.model;
          base.reasoning = asked.reasoning;
          throw failWith(e4, { ...extra, fallback: 'hydrogen', fallbacks: 'low,hydrogen', fallback_model: HYDROGEN_MODEL, asked_model: asked.model, asked_reasoning: asked.reasoning, recovered: 0, tries: answerTries });
        }
        return t;
      };
      if (isCard) {
        let opened = 'new_chat';
        try {
          const nc = await adapter.startNewChat();
          if (!nc || !nc.ok) { opened = 'same_chat'; warnings.push('new_chat_not_found'); }
        } catch {
          opened = 'same_chat';
          warnings.push('new_chat_not_found');
        }
        recoveryVia = opened;
        try {
          planRung(fallbackAllowed ? 3 : 1);
          second = await runTurn();
        } catch (e2) {
          if (!fallbackAllowed || !(await fallbackTo(adapter, deadline, mode))) {
            throw failWith(e2, { recovered: 0, tries: answerTries, recovery: opened });
          }
          process.stderr.write(FALLBACK_NOTE + '\n');
          warnings.push('fallback_low');
          fallback = 'low';
          base.reasoning = 'low';
          try {
            planRung(fallbackAllowed ? 2 : 1);
            second = await runTurn();
            const wi = warnings.indexOf('fallback_low');
            if (wi >= 0) warnings[wi] = 'fallback_low_answered';
          } catch (e3) {
            second = await hydrogenRung(e3, { fallback: 'low', recovered: 0, tries: answerTries, recovery: opened });
          }
        }
      } else {
        // A silent generation at a thinking level: go straight to the level that
        // answers, without spending another full wait on the level that produced
        // nothing. The conversation is the same; the next turn is a fresh chat so
        // the empty state does not follow it.
        if (!fallbackAllowed || !(await fallbackTo(adapter, deadline, mode))) {
          throw failWith(e, { recovered: 0, tries: answerTries });
        }
        process.stderr.write(FALLBACK_NOTE + '\n');
        warnings.push('fallback_low');
        fallback = 'low';
        base.reasoning = 'low';
        try { const nc = await adapter.startNewChat(); if (nc && nc.ok) recoveryVia = 'new_chat'; } catch {}
        try {
          planRung(fallbackAllowed ? 2 : 1);
          second = await runTurn();
          const wi = warnings.indexOf('fallback_low');
          if (wi >= 0) warnings[wi] = 'fallback_low_answered';
        } catch (e3) {
          second = await hydrogenRung(e3, { fallback: 'low', recovered: 0, tries: answerTries });
        }
      }
      if (!second) throw failWith(e, { recovered: 0, tries: answerTries });
      turn = second;
      recovered = 1;
      warnings.push('app_error_recovered');
    }
    const { sub, done, md } = turn;

    if (target.kind === 'note') {
      const note = writeNote({
        outRoot: target.root,
        at,
        provider,
        model: base.model,
        reasoning: base.reasoning,
        ms: Date.now() - started,
        chars: md.chars,
        status: STATUS.OK,
        prompt,
        tags: buildTags({ provider, model: base.model, reasoning: base.reasoning, prompt }),
        body: md.markdown,
        path: target.path,
      });
      outPath = note.path;
      // The note is the deliverable; the index follows it. A failure here is
      // reported as a warning, because the answer itself is already safe on disk
      // and `ai-gw-notes rebuild` repairs the index from the notes at any time.
      try {
        rebuildIndex({ outRoot: target.root });
      } catch {
        warnings.push('notes_index_failed');
      }
    } else {
      writeAnswerFile(target.path, md.markdown);
    }

    result = {
      ...base,
      status: STATUS.OK,
      reason: '',
      mode: mode ? mode.mode : '',
      attempts: mode ? mode.attempts : 0,
      turns: done.turns,
      chars: md.chars,
      out: outPath,
      body: md.markdown,
      warnings,
      ms: Date.now() - started,
      reask: reasked || undefined,
      recovered: recovered ? 1 : undefined,
      tries: answerTries > 1 ? answerTries : undefined,
      fallback: fallback || undefined,
      detail: {
        url: auth.url,
        reused: auth.reused,
        mode_raw: (mode && mode.raw) || '',
        insert: sub.insert,
        send_via: sub.via,
        stop_seen: done.stop_seen,
        waited_ms: done.waited_ms,
        ...(done.gen_posts !== undefined ? { gen_posts: done.gen_posts, net_on: done.net_on } : {}),
        ...(reasked ? { reask: 1 } : {}),
        ...(recovered ? { recovered: 1, tries: answerTries, recovery: recoveryVia } : {}),
        ...(fallback ? { fallback } : {}),
        ...(fallback === 'hydrogen' ? { fallback_model: HYDROGEN_MODEL, asked_model: model, asked_reasoning: reasoning } : {}),
        ...(ctxCompletionPlans.length ? { rung_caps: ctxCompletionPlans } : {}),
      },
    };
    return result;
  } catch (e) {
    const ce = asContractError(e);
    result = {
      ...base,
      status: ce.status,
      reason: ce.reason,
      warnings,
      ms: Date.now() - started,
      // A recovery that did not save the run is still a fact about it: two turns
      // reached the page and neither was answered.
      ...(answerTries > 1 ? { recovered: 0, tries: answerTries } : {}),
      ...(fallback ? { fallback } : {}),
      detail: { ...(ce.detail || {}), ...(ctxCompletionPlans.length ? { rung_caps: ctxCompletionPlans } : {}) },
    };
    // On a timeout the partial answer is still worth keeping — labelled as
    // partial so nobody mistakes it for a finished answer.
    if (ce.status === STATUS.TIMEOUT && adapter) {
      try {
        // The run's deadline is what just expired, so give the extraction its
        // own small window instead of failing before it starts.
        if (adapter.ctx) adapter.ctx.deadline = Date.now() + 5000;
        const partial = await Promise.race([
          adapter.extractMarkdown(),
          new Promise((r) => setTimeout(() => r(null), 4000)),
        ]);
        if (partial && partial.markdown) {
          const partialPath = failedPathFor(outPath, { suffix: '.partial', outRoot: target.root });
          writeAnswerFile(partialPath, partial.markdown);
          result.partial = partialPath;
          result.chars = partial.chars;
        }
      } catch {}
    }
    return result;
  } finally {
    // Cleanup runs after the answer file is written and before the tab is
    // released: the chat exists only as a workspace, the file is the product.
    // A cleanup that fails never changes the run's status — it is reported as a
    // warning and in `cleanup=` / `detail.cleanup`, because the answer is safe.
    if (adapter && typeof adapter.cleanupChats === 'function') {
      try {
        cleanupOutcome = await adapter.cleanupChats({ keep: opt.keepChat });
      } catch (e) {
        cleanupOutcome = { state: 'failed', created: [], deleted: [], failed: [{ reason: 'cleanup_threw', error: String((e && e.message) || e).slice(0, 200) }] };
      }
    }
    if (result && cleanupOutcome) attachCleanup(result, cleanupOutcome, warnings, opt);
    if (adapter && !opt.keepAlive) {
      try { await adapter.release(); } catch {}
    }
    lock.release();
  }
}

// ----------------------------------------------------------------- writing
// The vault holds finished answers and nothing else. Text from a run that died
// (a timeout's partial, an error's leftovers) goes under <vault>/failed/, so a
// scan of the vault never means sorting real answers from debris.
function writeAnswerFile(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode: 0o600 });
}

// ----------------------------------------------------------------- providers
function cmdProviders(opt) {
  const infos = providerInfo();
  const implemented = infos.filter((i) => i.state === 'implemented').length;
  const lines = infos.map((i) => ({
    provider: i.id,
    state: i.state,
    model: i.defaults.model,
    reasoning: i.defaults.reasoning,
    app: i.app_url,
    label: i.label,
  }));
  const result = {
    status: STATUS.OK,
    ms: 0,
    detail: { providers: infos.length, implemented, skeleton: infos.length - implemented },
    lines,
  };
  if (opt.json) {
    process.stdout.write(JSON.stringify({
      status: STATUS.OK,
      providers: infos,
      implemented,
      skeleton: infos.length - implemented,
    }) + '\n');
  } else {
    for (const l of lines) {
      process.stdout.write(verdictLine(l) + '\n');
    }
    process.stdout.write(verdictLine({
      status: STATUS.OK, providers: infos.length, implemented, skeleton: infos.length - implemented,
    }) + '\n');
  }
  return 0;
}

// -------------------------------------------------------------------- doctor
function checkOutDir(dir) {
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, fsConstants.W_OK);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String((e && e.code) || e) };
  }
}

async function cmdDoctor(opt) {
  const checks = [];
  const add = (check, status, detail) => checks.push({ check, status, detail: String(detail ?? '') });

  const major = Number(String(process.versions.node).split('.')[0]);
  add('node', major >= 22 ? 'ok' : 'fail', 'v' + process.versions.node);
  add('root', existsSync(join(ROOT, 'bin', 'ai-gw')) ? 'ok' : 'fail', ROOT);

  const stateDir = opt.stateDir;
  let stateOk = false;
  try { stateOk = statSync(stateDir).isDirectory(); } catch { stateOk = false; }
  add('state-dir', stateOk ? 'ok' : 'fail', stateDir);

  const sock = inspectSocket(stateDir);
  add('daemon-socket', sock.exists && sock.isSocket ? 'ok' : 'fail', (sock.exists ? (sock.isSocket ? 'socket' : 'not_a_socket') : 'missing') + ' ' + sock.path);

  let daemon = null;
  let contract = null;
  if (sock.exists && sock.isSocket) {
    const bridge = new CdpBridge({ stateDir, connectTimeoutMs: 2500, defaultTimeoutMs: 6000 });
    try {
      const st = await bridge.status({ timeoutMs: 6000 });
      daemon = st;
      const okDaemon = !!(st.parsed && st.parsed.daemon === 'up');
      add('daemon', okDaemon ? 'ok' : 'fail', st.raw.slice(0, 200) || 'no status line');
      if (st.parsed && st.parsed.chrome) {
        add('chrome', st.parsed.chrome === 'up' || st.parsed.chrome === 'remote' ? 'ok' : 'warn', 'chrome=' + st.parsed.chrome);
      }
      // The daemon is up: is it the daemon ai-gw knows how to drive? A down
      // daemon stays F-NET/daemon_down and never reaches this check.
      if (okDaemon) {
        try {
          contract = await checkCompat(bridge, { status: st, timeoutMs: 6000 });
          add(
            'daemon-contract',
            contract.ok ? (contract.unverified.length ? 'warn' : 'ok') : 'fail',
            compatLine(contract)
          );
        } catch (e) {
          const ce = asContractError(e);
          add('daemon-contract', 'fail', (ce.status + '/' + ce.reason + (ce.detail && ce.detail.fix ? ' · ' + ce.detail.fix : '')).slice(0, 900));
          // Only an actual surface mismatch becomes F-INCOMPAT; a lost
          // connection mid-check falls through to the normal mapping.
          if (ce.status === STATUS.INCOMPAT) {
            contract = {
              ok: false,
              missing: (ce.detail && ce.detail.missing) || ['run'],
              fix: (ce.detail && ce.detail.fix) || '',
              protocol: {},
              version: {},
              unverified: [],
              source: 'probe',
            };
          }
        }
      }
    } catch (e) {
      const ce = asContractError(e);
      add('daemon', 'fail', ce.status + '/' + ce.reason);
    }
  } else {
    add('daemon', 'fail', 'socket missing — daemon not running');
  }

  const lock = inspectLock({ lockDir: opt.lockDir, stateDir });
  add('lock', lock.held ? 'warn' : 'ok', lock.held ? `held pid=${lock.holder && lock.holder.pid}` : (lock.stale ? 'stale=' + lock.stale : 'free'));

  const out = checkOutDir(defaultVaultRoot());
  add('out-dir', out.ok ? 'ok' : 'fail', out.ok ? defaultVaultRoot() : out.error);
  // The vault's own bookkeeping, read-only: notes on disk vs what the manifest
  // claims. A mismatch is a warning with the repair command in it — doctor must
  // not quietly rebuild the index it is supposed to be checking.
  try {
    const notes = listNotes(defaultVaultRoot());
    const man = readManifest(defaultVaultRoot());
    if (!man) add('notes', notes.length ? 'warn' : 'ok', `notes=${notes.length} manifest=missing (ai-gw-notes rebuild)`);
    else if (man.count !== notes.length) add('notes', 'warn', `notes=${notes.length} manifest=${man.count} (ai-gw-notes rebuild)`);
    else add('notes', 'ok', `notes=${notes.length} manifest=${man.count}`);
  } catch (e) {
    add('notes', 'warn', String((e && e.code) || e));
  }

  const infos = providerInfo();
  const impl = infos.filter((i) => i.state === 'implemented').map((i) => i.id);
  const skel = infos.filter((i) => i.state !== 'implemented').map((i) => i.id);
  add('adapters', impl.length ? 'ok' : 'fail', `implemented=${impl.join(',') || '-'} skeleton=${skel.join(',') || '-'}`);

  const fails = checks.filter((c) => c.status === 'fail');
  const warns = checks.filter((c) => c.status === 'warn');
  const critical = new Set(['node', 'root', 'state-dir', 'daemon-socket', 'daemon', 'adapters']);
  // A live daemon with the wrong surface is its own outcome: retrying or
  // restarting changes nothing until one side is updated.
  const incompat = !!(contract && !contract.ok);
  let status = STATUS.OK;
  if (incompat) {
    status = STATUS.INCOMPAT;
  } else if (fails.length) {
    status = fails.some((c) => critical.has(c.check)) ? STATUS.NET : STATUS.INTERNAL;
  }

  const result = {
    status,
    reason: incompat ? 'daemon_contract_mismatch' : (fails.length ? 'checks_failed' : ''),
    ms: 0,
    detail: {
      checks: checks.length,
      fail: fails.length,
      warn: warns.length,
      ...(incompat ? { missing: contract.missing, fix: contract.fix || '' } : {}),
    },
    lines: checks,
  };

  if (opt.json) {
    process.stdout.write(JSON.stringify({
      status,
      ok: status === STATUS.OK,
      checks,
      fail: fails.length,
      warn: warns.length,
      daemon: daemon && daemon.parsed ? daemon.parsed : null,
      contract: contract ? compatDetail(contract) : null,
    }) + '\n');
  } else {
    for (const c of checks) {
      process.stdout.write(`check=${c.check} status=${c.status} detail=${JSON.stringify(c.detail)}\n`);
    }
    process.stdout.write(verdictLine({
      status, checks: checks.length, fail: fails.length, warn: warns.length,
      missing: incompat ? contract.missing.join(',') : undefined,
      fix: incompat && contract.fix ? contract.fix : undefined,
    }) + '\n');
  }
  return exitCodeFor(status);
}

// ---------------------------------------------------------------------- main
export async function main(argv) {
  const { opt, error, command } = parseArgs(argv);

  if (error) {
    const opt2 = opt || { json: false };
    const result = {
      status: STATUS.BADARG,
      reason: error.reason,
      provider: opt2.provider || '',
      model: opt2.model || '',
      reasoning: opt2.reasoning || '',
      ms: 0,
      detail: { flag: error.flag, value: error.value },
    };
    emit(result, opt2);
    if (!opt2.json) process.stderr.write(HELP.split('\n').slice(0, 3).join('\n') + '\n');
    return exitCodeFor(result.status);
  }

  if (opt.version || command === 'version') {
    process.stdout.write(`ai-gw ${VERSION} (node ${process.version})\n`);
    return 0;
  }
  if (opt.help || !command || command === 'help') {
    process.stdout.write(HELP);
    return command === 'help' || opt.help ? 0 : exitCodeFor(STATUS.BADARG);
  }

  try {
    if (command === 'ask') {
      const result = await cmdAsk(opt);
      return emit(result, opt);
    }
    if (command === 'providers') return cmdProviders(opt);
    if (command === 'doctor') return await cmdDoctor(opt);
    if (command === 'notes') {
      return runNotesCli(opt.positionals, {
        tags: opt.tags,
        limit: opt.limit,
        json: opt.json,
        outRoot: opt.out || '',
      });
    }
    const result = {
      status: STATUS.BADARG,
      reason: 'unknown_command',
      provider: opt.provider,
      model: opt.model,
      reasoning: opt.reasoning,
      ms: 0,
      detail: { command },
    };
    emit(result, opt);
    return exitCodeFor(result.status);
  } catch (e) {
    const ce = asContractError(e);
    const result = {
      status: ce.status,
      reason: ce.reason,
      provider: opt.provider,
      model: opt.model,
      reasoning: opt.reasoning,
      ms: 0,
      detail: ce.detail,
    };
    emit(result, opt);
    return exitCodeFor(result.status);
  }
}
