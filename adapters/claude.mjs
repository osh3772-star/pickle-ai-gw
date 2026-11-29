// ai-gw · adapters/claude.mjs
//
// Adapter #3 — SKELETON, same rules as adapters/chatgpt.mjs: full contract,
// every phase F-UNSUPPORTED_YET until it is built.
//
// Planned flow for claude.ai (the web app, not the API):
//
//   1. checkAuth()
//      - goto https://claude.ai/new
//      - signed out: the composer is absent and a "Continue with Google" /
//        "로그인" button is shown → F-AUTH reason=login_required
//      - selectors: a[href*="/login"], button[data-testid="login-with-google-btn"]
//
//   2. ensureModelAndReasoning()
//      - model menu: button[data-testid="model-selector-dropdown"]
//        (fallback: button[aria-haspopup="menu"])
//      - entries: [role="menuitemradio"] with text like "Sonnet 4.5",
//        "Opus 4.1"; the reasoning control is the extended-thinking toggle or
//        the "Thinking" model variant.
//      - two shapes must be handled and read back before sending:
//          a) thinking as a menu entry, b) thinking as a toggle switch
//        (button[role="switch"][aria-checked]).
//      - readback = switcher label contains model id AND the thinking state
//        the caller asked for; else F-MODEL.
//
//   3. submitPrompt()
//      - composer: div.ProseMirror[contenteditable="true"]
//      - send: button[aria-label="Send Message"], fallback Enter
//      - same insert verification as Gemini (chunked insertText, compare)
//
//   4. waitForCompletion()
//      - stop: button[aria-label="Stop Response"]
//      - answer: div[data-testid="assistant-message"] /
//        div.font-claude-response
//      - completion = stop gone AND text stable for AI_GW_STABLE_MS
//
//   5. extractMarkdown()
//      - body: div.font-claude-response .standard-markdown, else the message div
//      - reuse lib/dom2md.mjs unchanged
//
// Claude also has a "Retry"/"Continue" affordance after a truncation; like
// ChatGPT's, it must be reported (F-TIMEOUT reason=truncated), not silently
// returned as the answer.

import { ProviderAdapter } from './base.mjs';
import { ContractError, STATUS } from '../lib/contract.mjs';

export const CLAUDE_PLANNED = {
  appUrl: 'https://claude.ai/new',
  editor: ['div.ProseMirror[contenteditable="true"]', 'div[contenteditable="true"][aria-label*="메시지"]'],
  send: ['button[aria-label="Send Message"]', 'button[aria-label*="보내기"]'],
  stop: ['button[aria-label="Stop Response"]', 'button[aria-label*="중지"]'],
  modelButton: ['button[data-testid="model-selector-dropdown"]', 'button[aria-haspopup="menu"]'],
  optionSelectors: ['[role="menuitemradio"]', '[role="listbox"] [role="option"]', '[role="option"]'],
  thinkingSwitch: ['button[role="switch"][aria-checked]'],
  answers: ['div[data-testid="assistant-message"]', 'div.font-claude-response'],
  login: ['a[href*="/login"]', 'button[data-testid="login-with-google-btn"]'],
};

export class ClaudeAdapter extends ProviderAdapter {
  static id = 'claude';
  static label = 'Anthropic Claude (web)';
  static state = 'skeleton';
  static appUrl = 'https://claude.ai/new';

  planned() {
    return CLAUDE_PLANNED;
  }

  async checkAuth() { this.notYet('checkAuth'); }
  async ensureModelAndReasoning() { this.notYet('ensureModelAndReasoning'); }
  async submitPrompt() { this.notYet('submitPrompt'); }
  async waitForCompletion() { this.notYet('waitForCompletion'); }
  async extractMarkdown() { this.notYet('extractMarkdown'); }

  notYet(method) {
    throw new ContractError(STATUS.UNSUPPORTED, 'adapter_skeleton', {
      provider: 'claude',
      method,
      planned: Object.keys(CLAUDE_PLANNED).length,
      note: 'adapter #3 is a contract-complete skeleton; see the selector contract at the top of adapters/claude.mjs',
    });
  }
}

export default ClaudeAdapter;
