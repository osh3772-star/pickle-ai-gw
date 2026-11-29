// ai-gw · adapters/chatgpt.mjs
//
// Adapter #2 — SKELETON. The contract is implemented (so the CLI, the verdict
// and `providers` behave the same), but every phase answers
// F-UNSUPPORTED_YET so a caller can never mistake an unfinished adapter for a
// working one.
//
// What the real implementation must do, in order (same five phases as Gemini):
//
//   1. checkAuth()
//      - goto https://chatgpt.com/
//      - signed out shows a "Log in" / "로그인" link and no composer.
//      - Cloudflare/Turnstile challenge must be reported as F-AUTH with
//        reason=challenge (it is a human gate, not a bug).
//      - selectors: a[href*="/auth/login"], button[data-testid="login-button"],
//        composer #prompt-textarea
//
//   2. ensureModelAndReasoning()
//      - ChatGPT's equivalent of Gemini's mode button is the model switcher:
//          button[data-testid="model-switcher-dropdown-button"]
//            (fallback button[aria-haspopup="menu"][aria-label*="모델"])
//      - the menu is [role="menu"] with [role="menuitemradio"] entries; the
//        reasoning level is a separate "Thinking"/"추론" group in newer builds
//        (menu item text "높음"/"High"), or a submenu entry.
//      - readback: the switcher's label must contain the model id AND the
//        reasoning word; otherwise F-MODEL. Never send on an unverified mode.
//      - reasoning map: high→"높음/High", standard→"보통/Standard",
//        low→"낮음/Low", auto→"자동/Auto" (reuse lib/gemini-mode.mjs — the
//        matcher is provider-neutral by design).
//
//   3. submitPrompt()
//      - composer: #prompt-textarea (contenteditable ProseMirror div)
//      - insert with Input.insertText in chunks; verify with the same
//        comparePrompt() rule as Gemini (lib/gemini-mode.mjs / gemini.mjs)
//      - send: button[data-testid="send-button"], fallback Enter
//
//   4. waitForCompletion()
//      - stop button: button[data-testid="stop-button"]
//      - answer nodes: div[data-message-author-role="assistant"]
//      - completion = stop gone AND answer text stable for AI_GW_STABLE_MS
//      - a "Continue generating" button after a cut-off answer must be treated
//        as incomplete (F-TIMEOUT with reason=truncated), never as an answer.
//
//   5. extractMarkdown()
//      - answer body: div[data-message-author-role="assistant"] .markdown
//      - reuse lib/dom2md.mjs serializeResponse + treeToMarkdown unchanged
//      - optional: button[data-testid="copy-turn-action-button"] (needs
//        clipboard permission, so it is a fallback only)
//
// Non-goals until the skeleton is filled in: file uploads, image generation,
// projects/memory toggles, and multi-turn threading beyond --keep-alive.

import { ProviderAdapter } from './base.mjs';
import { ContractError, STATUS } from '../lib/contract.mjs';

export const CHATGPT_PLANNED = {
  appUrl: 'https://chatgpt.com/',
  editor: ['#prompt-textarea', 'div[contenteditable="true"][data-virtualkeyboard="true"]'],
  send: ['button[data-testid="send-button"]', 'button[aria-label*="Send" i]'],
  stop: ['button[data-testid="stop-button"]', 'button[aria-label*="Stop" i]'],
  modelButton: ['button[data-testid="model-switcher-dropdown-button"]', 'button[aria-haspopup="menu"][aria-label*="모델"]'],
  optionSelectors: ['[role="menu"] [role="menuitemradio"]', '[role="listbox"] [role="option"]', '[role="menuitemradio"]'],
  answers: ['div[data-message-author-role="assistant"]'],
  login: ['a[href*="/auth/login"]', 'button[data-testid="login-button"]'],
};

export class ChatGptAdapter extends ProviderAdapter {
  static id = 'chatgpt';
  static label = 'OpenAI ChatGPT (web)';
  static state = 'skeleton';
  static appUrl = 'https://chatgpt.com/';

  planned() {
    return CHATGPT_PLANNED;
  }

  async checkAuth() { this.notYet('checkAuth'); }
  async ensureModelAndReasoning() { this.notYet('ensureModelAndReasoning'); }
  async submitPrompt() { this.notYet('submitPrompt'); }
  async waitForCompletion() { this.notYet('waitForCompletion'); }
  async extractMarkdown() { this.notYet('extractMarkdown'); }

  notYet(method) {
    throw new ContractError(STATUS.UNSUPPORTED, 'adapter_skeleton', {
      provider: 'chatgpt',
      method,
      planned: Object.keys(CHATGPT_PLANNED).length,
      note: 'adapter #2 is a contract-complete skeleton; see the selector contract at the top of adapters/chatgpt.mjs',
    });
  }
}

export default ChatGptAdapter;
