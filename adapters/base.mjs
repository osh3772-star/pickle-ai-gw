// ai-gw · adapters/base.mjs
//
// The interface every provider adapter implements, plus the plumbing that must
// behave identically for all of them:
//
//   checkAuth()               → F-AUTH when the browser is signed out/expired
//   ensureModelAndReasoning() → verify the exact model + reasoning level before
//                               any prompt is sent; F-MODEL when it cannot be
//                               confirmed (never send on a guess)
//   submitPrompt(prompt)      → insert, verify insertion, send
//   waitForCompletion()       → wait for streaming to stop *and* the text to settle
//   extractMarkdown()         → the answer as Markdown
//
// A provider that implements these five needs no other change in the gateway:
// the CLI, the lock, the verdict and the JSON schema are shared.

import { ContractError, STATUS, fail } from '../lib/contract.mjs';
import { buildScript, parseMarked } from '../lib/cdp-bridge.mjs';

export class ProviderAdapter {
  static id = 'base';
  static label = 'Base';
  static state = 'abstract';
  static appUrl = '';

  constructor(ctx) {
    this.ctx = ctx; // {bridge, stateDir, model, reasoning, timeoutMs, deadline, log, keepAlive, newChat, space, pageLabel}
  }

  get id() { return this.constructor.id; }
  get label() { return this.constructor.label; }

  async checkAuth() { throw new ContractError(STATUS.UNSUPPORTED, 'not_implemented', { method: 'master.checkAuth' }); }
  async ensureModelAndReasoning() { throw new ContractError(STATUS.UNSUPPORTED, 'not_implemented', { method: 'master.ensureModelAndReasoning' }); }
  async submitPrompt() { throw new ContractError(STATUS.UNSUPPORTED, 'not_implemented', { method: 'master.submitPrompt' }); }
  async waitForCompletion() { throw new ContractError(STATUS.UNSUPPORTED, 'not_implemented', { method: 'master.waitForCompletion' }); }
  async extractMarkdown() { throw new ContractError(STATUS.UNSUPPORTED, 'not_implemented', { method: 'master.extractMarkdown' }); }

  // Close anything this run kept alive. Adapters that never keep a tab (all
  // skeletons) do not need to do anything; Gemini overrides it with a phase
  // that drops the page from its space.
  async release() { return { ok: true, skipped: true }; }

  // Run one page-side phase in the daemon. `body` is the script body; it must
  // end by calling __aiGwEmit({...}).
  async phase(name, body, { keep = true, timeoutMs } = {}) {
    const left = this.ctx.deadline - Date.now();
    if (left <= 0) {
      fail(STATUS.TIMEOUT, 'deadline', { phase: name, timeout_ms: this.ctx.timeoutMs });
    }
    const budget = Math.max(1000, Math.min(left, Number(timeoutMs) || left));
    const script = buildScript({
      space: this.ctx.space,
      pageLabel: this.ctx.pageLabel,
      body,
      keep,
    });

    let res;
    try {
      res = await this.ctx.bridge.run(script, { timeoutMs: budget });
    } catch (e) {
      if (e instanceof ContractError) {
        e.detail = { ...(e.detail || {}), phase: name };
        throw e;
      }
      throw e;
    }

    const parsed = parseMarked(res.stdout);
    if (!parsed) {
      fail(STATUS.JS, 'phase_no_result', {
        phase: name,
        code: res.code,
        stderr: String(res.stderr || '').slice(0, 400),
        stdout_tail: String(res.stdout || '').slice(-300),
      });
    }
    if (parsed.__error) {
      const err = String(parsed.__error);
      // The daemon's own failures arrive here too (its Chrome could not start,
      // the renderer pool is exhausted). Those are F-NET, not page-script bugs.
      if (/chrome_spawn_eagain|ensureChrome|pthread_create|ECONNREFUSED|Target closed|chrome_not_running|cdp-daemon:/i.test(err)) {
        fail(STATUS.NET, 'chrome_unavailable', { phase: name, error: err.slice(0, 400) });
      }
      fail(STATUS.JS, 'phase_exception', { phase: name, error: err.slice(0, 600) });
    }
    return { ...parsed, ms: res.ms };
  }

  cfgJson(cfg) {
    return JSON.stringify(cfg);
  }
}

// Small shared helper: resolve a provider class by id from a registry object.
export function pickAdapter(registry, provider) {
  const entry = registry[provider];
  if (!entry) fail(STATUS.BADARG, 'unknown_provider', { provider });
  return entry;
}
