// ai-gw · adapters/index.mjs — the provider registry.
//
// Adding provider #2/#3 means: implement the class, register it here, and
// nothing else in the gateway changes. `state` is what `providers` and the CLI
// report; a skeleton answers F-UNSUPPORTED_YET rather than pretending.

import GeminiAdapter from './gemini.mjs';
import ChatGptAdapter from './chatgpt.mjs';
import ClaudeAdapter from './claude.mjs';

export const REGISTRY = {
  gemini: { Adapter: GeminiAdapter, id: 'gemini', state: 'implemented', defaults: { model: '4-neon', reasoning: 'high' } },
  chatgpt: { Adapter: ChatGptAdapter, id: 'chatgpt', state: 'skeleton', defaults: { model: 'auto', reasoning: 'high' } },
  claude: { Adapter: ClaudeAdapter, id: 'claude', state: 'skeleton', defaults: { model: 'auto', reasoning: 'high' } },
};

export const PROVIDERS = Object.keys(REGISTRY);

export function makeAdapter(provider, ctx) {
  const entry = REGISTRY[provider];
  if (!entry) return null;
  return new entry.Adapter(ctx);
}

export function providerInfo() {
  return Object.values(REGISTRY).map((e) => ({
    id: e.id,
    label: e.Adapter.label,
    state: e.state,
    app_url: e.Adapter.appUrl,
    defaults: e.defaults,
  }));
}
