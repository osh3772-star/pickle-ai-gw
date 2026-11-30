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
} from './contract.mjs';
import { acquireLock, releaseLock, inspectLock, defaultLockDir } from './lock.mjs';
import { CdpBridge, inspectSocket } from './cdp-bridge.mjs';
import { checkCompat, compatDetail, compatLine } from './compat.mjs';
import { normalizeReasoning, parseModelSpec, DEFAULT_REASONING } from './gemini-mode.mjs';
import { REGISTRY, PROVIDERS, makeAdapter, providerInfo } from '../adapters/index.mjs';
import { treeToMarkdown } from './dom2md.mjs';

export const VERSION = '1.0.0';
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_STATE_DIR = '/workspace/pickle-ultra/.state';
export const DEFAULT_TIMEOUT_S = 180;

const HELP = `ai-gw ${VERSION} — multi-AI web gateway (adapter #1: Gemini 4 Neon · high)

usage:
  ai-gw ask --provider gemini -p "질문" [options]
  ai-gw ask --provider gemini -f prompt.md -o answer.md [options]
  ai-gw providers [--json]
  ai-gw doctor [--json]

ask options:
  --provider gemini|chatgpt|claude   provider (default: gemini)
  --model <name>                     model spec (default: gemini 4-neon)
  --reasoning <level>                high|standard|low|auto (default: high)
  -p, --prompt <text>                prompt text
  -f, --prompt-file <path>           prompt from a UTF-8 file ('-' = stdin)
  -o, --out <path>                   write the answer here (.md)
      --json                         print one JSON object instead of a verdict line
      --stdout                       print the answer body to stdout, verdict to stderr
      --state-dir <path>             browser state dir (default: ${DEFAULT_STATE_DIR})
      --timeout <sec>                whole-run budget in seconds (default: ${DEFAULT_TIMEOUT_S})
      --keep-alive                   keep the conversation tab (and thread) after the run
      --new-chat                     open a fresh chat before asking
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
  'no-frontmatter', 'verbose',
]);

const VALUE_FLAGS = new Set([
  'provider', 'model', 'reasoning', 'prompt', 'prompt-file', 'out',
  'state-dir', 'timeout', 'lock-dir', 'space',
]);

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
    stateDir: process.env.AI_GW_STATE_DIR || DEFAULT_STATE_DIR,
    timeoutS: DEFAULT_TIMEOUT_S,
    lockDir: process.env.AI_GW_LOCK_DIR || defaultLockDir(ROOT),
    space: '',
    help: false,
    version: false,
    quiet: false,
    verbose: false,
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
    if (!raw.startsWith('-')) return { opt, error: { flag: raw, reason: 'unexpected_positional' }, command: opt.command };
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
      if (seen.has(name)) return { opt, error: { flag: '--' + name, reason: 'duplicate_flag' }, command: opt.command };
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
  else if (name === 'help') opt.help = true;
  else if (name === 'version') opt.version = true;
  else if (name === 'quiet') opt.quiet = true;
  else if (name === 'verbose') opt.verbose = true;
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
    partial: result.partial,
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

function nowStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function resolveOutPath(opt) {
  const name = `${nowStamp()}-${opt.provider}.md`;
  if (!opt.out) return join(process.env.AI_GW_OUT_DIR || join(ROOT, 'out'), name);
  let p = opt.out;
  if (!isAbsolute(p)) p = resolve(process.cwd(), p);
  try {
    if (statSync(p).isDirectory()) return join(p, name);
  } catch {}
  if (/[\\/]$/.test(opt.out)) return join(p, name);
  return p;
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
  const reasoning = normalizeReasoning(opt.reasoning || entry.defaults.reasoning) || '';

  const base = { provider, model, reasoning: reasoning || opt.reasoning || entry.defaults.reasoning };
  if (!reasoning) {
    return { ...base, status: STATUS.BADARG, reason: 'invalid_reasoning', ms: 0 };
  }
  if (!parseModelSpec(model).name) {
    return { ...base, status: STATUS.BADARG, reason: 'invalid_model', ms: 0 };
  }

  let prompt;
  try {
    prompt = readPrompt(opt);
  } catch (e) {
    const ce = asContractError(e, STATUS.BADARG);
    return { ...base, status: ce.status, reason: ce.reason, detail: ce.detail, ms: Date.now() - started };
  }
  if (!prompt.trim()) return { ...base, status: STATUS.BADARG, reason: 'empty_prompt', ms: Date.now() - started };

  const outPath = resolveOutPath(opt);
  const timeoutMs = Math.round(opt.timeoutS * 1000);
  const deadline = started + timeoutMs;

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
  let adapter = null;
  let keepForRun = true; // the tab must survive between phases of this run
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
      keepAlive: opt.keepAlive,
      newChat: opt.newChat,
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
    if (opt.newChat) {
      const nc = await adapter.startNewChat();
      if (!nc.ok) warnings.push('new_chat_not_found');
    }
    const mode = await adapter.ensureModelAndReasoning();
    if (mode && mode.warnings && mode.warnings.length) warnings.push(...mode.warnings);

    const sub = await adapter.submitPrompt(prompt);
    const done = await adapter.waitForCompletion({ turnsBefore: sub.turns_before, lenBefore: sub.len_before });
    const md = await adapter.extractMarkdown();

    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, md.markdown, { mode: 0o600 });

    const result = {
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
      detail: {
        url: auth.url,
        reused: auth.reused,
        mode_raw: (mode && mode.raw) || '',
        insert: sub.insert,
        send_via: sub.via,
        stop_seen: done.stop_seen,
        waited_ms: done.waited_ms,
      },
    };
    return result;
  } catch (e) {
    const ce = asContractError(e);
    const result = {
      ...base,
      status: ce.status,
      reason: ce.reason,
      warnings,
      ms: Date.now() - started,
      detail: ce.detail,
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
          const partialPath = outPath.replace(/\.md$/, '') + '.partial.md';
          mkdirSync(dirname(partialPath), { recursive: true });
          writeFileSync(partialPath, partial.markdown, { mode: 0o600 });
          result.partial = partialPath;
          result.chars = partial.chars;
        }
      } catch {}
    }
    return result;
  } finally {
    if (adapter && !opt.keepAlive) {
      try { await adapter.release(); } catch {}
    }
    lock.release();
  }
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

  const out = checkOutDir(join(ROOT, 'out'));
  add('out-dir', out.ok ? 'ok' : 'fail', out.ok ? join(ROOT, 'out') : out.error);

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
