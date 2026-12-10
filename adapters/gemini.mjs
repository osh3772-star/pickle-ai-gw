// ai-gw · adapters/gemini.mjs
//
// Adapter #1: Google Gemini on the web, pinned to a specific model + reasoning
// level before every prompt.
//
// The safety property this file exists for: a prompt must never be sent on a
// mode the operator did not ask for. Gemini's UI silently keeps whatever mode
// the last session ended in, so "the prompt went through" is not the same as
// "the prompt went through on 4 Neon · 높음". Every run therefore reads the mode
// button, compares it, resets it through the menu when it differs, reads it
// back, and only then types. If the readback never matches, the run ends as
// F-MODEL with what was actually seen — no prompt is sent.
//
// Selector policy: each logical target has an ordered list, because the web app
// is a moving target (bard-mode-switcher today, something else tomorrow). A
// missing selector is reported with what *was* found rather than as a generic
// timeout, so the live verification step (README §Live check) can be done in
// minutes.

import { writeFileSync } from 'node:fs';
import { ProviderAdapter } from './base.mjs';
import { STATUS, ContractError, fail, sleep } from '../lib/contract.mjs';
import {
  parseModeLabel,
  modeMatches,
  isModelOption,
  isReasoningOption,
  parseReasoningOption,
  looksLikeModel,
  formatMode,
  modelSupportsReasoning,
  pillTokensFor,
  DEFAULT_MODEL,
  DEFAULT_REASONING,
} from '../lib/gemini-mode.mjs';
import { treeToMarkdown, serializeResponse, DEFAULT_SKIP_CLASSES, DEFAULT_SKIP_LABELS, DEFAULT_SKIP_TAGS } from '../lib/dom2md.mjs';
import { GEN_POST_RE, GEN_RPCIDS, MAX_RPCS, rpcIdOf, classifyGenerationPost, countGenerationPosts, netSummary, promptDropped, promptStalled, STALE_STOP_NOTE } from '../lib/netpost.mjs';
import { stallWindowMs } from '../lib/budget.mjs';
import {
  pageProbe, pageReasoningLevel, pageIsModelOption, findAndTag, tagIndexedOption, clearMarker, selectEditorContents, pageDismissConsent,
  pageOpenChatMenu, pageClickChatDeleteItem, pageClickChatConfirm, pageChatGone,
} from './gemini-page.mjs';

// Conversation id from a Gemini URL (`https://gemini.google.com/app/<id>`).
// '' means "a blank new chat" — no conversation exists yet, which is exactly
// what the cleanup's safety rule needs to tell apart from "an existing chat".
export function chatIdOf(url) {
  const m = String(url == null ? '' : url).match(/\/app\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : '';
}

export const GEMINI_CFG = {
  modeButton: [
    'bard-mode-switcher button',
    'bard-mode-switcher [role="button"]',
    // 2026-11 UI: aria-label is "모드 선택 도구 열기, 현재 Neon 높음 모드 사용 중".
    // The old loose `[aria-label*="모델"]` also matched a conversation row's
    // "… 모델 문의 옵션 더보기" button in the sidebar, which is how a missing
    // pill used to be read as a mode button with gibberish text.
    'button[aria-label*="모드 선택"]',
    'button[aria-label*="모델 선택"]',
    'button[aria-label*="mode picker" i]',
    'gem-mode-picker button',
    'bard-mode-switcher',
  ],
  editor: [
    'rich-textarea .ql-editor[contenteditable="true"]',
    'rich-textarea textarea',
    'div[contenteditable="true"][role="textbox"]',
    'textarea[aria-label*="메시지"]',
    'textarea[aria-label*="prompt" i]',
  ],
  send: [
    'button.send-button',
    'button[aria-label*="보내기"]',
    'button[aria-label*="Send"]',
    'button[mattooltip*="보내기"]',
  ],
  stop: [
    'button[aria-label*="중지"]',
    'button[aria-label*="Stop"]',
    'button.stop-icon',
    'button[aria-label*="생성 중지"]',
  ],
  signIn: [
    'a[href*="ServiceLogin"]',
    'a[href*="accounts.google.com/signin"]',
    'a[href*="accounts.google.com/v3/signin"]',
    'a[href*="/signin/v2"]',
    'button[aria-label="로그인"]',
    'a[aria-label="로그인"]',
  ],
  turns: ['model-response', 'message-content.model-response-text', '.model-response-text'],
  // The consent/notice banner over the composer (2026-11-30). The measured chain
  // is section.gem-banner-container < gem-banner < condensed-tos-disclaimer, and
  // its one confirm button is [확인]. `accept` is an exact-text list (punctuation
  // trimmed): a banner offering only 취소/닫기/설정 is left alone and reported.
  consent: {
    banners: [
      'condensed-tos-disclaimer',
      'section.gem-banner-container condensed-tos-disclaimer',
      'section.gem-banner-container',
    ],
    buttons: ['button', '[role="button"]', 'a[role="button"]'],
    accept: ['확인', '동의', '동의합니다', '확인했습니다', 'Accept', 'I agree', 'Agree', 'Got it'],
  },
  optionSelectors: [
    // 2026-11 UI: the picker is a `gem-menu` popover inside bard-mode-switcher
    // (not the app-wide .cdk-overlay-container), and "사고 수준" opens a second
    // `gem-menu` submenu whose rows stay in the DOM while it is closed.
    'gem-menu [role="menuitemradio"]',
    'gem-menu [role="menuitem"]',
    '[data-ai-gw-menu] [role="menuitemradio"]',
    'cdk-overlay-container [role="menuitemradio"]',
    '.cdk-overlay-container [role="menuitemradio"]',
    'cdk-overlay-container [role="menuitem"]',
    'cdk-overlay-container [role="option"]',
    '.cdk-overlay-container [role="option"]',
    'gem-mode-picker [role="menuitemradio"]',
    'gem-mode-picker button',
    'mat-menu [role="menuitem"]',
    'mat-option',
  ],
  newChat: [
    // 2026-12 UI: two anchors carry the label — the sidebar's sparkle button
    // (a.side-nav-sparkle-button) and the "새 채팅" list item. The class anchors go
    // first because the list item can be off-screen in a collapsed sidebar.
    'a.side-nav-sparkle-button[aria-label*="새 채팅"]',
    'a.mat-mdc-list-item[aria-label*="새 채팅"]',
    'button[aria-label*="새 채팅"]',
    'a[aria-label*="새 채팅"]',
    'button[aria-label*="New chat" i]',
    'a[aria-label*="New chat" i]',
  ],
  response: [
    'model-response message-content .markdown',
    'model-response .markdown',
    'message-content.model-response-text',
    'model-response message-content',
    '.model-response-text',
    'model-response',
  ],
  marker: 'data-ai-gw-pick',
  // --- conversation cleanup (the run deletes the chat it made) -------------
  // The sidebar's conversation rows. `a[href^="/app/"]` is the identity all of
  // them share (href = /app/<conversation id>); the container anchors are kept
  // for an older layout where the row itself is a list item wrapping the link.
  chatRow: [
    'conversations-list a[href^="/app/"]',
    'side-nav a[href^="/app/"]',
    'a[href^="/app/"]',
    'bard-sidenav a[href*="/app/"]',
  ],
  // The ⋯ button of one row. Measured label shape (2026-11 UI): "<title> 옵션
  // 더보기". A row menu is matched only inside the row's own container, so the
  // same wording elsewhere on the page cannot be mistaken for it.
  chatMenu: [
    'button[aria-label*="옵션 더보기"]',
    'button[aria-label*="옵션"]',
    'button[aria-label*="more options" i]',
    '[role="button"][aria-label*="옵션 더보기"]',
    'button[aria-label*="more" i]',
  ],
  chatMenuItems: [
    '[role="menuitem"]',
    'gem-menu-item',
    'gem-menu [role="menuitem"]',
    'mat-menu-item',
    '.mat-mdc-menu-item',
    'button[role="menuitem"]',
    '.cdk-overlay-pane [role="menuitem"]',
    'mat-menu button',
    '.cdk-overlay-pane button',
  ],
  // Exact labels (trimmed, case-folded). "삭제" is the row action; the dialog's
  // confirm button carries the same word.
  chatDeleteLabels: ['삭제', '삭제하기', 'Delete'],
  chatDialog: ['mat-dialog-container', '[role="dialog"]', '.cdk-dialog-container', '.mat-mdc-dialog-container', 'gem-dialog'],
  chatDialogButtons: ['button', '[role="button"]'],
};

function num(envName, dflt) {
  const v = Number(process.env[envName]);
  return Number.isFinite(v) && v >= 0 ? v : dflt;
}

export function authLike(facts) {
  if (!facts) return false;
  const url = String(facts.url || '');
  if (/^https?:\/\/accounts\.google\.com\//.test(url)) return true;
  if (/\/signin(\/|$|\?)/i.test(url) && !/gemini\.google\.com/.test(url)) return true;
  if (/consent\.google\.com/.test(url)) return true;
  // A sign-in link only means "signed out" when the app itself is absent — a
  // signed-in page can still carry an accounts.google.com link (account menu).
  if (facts.signIn && !facts.editor) return true;
  if (!facts.editor && /로그인이 필요|다시 로그인|Sign in to continue|로그인하고/i.test(String(facts.bodyText || ''))) return true;
  return false;
}

// What the app shows outside the answer. A body that is *only* one of these is
// furniture the extraction grabbed by mistake; reporting it as `ok` would be a
// silent wrong answer. Kept deliberately exact-match so a genuinely short answer
// ("2026년 11월 30일 월요일입니다.") still passes.
export const UI_LABELS = [
  '자동 모드', '심층 분석', '높음', '매우 철저함', '확인', '동의', '복사', '좋아요', '싫어요', '공유',
  '로그인', '더 많은 이용 권한을 얻으세요', 'Gemini', '제미나이', '새 채팅',
  '메시지를 입력하세요', 'Gemini에게 물어보기', '무엇을 도와드릴까요?', '오늘', '어제', '대화 시작하기',
];

function normAnswerText(s) {
  return String(s || '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?。？！\s]+$/, '')
    .toLowerCase();
}

// The app's own failure card. Measured 2026-12-01: when a send is dropped the
// composer empties, the app paints its stop button and then writes this card
// where the answer would be — so it can land inside `model-response` and be
// returned as a normal answer (status ok). Kept to a short body so a real answer
// that happens to discuss an error ("오류가 발생했습니다"를 설명하는 글) is not
// mistaken for the card.
export const APP_ERROR_TEXTS = [
  '오류가 발생했습니다',
  '문제가 발생했습니다',
  '오류가 발생했어요',
  '오류가 발생한 것 같습니다',
  '문제가 발생한 것 같습니다',
  // 20차 실측(2026-12-02 07:40): 세 번째 모양. "성공"으로 읽혔다 —
  // chars=39로 노트에 저장됐고 노트 본문이 이 카드였다.
  '요청을 처리하는 데 어려움이 있습니다',
  // 21차 실측(2026-12-02 09:38~09:42): 네 번째 모양. 위 문구와 같은 실행에서
  // 42~49자로 status=ok · recovered=1로 노트에 저장됐다(Q3·Q5). `^` 앵커가
  // 문장 첫머리 "요청하신 …"에 걸려 가운데의 "오류가 발생했"을 놓쳤다.
  '요청하신 작업을 처리하는 중에',
  'Something went wrong',
  'An error occurred',

];
// The card, with or without its retry label underneath ("다시 시도"), so the
// test is "starts with the phrase AND the whole body is short".
//
// 19차 실측(2026-12-02): Gemini는 이 카드를 두 모양으로도 그립니다 —
//   "죄송합니다. 문제가 발생했습니다. 요청을 다시 시도해 주세요."
//   "오류가 발생한 것 같습니다. 다른 작업을 도와드릴까요?"
// 앞의 사과 문장 때문에 `^` 앵커가 빗나가고, 뒤의 "…것 같습니다"는 어미가 달라
// 빗나갔습니다. 둘 다 status=ok · chars=31~35로 **노트에 답처럼 저장됐습니다**.
// 20차 실측(2026-12-02): 세 번째 모양은 **"요청을 처리하는 데 어려움이 있습니다.
// 대신 다른 것을 도와드릴까요?"**(39자)로, '오류/문제'로 시작하지 않아 그대로
// 노트가 됐습니다. 세 모양 모두 같은 서버 쪽 생성 실패의 옷입니다.
// 그래서 (a) 사과 문장 하나를 선택적으로 허용하고, (b) "…것 같습니다" 어미와
// (c) "요청을 처리하는 데 어려움이" 문구를 넣습니다.
// 길이 상한(≤160)은 그대로 둡니다 — 오류 문구를 설명하는 진짜 답은 깁니다.
const APP_ERROR_RE = /^(?:(?:죄송합니다|죄송해요|미안합니다|죄송하지만|Sorry)[.!,。\s]*)?(?:(?:요청하신\s*)?(?:작업|요청)을\s*처리하는\s*(?:중에|데)\s*(?:오류가|문제가)\s*발생했|오류가 발생했|문제가 발생했|오류가 발생한|문제가 발생한|요청을 처리하는 데 어려움이|Something went wrong|An error occurred)/i;

// The card's second half: the offer that follows the failure sentence. It is
// what lets the card be recognised even when the failure sentence is not at the
// start of the body ("요청하신 작업을 처리하는 중에 오류가 발생했습니다.
// 다시 시도해 주시겠어요?"). A real answer explaining an error keeps going
// instead of ending on this offer, and the 160-char cap still applies.
const APP_ERROR_RETRY_RE = /(?:다시\s*시도해\s*(?:주시겠어요|주세요|주십시오|보세요|보시겠어요)|도와드릴까요|다시\s*시도하시겠어요|try\s*again|please\s*try\s*again)/i;

function hasErrorPhrase(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').toLowerCase();
  return APP_ERROR_TEXTS.some((p) => flat.includes(p.toLowerCase()));
}

// '' when the body is plausible, else the reason status the caller fails with.
export function answerSanity(markdown, prompt) {
  const body = normAnswerText(markdown);
  if (!body) return 'empty_response';
  // A short body that is only the app's error card is not an answer. Two shapes
  // count as the card (both live-measured, 2026-12-02):
  //   (a) it opens with the failure sentence (an optional apology before it),
  //   (b) it CONTAINS one of the failure phrases and ends on the retry/help offer
  //       — the fourth shape puts "요청하신 작업을 처리하는 중에" in front, which
  //       is why an anchored test alone returned it as a 43-char answer.
  if (String(markdown || '').trim().length <= 160) {
    const raw = String(markdown || '').trim();
    if (APP_ERROR_RE.test(raw) || (hasErrorPhrase(raw) && APP_ERROR_RETRY_RE.test(raw))) return 'app_error_text';
  }
  if (prompt && body === normAnswerText(prompt)) return 'prompt_echo';
  for (let i = 0; i < UI_LABELS.length; i++) {
    if (body === normAnswerText(UI_LABELS[i])) return 'ui_text_not_answer';
  }
  // 過단문: 공백·문장부호·기호를 뺐을 때 아무 글자/숫자도 남지 않으면 답변이 아니다.
  //   임계값을 글자 수로 올리지 않는 이유: "네."나 "2026년 11월 30일 월요일입니다."처럼
  //   진짜 짧은 답이 있다(2026-11-30 실제 답변). 걸러야 하는 건 길이가 아니라 내용이다.
  const core = body.replace(/[\s\p{P}\p{S}]/gu, '');
  if (!core) return 'body_too_short';
  return '';
}

function normPromptText(s) {
  return String(s || '').replace(/\u00a0/g, ' ').replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
}

export function comparePrompt(expected, got) {
  const a = normPromptText(expected);
  const b = normPromptText(got);
  if (!a) return { ok: false, reason: 'empty_prompt', ratio: 0 };
  const ratio = b.length / a.length;
  const tail = a.slice(-30);
  const tailOk = b.endsWith(tail);
  if (a === b) return { ok: true, ratio, exact: true };
  const ok = ratio >= 0.97 && ratio <= 1.03 && tailOk;
  return { ok, ratio, tail_ok: tailOk, exact: false };
}

// Did a click fail because the element was rebuilt under us (the picker
// re-renders and closes with an animation), rather than because the choice was
// wrong? Retryable after re-reading the menu; anything else is a real error.
function staleClick(e) {
  if (!(e instanceof ContractError)) return false;
  const err = String((e.detail && e.detail.error) || '');
  return /element_not_found|not on the page|stale/i.test(err);
}

// The daemon-side half of lib/netpost.mjs: the SAME classifier and droppable
// rule, serialised into the script the daemon runs (the pattern the page
// functions in adapters/gemini-page.mjs use). Inlined rather than
// re-implemented, so the rule the unit tests lock is the rule that runs; the
// module-level constants and the one helper they close over are injected as
// values next to them.
function netLibPrelude() {
  return [
    `const GEN_POST_RE = new RegExp(${JSON.stringify(GEN_POST_RE.source)}, 'i');`,
    `const GEN_RPCIDS = ${JSON.stringify(GEN_RPCIDS)};`,
    `const MAX_RPCS = ${Number(MAX_RPCS)};`,
    `const rpcIdOf = ${rpcIdOf.toString()};`,
    `const classifyGenerationPost = ${classifyGenerationPost.toString()};`,
    `const countGenerationPosts = ${countGenerationPosts.toString()};`,
    `const promptDropped = ${promptDropped.toString()};`,
    `const promptStalled = ${promptStalled.toString()};`,
  ].join('\n');
}

export function chunkText(text, size = 1800) {
  const s = String(text ?? '');
  if (!s.length) return [];
  // Split by CODE POINT, not by UTF-16 unit: `slice` at a fixed index cuts an
  // emoji or any astral character in half and hands Input.insertText a lone
  // surrogate, which the DOM turns into U+FFFD (measured 2026-12-01:
  // "a".repeat(1799) + "😀" produced a chunk ending in \ud83d and the next
  // starting with \ude00). The joined round-trip still compares equal here, so
  // the damage was invisible to comparePrompt.
  const cps = Array.from(s);
  const out = [];
  for (let i = 0; i < cps.length; i += size) out.push(cps.slice(i, i + size).join(''));
  return out;
}

export class GeminiAdapter extends ProviderAdapter {
  static id = 'gemini';
  static label = 'Google Gemini (web)';
  static state = 'implemented';
  static appUrl = 'https://gemini.google.com/app';

  constructor(ctx) {
    super(ctx);
    this.cfg = { ...GEMINI_CFG };
    this.pollMs = num('AI_GW_POLL_MS', 700);
    this.stableMs = num('AI_GW_STABLE_MS', 1500);
    this.appSettleMs = num('AI_GW_APP_SETTLE_MS', 1000);
    this.appWaitMs = num('AI_GW_APP_WAIT_MS', 20000);
    this.menuWaitMs = num('AI_GW_MENU_MS', 2500);
    this.sendWaitMs = num('AI_GW_SEND_MS', 10000);
    // One cap for "wait for the answer": the in-page loop stops just inside it
    // and the bridge call gets it plus a small margin (2026-11-30, see
    // waitForCompletion). Raise it for a long answer; lower it in tests.
    //
    // 20차(2026-12-02): `--timeout` now raises it too. Live, `--timeout 300`
    // still stopped at 112 s (the default cap) — the caller's larger budget was
    // silently ignored while somebody waited for a long answer. The CLI passes
    // `ctx.completionCapMs` derived from `--timeout` (never below the default),
    // and AI_GW_COMPLETION_MS still wins when it is set (tests pin it).
    const envCap = num('AI_GW_COMPLETION_MS', 0);
    const ctxCap = Number(this.ctx && this.ctx.completionCapMs) || 0;
    this.completionCapMs = envCap > 0 ? envCap : (ctxCap > 0 ? ctxCap : 120000);
    this.modeAttempts = Math.max(1, num('AI_GW_MODE_ATTEMPTS', 3));
    // 26차(2026-12-10): the pill can paint a switch a beat after the click, so a
    // readback first waits for the paint (waitPillFor): total budget, and how long
    // a new paint must hold still before it is believed. A pill that never moves
    // is waited on for the whole budget — the run fails honestly either way, and
    // a switch that did take is never called rejected for being slow.
    this.pillWaitMs = Math.max(0, num('AI_GW_PILL_MS', 4000));
    // Later attempts already know what the app looks like after a click (attempt 1
    // is where a cold paint shows up), so their readback does not spend the full
    // patience again. 2.5 s is still generous: the live stale read measured
    // 2026-12-10 took 2.2 s to paint (11 polls), and a retry must not be the one
    // that reads a switch too early.
    this.pillRetryWaitMs = Math.max(0, num('AI_GW_PILL_RETRY_MS', 2500));
    this.pillSettleMs = Math.max(0, num('AI_GW_PILL_SETTLE_MS', 600));
    // The pill (the whole model-picker subtree) is sometimes not painted at all
    // for the first seconds of a cold page — measured 2026-12-10, twice:
    // `switchers=0` with the composer up, and the very next run fine. The one
    // reload the mode guard does is followed by a poll this long, not by a
    // single read.
    this.pillLateWaitMs = Math.max(0, num('AI_GW_PILL_LATE_MS', 8000));
    this.chunkSize = Math.max(200, num('AI_GW_CHUNK', 1800));
    // 25차(2026-12-05): a mode that paints nothing at all for this long is dead
    // for this rung (env-tunable; the window also grows with the prompt, because
    // a long paste legitimately takes longer to paint its first turn).
    this.stallMs = num('AI_GW_STALL_MS', 0);
    this.strictVersion = String(process.env.AI_GW_STRICT_VERSION ?? '1') !== '0';
    // P6 (19th loop): the tab's own network feed, counted through the daemon's
    // page.cdp/events. `null` until armed; `{on:false, reason}` on a daemon that
    // cannot be watched, and every P1~P5 rule stays in force then.
    this.net = null;
    this.netSent = 0;
    // How long a send may leave the page completely unchanged before it is
    // called dropped (20s; 8s..20s of the completion budget, whichever is less).
    this.dropMs = Math.max(6000, Math.min(20000, num('AI_GW_DROP_MS', 20000)));
    // Conversation cleanup (2026-12-02): the run deletes the conversation it
    // made, so a test that asks ten questions does not leave ten rows in the
    // user's chat list — the answer is already a file on disk.
    // `start` is the id the page sat on before the first prompt; `created` holds
    // the ids that showed up during this run. Only `created` is ever deleted: a
    // conversation the run merely continued belongs to an earlier run (or to the
    // user) and is left alone.
    this.chats = { started: false, start: '', created: [] };
    this.chatStepMs = num('AI_GW_CHAT_STEP_MS', 700);
    this.chatDeleteMs = Math.max(4000, num('AI_GW_CHAT_DELETE_MS', 20000));
  }

  // ---------------------------------------------------------------- page ops
  // The completion cap this turn may use. AI_GW_COMPLETION_MS (tests, an operator
  // tuning for a slow page) wins over everything; otherwise the CLI's per-rung
  // plan (ctx.completionCapMs) is read fresh, so a rung the ladder is about to
  // run can be given less than the run's own cap. Falls back to the constructor
  // value for a caller that never plans (a bare adapter in a test).
  effectiveCapMs() {
    const envCap = num('AI_GW_COMPLETION_MS', 0);
    if (envCap > 0) return envCap;
    const ctxCap = Number(this.ctx && this.ctx.completionCapMs) || 0;
    return ctxCap > 0 ? ctxCap : this.completionCapMs;
  }

  // How long this rung may paint nothing before it is called dead.
  stallWindow() {
    if (this.stallMs > 0) return this.stallMs;
    return stallWindowMs(String(this.lastPrompt || '').length);
  }

  bodyProbe() {
    return `
const __cfg = ${this.cfgJson(this.cfg)};
const __pageProbe = ${pageProbe.toString()};
const __facts = await __page.evaluate(__pageProbe, __cfg);
__aiGwEmit({ ok: true, facts: __facts });
`;
  }

  async probe(phaseName = 'probe') {
    const r = await this.phase(phaseName, this.bodyProbe());
    if (!r.facts) fail(STATUS.JS, 'probe_empty', { phase: phaseName });
    return r.facts;
  }

  async goto(url) {
    const body = `
try { await __page.goto(${JSON.stringify(url)}); __aiGwEmit({ ok: true }); }
catch (e) { __aiGwEmit({ ok: false, error: String((e && e.message) || e).slice(0, 300) }); }
`;
    const r = await this.phase('goto', body, { timeoutMs: Math.min(45000, Math.max(5000, this.ctx.deadline - Date.now())) });
    if (!r.ok) fail(STATUS.NET, 'navigation_failed', { url, error: r.error || '' });
    return r;
  }

  async pressEscape() {
    const body = `
try { await __page.press('Escape'); __aiGwEmit({ ok: true }); }
catch (e) { __aiGwEmit({ ok: false, error: String((e && e.message) || e) }); }
`;
    return this.phase('escape', body);
  }

  async press(key) {
    const body = `
try { await __page.press(${JSON.stringify(key)}); __aiGwEmit({ ok: true }); }
catch (e) { __aiGwEmit({ ok: false, error: String((e && e.message) || e) }); }
`;
    return this.phase('press:' + key, body);
  }

  async clickTagged(selector, phaseName) {
    const body = `
try {
  const __r = await __page.click(${JSON.stringify(selector)});
  __aiGwEmit({ ok: true, clicked: (__r && __r.clicked) || '', ack: (__r && __r.ack) || '' });
} catch (e) {
  __aiGwEmit({ ok: false, error: String((e && e.message) || e).slice(0, 300) });
}
`;
    const r = await this.phase(phaseName, body);
    if (!r.ok) fail(STATUS.JS, 'click_failed', { phase: phaseName, selector, error: r.error || '' });
    return r;
  }

  // Tag "the last element matching these selectors" and click it.
  async findTagClick(selectors, phaseName) {
    // Exact target already resolved by text/selector, so a guard refusal
    // (`click_blocked: hidden hit=mat-icon`) is a painting artifact on the way
    // to the element the caller asked for, and `force` is the documented way
    // through it. The forced click is reported, never silent.
    const body = `
const __findAndTag = ${findAndTag.toString()};
const __clearMarker = ${clearMarker.toString()};
const __cfg = ${this.cfgJson(this.cfg)};
await __page.evaluate(__clearMarker, { marker: __cfg.marker });
const __r = await __page.evaluate(__findAndTag, { selectors: ${JSON.stringify(selectors)}, marker: __cfg.marker });
if (!__r.ok) { __aiGwEmit({ ok: false, reason: 'not_found' }); }
else {
  try {
    let __forced = '';
    let __c = null;
    try { __c = await __page.click(__r.selector); }
    catch (e) {
      const __m = String((e && e.message) || e);
      if (!/click_blocked|not_visible|no_box/.test(__m)) throw e;
      __forced = __m.slice(0, 120);
      __c = await __page.click(__r.selector, { force: true });
    }
    __aiGwEmit({ ok: true, text: __r.text, clicked: (__c && __c.clicked) || '', ack: (__c && __c.ack) || '', forced: __forced });
  } catch (e) {
    __aiGwEmit({ ok: false, reason: 'click_failed', text: __r.text, error: String((e && e.message) || e).slice(0, 300) });
  }
}
`;
    return this.phase(phaseName, body);
  }

  async tagOption(index, phaseName = 'tag_option') {
    const body = `
const __tagIndexedOption = ${tagIndexedOption.toString()};
const __clearMarker = ${clearMarker.toString()};
const __cfg = ${this.cfgJson(this.cfg)};
await __page.evaluate(__clearMarker, { marker: __cfg.marker });
const __r = await __page.evaluate(__tagIndexedOption, { selectors: __cfg.optionSelectors, marker: __cfg.marker, index: ${Number(index) || 0} });
__aiGwEmit({ ok: !!__r.ok, selector: __r.selector || '', text: __r.text || '', count: __r.count || 0 });
`;
    return this.phase(phaseName, body);
  }

  async clearPick() {
    const body = `
const __clearMarker = ${clearMarker.toString()};
const __cfg = ${this.cfgJson(this.cfg)};
const __r = await __page.evaluate(__clearMarker, { marker: __cfg.marker });
__aiGwEmit({ ok: true, cleared: __r.cleared });
`;
    return this.phase('clear_pick', body);
  }

  // The app shell renders well after the document loads (a 1s settle is not
  // enough on a cold profile). Waiting for the composer — or for an explicit
  // sign-in signal — is what separates "signed out" from "not painted yet":
  // without this, a slow load is reported as a missing app.
  async waitForApp() {
    const budget = Math.min(this.appWaitMs, Math.max(3000, this.ctx.deadline - Date.now()));
    const r = await this.waitInPage('app_wait', 'app', budget);
    const facts = r.facts;
    this.ctx.log({ level: 'debug', msg: 'app_wait', polls: r.polls || 0, url: facts.url, editor: !!facts.editor, mode: !!facts.mode, signIn: !!facts.signIn });
    return facts;
  }

  // ---------------------------------------------------------------- 1. auth
  async checkAuth() {
    let facts = await this.probe('auth_probe');
    let reused = 0;
    const onApp = /^https:\/\/gemini\.google\.com\//.test(String(facts.url || ''));
    if (!(onApp && (facts.editor || facts.mode))) {
      await this.goto(GeminiAdapter.appUrl);
      if (this.appSettleMs > 0) await sleep(this.appSettleMs);
      facts = await this.waitForApp();
    } else {
      reused = 1;
    }

    const base = {
      url: facts.url,
      title: facts.title,
      reused,
      mode_text: facts.mode ? facts.mode.text : '',
      mode_aria: facts.mode ? facts.mode.aria : '',
      editor: !!facts.editor,
      sign_in: !!facts.signIn,
    };

    if (authLike(facts)) {
      fail(STATUS.AUTH, 'login_required', { ...base, body: String(facts.bodyText || '').slice(0, 160) });
    }
    if (!facts.editor) {
      fail(STATUS.JS, 'app_shell_missing', { ...base, body: String(facts.bodyText || '').slice(0, 160), waited_ms: this.appWaitMs });
    }
    return base;
  }

  // ------------------------------------------------------- 2. model/mode pin
  // The label is the button's own text/aria/title. The surrounding container
  // is recorded for diagnostics only: matching on it could pick up a *menu's*
  // level words and report a mode the page is not actually in.
  labelOf(mode) {
    if (!mode) return '';
    return [mode.text, mode.aria, mode.title].filter(Boolean).join(' ');
  }

  seenOf(facts) {
    const m = facts && facts.mode;
    if (!m) return '';
    return String(m.text || '').replace(/\s+/g, ' ').slice(0, 120);
  }

  async readMode(phaseName, opts = {}) {
    if (opts.wait) {
      const w = await this.waitPillFor(phaseName + '_wait', opts.wait);
      const label = this.labelOf(w.facts.mode);
      return {
        facts: w.facts,
        label,
        parsed: parseModeLabel(label),
        wait: { matched: !!w.matched, changed: !!w.changed, polls: w.polls || 0, ms: w.ms || 0, from: w.from || '' },
      };
    }
    const facts = await this.probe(phaseName);
    return { facts, label: this.labelOf(facts.mode), parsed: parseModeLabel(this.labelOf(facts.mode)) };
  }

  // Wait, inside the page, for the pill to have painted the switch.
  //
  // 26차(2026-12-10). A readback used to be one probe taken a few hundred ms
  // after the click. That probe is not the pill's final paint: 45차 실측에서
  // `4 Neon`을 누른 직후 되읽기는 `Hydrogen`이었고 다음 런의 첫 화면은 `Neon`이었다
  // — 즉 전환은 적용됐고 게이트웨이가 먼저 읽은 것이다. 지금은 한 문서 안에서
  // 폴링하고(페이지 밖에서 폴링하면 샘플마다 데몬이 탭의 진행 중 작업을 끊는다 —
  // waitInPage 참고) 다음 중 먼저 오는 것에서 멈춘다:
  //   * pill 이 요청한 모델(과, pill 이 칠하는 수준)을 이름으로 보여준다 (`tokens`)
  //   * 새 paint가 `settleMs` 동안 그대로 있다
  //   * 예산이 끝난다 (전환이 정말 안 먹은 경우 — 읽은 값을 그대로 보고한다)
  async waitPillFor(phaseName, { tokens = null, timeoutMs = 0, settleMs = 0 } = {}) {
    const budget = Math.max(0, Number(timeoutMs) || this.pillWaitMs);
    const settle = Math.max(0, Number(settleMs) || this.pillSettleMs);
    const body = `
const __cfg = ${this.cfgJson(this.cfg)};
const __pageProbe = ${pageProbe.toString()};
const __tokens = ${JSON.stringify(tokens || null)};
const __deadline = Date.now() + ${budget};
const __settle = ${settle};
const __label = (f) => (f && f.mode) ? [f.mode.text, f.mode.aria, f.mode.title].filter(Boolean).join(' ').replace(/\\s+/g, ' ').trim() : '';
const __test = (l) => {
  if (!l || !__tokens || !__tokens.model) return false;
  try {
    if (!(new RegExp(__tokens.model, 'i')).test(l)) return false;
    if (__tokens.level && !(new RegExp(__tokens.level, 'i')).test(l)) return false;
    if (__tokens.negate && (new RegExp(__tokens.negate, 'i')).test(l)) return false;
  } catch (e) { return false; }
  return true;
};
const __start = Date.now();
let __facts = await __page.evaluate(__pageProbe, __cfg);
const __from = __label(__facts);
let __prev = __from;
let __polls = 0;
let __changed = false;
let __since = 0;
let __matched = __test(__prev);
while (!__matched && Date.now() < __deadline) {
  await new Promise((r) => setTimeout(r, 200));
  __facts = await __page.evaluate(__pageProbe, __cfg);
  const __next = __label(__facts);
  __polls++;
  if (__next !== __prev) {
    __prev = __next;
    __changed = true;
    __since = Date.now();
    __matched = __test(__next);
    continue;
  }
  if (__changed && Date.now() - __since >= __settle) break;
}
__aiGwEmit({ ok: true, facts: __facts, label: __prev, from: __from, matched: __matched, changed: __changed, polls: __polls, ms: Date.now() - __start });
`;
    const left = this.ctx.deadline - Date.now();
    const r = await this.phase(phaseName, body, { timeoutMs: Math.min(left, budget + 15000) });
    if (!r.facts) fail(STATUS.JS, 'probe_empty', { phase: phaseName });
    return r;
  }

  // The consent click can re-render (or reload) the app: measured 2026-11-30, the
  // pill was gone for the first seconds after [확인] and the run read
  // `switchers=0` and ended F-MODEL. So the wait after the press is for the app
  // shell (editor AND mode pill), inside the page, and a document that swapped
  // under the evaluate is not a failure: sleep and ask again once.
  async settleAfterConsent(phaseName) {
    const budget = Math.min(15000, this.appWaitMs);
    for (let i = 0; i < 2; i++) {
      try {
        await this.waitInPage(phaseName + ':' + i, 'app', budget);
        return true;
      } catch (e) {
        this.ctx.log({ level: 'debug', msg: 'consent_settle_retry', phase: phaseName, attempt: i, error: String((e && e.message) || e).slice(0, 160) });
        await sleep(800);
      }
    }
    return false;
  }

  // Press the consent banner's own confirm button, once, and say what happened
  // (2026-11-30). The rule lives in adapters/gemini-page.mjs (`pageDismissConsent`)
  // and the texts it accepts live in GEMINI_CFG.consent — Node only carries them
  // into the page and reads the answer, so the wording is a config line, not a
  // decision spread across two files. A banner with no accept button is reported
  // (`found=1 clicked=0 reason=no_accept`) and NOT dismissed by some other
  // button: which button to press is the operator's call, not the gateway's.
  async dismissConsent(phaseName) {
    const body = `
const __cfg = ${this.cfgJson(this.cfg)};
const __dismiss = ${pageDismissConsent.toString()};
let __r = null;
try { __r = await __page.evaluate(__dismiss, __cfg); } catch (e) { __r = { found: 0, clicked: 0, reason: 'evaluate_failed', error: String((e && e.message) || e).slice(0, 160) }; }
__aiGwEmit(__r && typeof __r === 'object' ? __r : { found: 0, clicked: 0, reason: 'empty' });
`;
    try {
      const r = await this.phase(phaseName, body);
      return r;
    } catch (e) {
      // The banner check is never worth failing a run: a page that refused the
      // evaluate is reported and the run goes on to the mode read, which will
      // fail with its own name if the banner really is in the way.
      this.ctx.log({ level: 'debug', msg: 'consent_probe_failed', phase: phaseName, error: String((e && e.message) || e).slice(0, 160) });
      return { found: 0, clicked: 0, reason: 'probe_failed' };
    }
  }

  // One page-side poll instead of a phase per sample.
  //
  // Every acquirePage makes the daemon stop whatever the tab is still loading
  // ("leave no half-finished navigation behind for this call"), so a Node-side
  // poll loop aborts the app's own lazy chunks and data on every sample: the
  // shell paints, the transcript never arrives, and the mode pill may never
  // render at all (measured 2026-11-29 — the same page, polled from inside,
  // rendered everything). Polling inside the page keeps one document alive.
  async waitInPage(phaseName, until, timeoutMs) {
    const budget = Math.max(1000, Number(timeoutMs) || 1000);
    const body = `
const __cfg = ${this.cfgJson(this.cfg)};
const __pageProbe = ${pageProbe.toString()};
const __parseLevel = ${pageReasoningLevel.toString()};
const __until = ${JSON.stringify(String(until))};
const __deadline = Date.now() + ${budget};
let __facts = await __page.evaluate(__pageProbe, __cfg);
let __polls = 0;
while (true) {
  const __opts = (__facts.options || []).filter((o) => o.vis !== false);
  const __ok = __until === 'app' ? !!(__facts.editor && __facts.mode)
    : __until === 'mode' ? !!__facts.mode
    : __until === 'menu' ? __opts.length > 0
    : __until === 'level' ? __opts.some((o) => __parseLevel(o.text))
    : __until === 'selection' ? __opts.some((o) => o.sel && !__parseLevel(o.text))
    : false;
  if (__ok || Date.now() >= __deadline) break;
  await new Promise((r) => setTimeout(r, 300));
  __facts = await __page.evaluate(__pageProbe, __cfg);
  __polls++;
}
__aiGwEmit({ ok: true, facts: __facts, polls: __polls });
`;
    const r = await this.phase(phaseName, body, { timeoutMs: Math.min(120000, budget + 8000) });
    if (!r.facts) fail(STATUS.JS, 'probe_empty', { phase: phaseName });
    return r;
  }

  async waitForOptions() {
    const r = await this.waitInPage('mode_menu_wait', 'menu', this.menuWaitMs);
    return r.facts || { options: [] };
  }

  // The 사고 수준 submenu is a second layer: its rows are already in the DOM
  // (hidden) before it opens, so "some option exists" is not evidence that the
  // level rows can be clicked. Wait for *visible* level rows specifically.
  async waitLevelOptions(timeoutMs) {
    const budget = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.menuWaitMs;
    const r = await this.waitInPage('mode_level_wait', 'level', budget);
    return { facts: r.facts || { options: [] }, levels: this.visibleOpts(r.facts).filter((o) => parseReasoningOption(o.text)) };
  }

  // Rows that exist but are not painted (the closed 사고 수준 submenu keeps its
  // rows in the DOM) cannot be clicked, so they are never chosen from.
  visibleOpts(facts) {
    const list = (facts && facts.options) || [];
    return list.filter((o) => o && o.vis !== false);
  }

  // The pill paints a little after the composer does on a cold profile; asking
  // for the mode button too early is what makes a slow load look like a UI
  // change (F-MODEL/mode_button_missing).
  async waitForModeButton(budgetMs) {
    const budget = Number(budgetMs) > 0 ? Number(budgetMs) : this.appWaitMs;
    const left = Math.max(1000, this.ctx.deadline - Date.now());
    const r = await this.waitInPage('mode_wait', 'mode', Math.min(budget, left));
    const facts = r.facts;
    if (!facts.mode) {
      this.ctx.log({ level: 'debug', msg: 'mode_wait_timeout', polls: r.polls || 0, url: facts.url, editor: !!facts.editor, switchers: facts.switchers, body: String(facts.bodyText || '').slice(0, 80) });
    }
    return facts;
  }

  async openModeMenu(phaseName) {
    let last = { ok: false, reason: 'open_failed', options: [], text: '' };
    // The pill ignores a click while the composer is still settling (and its
    // tooltip can swallow the first one), so a picker that stayed shut is worth
    // one more gesture rather than a whole failed attempt.
    for (let i = 0; i < 2; i++) {
      await this.pressEscape();
      const opened = await this.findTagClick(this.cfg.modeButton, phaseName + ':' + i);
      if (!opened.ok) { last = { ok: false, reason: opened.reason || 'open_failed', options: [], text: opened.text || '' }; await sleep(200); continue; }
      const facts = await this.waitForOptions();
      const options = (facts && facts.options) || [];
      const visible = this.visibleOpts({ options });
      last = { ok: visible.length > 0, reason: visible.length ? '' : 'menu_empty', options, text: opened.text || '' };
      if (last.ok) return last;
      await sleep(200);
    }
    return last;
  }

  // The pill is the fast path; the menu is the authority.
  //
  // Through 2026-11 the pill carried everything ("4 Neon · 높음"). The current
  // build paints only the model *name* ("Neon") and leaves the version on the
  // menu row ("4 Neon"), and keeps the reasoning level in a 사고 수준 submenu.
  // A pill read therefore cannot settle the question any more; the menu marks
  // its current model and level with a `selected` class, and that is what this
  // reads. It opens and closes the picker (a UI gesture, never a send).
  async readMenuMode(phaseName) {
    const menu = await this.openModeMenu(phaseName);
    if (!menu.ok) return { ok: false, reason: menu.reason, options: [], levels: [] };
    // The `selected` marks land a beat after the popover paints; reading the
    // rows too early reports "no model chosen" for a mode that is in fact
    // pinned (observed 2026-11-29).
    const settled = await this.waitInPage(phaseName + '_sel', 'selection', 2500).catch(() => null);
    const rows = this.visibleOpts((settled && settled.facts) || menu);
    const selModel = rows.find((o) => o.sel && looksLikeModel(o.text));
    let levels = rows.filter((o) => parseReasoningOption(o.text));
    if (!levels.length) {
      const entry = rows.find((o) => !looksLikeModel(o.text) && /사고\s*수준|thinking|reasoning/i.test(String(o.text || '')));
      if (entry) {
        const tag = await this.tagOption(entry.i, 'mode_level_tag_read');
        if (tag.ok) {
          await this.clickTagged(tag.selector, 'mode_level_click_read');
          levels = (await this.waitLevelOptions()).levels;
        }
      }
    }
    const selLevel = levels.find((o) => o.sel);
    await this.pressEscape();
    await this.clearPick();

    const modelParsed = selModel ? parseModeLabel(selModel.text) : null;
    const parsed = {
      raw: [selModel ? selModel.text : '', selLevel ? selLevel.text : ''].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim(),
      model: modelParsed && modelParsed.model ? modelParsed.model : null,
      reasoning: selLevel ? parseReasoningOption(selLevel.text) : null,
    };
    return {
      ok: !!parsed.model,
      parsed,
      label: parsed.raw,
      selected_model: selModel ? selModel.text : '',
      selected_level: selLevel ? selLevel.text : '',
      levels: levels.map((o) => o.text).slice(0, 4),
      model_rows: rows.filter((o) => looksLikeModel(o.text)).map((o) => ({ text: o.text, selected: !!o.sel })).slice(0, 6),
    };
  }

  // Read the mode the page is really in: pill first (cheap, no gesture), then
  // the menu when the pill cannot settle the model version or the level.
  async readModeState(phaseName, wanted, attested = null, opts = {}) {
    const pill = await this.readMode(phaseName, opts);
    let facts = pill.facts;
    let label = pill.label;
    let parsed = pill.parsed;
    if (!facts.mode) {
      facts = await this.waitForModeButton();
      label = this.labelOf(facts.mode);
      parsed = parseModeLabel(label);
    }
    const pillMatch = modeMatches(parsed, { ...wanted, attested });
    let out = { facts, label, parsed, match: pillMatch, source: 'pill', menu: null, wait: pill.wait || null };
    if (pillMatch.ok && pillMatch.parsed) out.parsed = pillMatch.parsed;
    // Two reasons to ask the menu: the pill could not settle the question at
    // all (`model_unknown` / `model_version_unknown` / `reasoning_unknown`), or
    // it settled it only by 22차's convention that a missing level means 낮음.
    // That convention is worth one confirmation against the menu's own selected
    // 사고 수준 row (`reasoning_from_menu`); if the menu cannot be read, the
    // pill's implication stands rather than failing a correct run.
    const impliedLow = pillMatch.warnings.includes('reasoning_low_implied');
    const inconclusive = pillMatch.reasons.some((r) => r === 'model_unknown' || r === 'model_version_unknown' || r === 'reasoning_unknown');
    if ((!pillMatch.ok && inconclusive) || impliedLow) {
      const menu = await this.readMenuMode(phaseName + '_menu');
      out.menu = menu;
      const menuReasoning = menu && menu.parsed ? menu.parsed.reasoning : null;
      if (menu.ok && menu.parsed && menu.parsed.model) {
        const menuMatch = modeMatches(menu.parsed, { ...wanted, attested });
        if (menuReasoning) menuMatch.warnings.push('reasoning_from_menu');
        out = { facts, label: menu.label, parsed: menuMatch.parsed || menu.parsed, match: menuMatch, source: 'menu', menu };
      } else if (menuReasoning && parsed && parsed.model) {
        // 2026-12 UI seen live: the picker does not always mark its rows, so the
        // selected MODEL cannot be read — the level submenu still marks its own
        // pick. Take the level from the menu and the model from the pill.
        const merged = { ...parsed, raw: [parsed.raw, menu.parsed.raw].filter(Boolean).join(' '), reasoning: menuReasoning };
        const mergedMatch = modeMatches(merged, { ...wanted, attested });
        mergedMatch.warnings.push('reasoning_from_menu');
        out = { facts, label: menu.label || label, parsed: mergedMatch.parsed || merged, match: mergedMatch, source: 'menu', menu };
      }
    }
    return out;
  }

  // Find a row, tag it and click it — all inside one page script.
  //
  // Doing it in two phases (tag / click) left a ~100-300ms window in which
  // Angular re-rendered the picker; the tag then pointed at a detached node and
  // the click guard answered `element_not_found` (measured 2026-11-29: every
  // attempt of a run ended that way). Inside one script the gap is one evaluate.
  async pickRow(phaseName, spec) {
    const body = `
const __cfg = ${this.cfgJson(this.cfg)};
const __pageProbe = ${pageProbe.toString()};
const __tag = ${tagIndexedOption.toString()};
const __clear = ${clearMarker.toString()};
const __pageLevel = ${pageReasoningLevel.toString()};
const __pageIsModel = ${pageIsModelOption.toString()};
const __spec = ${JSON.stringify(spec || {})};
await __page.evaluate(__clear, { marker: __cfg.marker });
const __facts = await __page.evaluate(__pageProbe, __cfg);
const __opts = (__facts.options || []).filter((o) => o.vis !== false);
let __row = null;
if (__spec.kind === 'entry') {
  __row = __opts.find((o) => !__pageIsModel(o.text, '4-neon') && /사고\\s*수준|thinking|reasoning|모델|model|더 보기|more/i.test(String(o.text || '')));
} else if (__spec.kind === 'level') {
  __row = __opts.find((o) => __pageLevel(o.text) === __spec.level);
} else {
  __row = __opts.find((o) => __pageIsModel(o.text, __spec.model));
}
if (!__row) {
  __aiGwEmit({ ok: false, reason: 'row_missing', options: __opts.map((o) => o.text).slice(0, 8) });
} else {
  const __t = await __page.evaluate(__tag, { selectors: __cfg.optionSelectors, marker: __cfg.marker, index: __row.i });
  if (!__t.ok) { __aiGwEmit({ ok: false, reason: 'tag_missing', options: __opts.map((o) => o.text).slice(0, 8) }); }
  else {
    try {
      let __forced = '';
      let __c = null;
      try { __c = await __page.click(__t.selector); }
      catch (e) {
        const __m = String((e && e.message) || e);
        if (!/click_blocked|not_visible|no_box/.test(__m)) throw e;
        __forced = __m.slice(0, 120);
        __c = await __page.click(__t.selector, { force: true });
      }
      __aiGwEmit({ ok: true, text: __t.text, clicked: (__c && __c.clicked) || '', ack: (__c && __c.ack) || '', forced: __forced });
    } catch (e) {
      __aiGwEmit({ ok: false, reason: 'click_failed', text: __t.text, error: String((e && e.message) || e).slice(0, 220) });
    }
  }
}
`;
    return this.phase(phaseName, body);
  }

  // Pick a row, opening (or reopening) the picker when the rows are not on
  // screen yet. `task` describes what to reach:
  //   { kind:'model', model }            a model row in the first menu level
  //   { kind:'level', level, submenu:1 } a 사고 수준 submenu row
  async pickRowWithRetry(phaseBase, task) {
    for (let i = 0; i < 3; i++) {
      let r = await this.pickRow(phaseBase + ':try' + i, task);
      if (r.ok) return r;
      if (r.reason === 'click_failed') {
        // The guard refused the point (rebuilt row / icon on top) — re-read and
        // try once more before giving up.
        await sleep(250);
        continue;
      }
      // Nothing matched: open the picker (it closes as soon as a model is
      // chosen) and, for a level, walk into the 사고 수준 submenu.
      const opened = await this.openModeMenu(phaseBase + ':open' + i);
      if (!opened.ok) { await sleep(300); continue; }
      r = await this.pickRow(phaseBase + ':retry' + i, task);
      if (r.ok) return r;
      if (task && task.submenu) {
        const entry = await this.pickRow(phaseBase + ':entry' + i, { kind: 'entry' });
        if (entry.ok) {
          await this.waitInPage(phaseBase + ':lvl' + i, 'level', this.menuWaitMs);
          r = await this.pickRow(phaseBase + ':after' + i, task);
          if (r.ok) return r;
        }
      } else {
        const descend = await this.pickRow(phaseBase + ':descend' + i, { kind: 'entry' });
        if (descend.ok) {
          await this.waitInPage(phaseBase + ':after-descend' + i, 'menu', this.menuWaitMs);
          r = await this.pickRow(phaseBase + ':after' + i, task);
          if (r.ok) return r;
        }
      }
      await sleep(250);
    }
    return { ok: false, reason: 'row_missing' };
  }

  async ensureModelAndReasoning() {
    // 22차(2026-12-02): every model in the 2026-12 picker has a 사고 수준 row,
    // `4 Hydrogen` included — measured live (the submenu opened with
    // 낮음/보통/높음 and `높음` moved the pill to `현재 Hydrogen 높음 모드 사용 중`).
    // The 21차 note that said otherwise was reading a pill that omits the level
    // at 낮음 as "this model has none"; modeMatches() now reads that omission as
    // 낮음. So the level is pinned for Hydrogen too (and reset when the pill
    // shows it, `Hydrogen 보통`).
    const wantsReasoning = modelSupportsReasoning(this.ctx.model || DEFAULT_MODEL);
    const wanted = {
      model: this.ctx.model || DEFAULT_MODEL,
      reasoning: wantsReasoning ? this.ctx.reasoning || DEFAULT_REASONING : '',
      strictVersion: this.strictVersion,
    };
    // The menu row this run clicks. The 2026-12 UI takes the version off the
    // pill, so a readback that only shows the model name is checked against the
    // row we actually clicked rather than failing as `model_version_unknown`.
    let attested = null;
    const log = [];

    // The consent banner first (2026-11-30): while it covers the composer, the
    // mode pill is unreadable and every click on it lands on the banner. One
    // probe, one confirm press if the banner offers one, then the mode is read.
    const consent = await this.dismissConsent('consent_probe');
    if (consent && consent.clicked) {
      log.push({ step: 'consent_dismissed', selector: consent.selector, label: consent.label });
      await this.settleAfterConsent('consent_settle');
    } else if (consent && consent.found) {
      log.push({ step: 'consent_left_alone', reason: consent.reason, buttons: (consent.buttons || []).slice(0, 6) });
    }

    let state = await this.readModeState('mode_read', wanted);
    if (state.facts.stop) {
      fail(STATUS.BUSY, 'generation_in_progress', { url: state.facts.url });
    }
    // A pill that is still unreadable after the banner was dealt with may have
    // been re-covered by a second banner (or the first one re-rendered): one more
    // look before calling it a missing mode button.
    if (!state.facts.mode && !(consent && consent.clicked)) {
      const again = await this.dismissConsent('consent_retry');
      if (again && again.clicked) {
        log.push({ step: 'consent_dismissed_retry', selector: again.selector, label: again.label });
        await this.settleAfterConsent('consent_settle_retry');
        state = await this.readModeState('mode_read_after_consent', wanted);
      }
    }
    // The pill can be missing while the composer is already painted: measured
    // 2026-12-01 right after --new-chat the `.trailing-actions-wrapper` was in
    // the DOM and the model-picker subtree was not rendered for 20 s, which is
    // the F-MODEL/mode_button_missing the 23rd exploration hit on the new UI.
    // Asking for the app URL again re-renders the picker; that is worth one try
    // before failing a run on a screen that was still coming up.
    let pillRetry = 0;
    if (!state.facts.mode && state.facts.editor && !authLike(state.facts)) {
      pillRetry = 1;
      log.push({ step: 'mode_button_retry', reason: 'pill_late', url: state.facts.url });
      this.ctx.log({ level: 'warn', msg: 'mode_pill_late', body: String(state.facts.bodyText || '').slice(0, 80) });
      try { await this.goto(GeminiAdapter.appUrl); } catch (e) {}
      await sleep(Math.min(1500, Math.max(0, this.appSettleMs)));
      // 26차(2026-12-10 실측): 이 재조회 뒤 **한 번만** 읽으면 안 된다. 콜드
      // 페이지에서 picker 서브트리가 아직 안 그려진 상태(`switchers=0`, 편집기는
      // 있음)가 67초 실패 두 번으로 나왔고, 바로 다음 같은 런은 32.8초에 성공했다.
      // 재조회 후에는 pill을 잠깐 폴링한다 (없으면 나타날 때까지, 있으면 paint가
      // 가라앉을 때까지).
      state = await this.readModeState('mode_read_after_reload', wanted, null, { wait: { tokens: pillTokensFor(wanted), timeoutMs: this.pillLateWaitMs, settleMs: Math.min(this.pillSettleMs, 400) } });
      log.push({ step: 'read_after_reload', wait: state.wait || null, label: state.label, reasons: state.match.reasons });
    }
    if (!state.facts.mode) {
      if (authLike(state.facts)) fail(STATUS.AUTH, 'login_required', { url: state.facts.url });
      fail(STATUS.MODEL, 'mode_button_missing', {
        pill_retry: pillRetry,
        url: state.facts.url,
        editor: !!state.facts.editor,
        visibility: state.facts.visibility,
        switchers: state.facts.switchers,
        blocker: state.facts.blocker || '',
        consent: consent || null,
        viewport: state.facts.vw + 'x' + state.facts.vh,
        trailing: state.facts.trailing || '',
        body: String(state.facts.bodyText || '').slice(0, 160),
      });
    }
    if (state.match.ok) {
      return { attempts: 0, mode: formatMode(state.parsed), raw: state.label, parsed: state.parsed, warnings: state.match.warnings, source: state.source, consent: consent || null, log };
    }
    log.push({ step: 'initial', source: state.source, label: state.label, reasons: state.match.reasons });

    for (let attempt = 1; attempt <= this.modeAttempts; attempt++) {
      const wantLevel = wanted.reasoning;
      const model = await this.pickRowWithRetry('mode_model', { kind: 'model', model: wanted.model });
      if (!model.ok) {
        log.push({ step: 'model_option_missing', attempt, reason: model.reason, options: (model.options || []).slice(0, 8) });
        await this.pressEscape();
        continue;
      }
      log.push({ step: 'model_clicked', attempt, option: model.text });
      if (isModelOption(model.text, wanted.model)) attested = { model: model.text };

      // Let the picker finish re-rendering/closing, then reach the level.
      await sleep(250);
      let level = { ok: false, skipped: true };
      if (wantLevel) {
        level = await this.pickRowWithRetry('mode_level', { kind: 'level', level: wantLevel, submenu: 1 });
        if (level.ok) log.push({ step: 'reasoning_clicked', attempt, option: level.text });
        else log.push({ step: 'reasoning_option_missing', attempt, reason: level.reason, options: (level.options || []).slice(0, 4) });
      } else {
        log.push({ step: 'reasoning_not_applicable', attempt, model: wanted.model });
      }

      await this.pressEscape();
      await this.clearPick();
      // 26차: 되읽기는 클릭 직후의 한 번 읽기가 아니라, pill이 그 전환을 칠할
      // 때까지의 대기다.
      state = await this.readModeState('mode_readback:' + attempt, wanted, attested, { wait: { tokens: pillTokensFor(wanted), timeoutMs: attempt === 1 ? this.pillWaitMs : this.pillRetryWaitMs } });
      log.push({ step: 'readback', attempt, source: state.source, label: state.label, reasons: state.match.reasons, ok: state.match.ok, wait: state.wait || null });
      if (state.match.ok) {
        return { attempts: attempt, mode: formatMode(state.parsed), raw: state.label, parsed: state.parsed, warnings: state.match.warnings, source: state.source, log };
      }
    }

    fail(STATUS.MODEL, 'mode_not_applied', {
      wanted: wanted.model + (wanted.reasoning ? ' / ' + wanted.reasoning : ''),
      seen: state.label,
      seen_source: state.source,
      blocker: state.facts.blocker || '',
      container: (state.facts.mode && state.facts.mode.container) || '',
      options: (this.visibleOpts({ options: (state.menu && state.menu.options) || [] }).map((o) => o.text)).slice(0, 8),
      reasons: state.match.reasons,
      attempts: this.modeAttempts,
      log: log.slice(-6),
    });
  }

  // ---------------------------------------------------------------- 3. prompt
  async typeChunks(chunks) {
    const body = `
const __cfg = ${this.cfgJson(this.cfg)};
const __findAndTag = ${findAndTag.toString()};
const __clearMarker = ${clearMarker.toString()};
await __page.evaluate(__clearMarker, { marker: __cfg.marker });
const __r = await __page.evaluate(__findAndTag, { selectors: __cfg.editor, marker: __cfg.marker });
if (!__r.ok) { __aiGwEmit({ ok: false, reason: 'editor_missing' }); }
else {
  let __typed = 0, __chunks = 0;
  try {
    await __page.focus(__r.selector);
    const __list = ${JSON.stringify(chunks)};
    for (let i = 0; i < __list.length; i++) { await __page.typeText(__list[i]); __typed += __list[i].length; __chunks++; }
    __aiGwEmit({ ok: true, typed: __typed, chunks: __chunks });
  } catch (e) {
    __aiGwEmit({ ok: false, reason: 'type_failed', typed: __typed, chunks: __chunks, error: String((e && e.message) || e).slice(0, 300) });
  }
}
`;
    return this.phase('type_chunks', body);
  }

  async typeLines(lines) {
    const body = `
const __cfg = ${this.cfgJson(this.cfg)};
const __findAndTag = ${findAndTag.toString()};
const __clearMarker = ${clearMarker.toString()};
await __page.evaluate(__clearMarker, { marker: __cfg.marker });
const __r = await __page.evaluate(__findAndTag, { selectors: __cfg.editor, marker: __cfg.marker });
if (!__r.ok) { __aiGwEmit({ ok: false, reason: 'editor_missing' }); }
else {
  try {
    await __page.focus(__r.selector);
    const __lines = ${JSON.stringify(lines)};
    for (let i = 0; i < __lines.length; i++) {
      if (i) await __page.press('Enter', 8);   // Shift+Enter = line break, not send
      if (__lines[i]) await __page.typeText(__lines[i]);
    }
    __aiGwEmit({ ok: true, lines: __lines.length });
  } catch (e) {
    __aiGwEmit({ ok: false, reason: 'type_failed', error: String((e && e.message) || e).slice(0, 300) });
  }
}
`;
    return this.phase('type_lines', body);
  }

  async clearEditorIfNeeded(facts) {
    if (!facts.editor || !String(facts.editor.text || '').trim()) return { cleared: 0 };
    const body = `
const __cfg = ${this.cfgJson(this.cfg)};
const __selectEditorContents = ${selectEditorContents.toString()};
const __s = await __page.evaluate(__selectEditorContents, __cfg);
if (!__s.ok) { __aiGwEmit({ ok: false, reason: __s.reason || 'selection_unavailable' }); }
else {
  try { await __page.press('Backspace'); __aiGwEmit({ ok: true, via: __s.via }); }
  catch (e) { __aiGwEmit({ ok: false, reason: 'backspace_failed', error: String((e && e.message) || e).slice(0, 200) }); }
}
`;
    const r = await this.phase('clear_editor', body);
    if (!r.ok) fail(STATUS.JS, 'editor_not_clearable', { reason: r.reason || '', text_len: String(facts.editor.text || '').length });
    const after = await this.probe('clear_editor_check');
    if (after.editor && String(after.editor.text || '').trim()) {
      fail(STATUS.JS, 'editor_not_clearable', { text_len: String(after.editor.text || '').length });
    }
    return { cleared: 1 };
  }

  async send() {
    const body = `
const __cfg = ${this.cfgJson(this.cfg)};
const __findAndTag = ${findAndTag.toString()};
const __clearMarker = ${clearMarker.toString()};
await __page.evaluate(__clearMarker, { marker: __cfg.marker });
const __r = await __page.evaluate(__findAndTag, { selectors: __cfg.send, marker: __cfg.marker });
if (__r.ok) {
  try { const __c = await __page.click(__r.selector); __aiGwEmit({ ok: true, via: 'click', ack: (__c && __c.ack) || '' }); }
  catch (e) { __aiGwEmit({ ok: false, via: 'click', error: String((e && e.message) || e).slice(0, 300) }); }
} else {
  try { await __page.press('Enter'); __aiGwEmit({ ok: true, via: 'enter', ack: '' }); }
  catch (e) { __aiGwEmit({ ok: false, via: 'enter', error: String((e && e.message) || e).slice(0, 300) }); }
}
`;
    const r = await this.phase('send', body);
    if (!r.ok && /click_blocked|not_visible|no_box/.test(String(r.error || ''))) {
      // The button is there but the click guard refused the point (a hidden
      // duplicate, or an icon painting over it). Enter in the composer is the
      // browser's own send gesture — same one the Shift+Enter line break is
      // defined against — so use it instead of sending blind.
      const entered = await this.press('Enter');
      return { via: 'enter', click_blocked: String(r.error || '').slice(0, 120), pressed: !!entered.ok };
    }
    if (!r.ok) fail(STATUS.JS, 'send_unavailable', { via: r.via || '', error: r.error || '' });
    return r;
  }

  // ------------------------------------------------- 3b. network evidence (P6)
  // "Did the app actually ask Gemini to generate?" — read from the browser's own
  // network events, never from the page's paint (the stop button lights up on
  // the click, whether or not a request leaves; measured 2026-12-01: 120s of
  // stop with ZERO generation POSTs).
  //
  // The daemon already hands the page object `cdp(method, params)` and
  // `events()`, so the adapter enables the CDP Network domain on the tab it is
  // already driving and drains the events between polls. Nothing is added to
  // pickle-ultra, nothing is injected into the page, nothing is written to disk,
  // and the domain dies with the tab. A daemon that does not offer those two
  // calls is not an error: `on=0` and the pre-P6 rules decide.
  async armNetWatch(phaseName = 'net_watch') {
    if (this.net && this.net.on) return this.net;
    const body = `
let __ok = false, __reason = '';
try {
  if (typeof __page.cdp !== 'function') __reason = 'no_cdp';
  else if (typeof __page.events !== 'function') __reason = 'no_events';
  else { await __page.cdp('Network.enable', {}); __ok = true; }
} catch (e) { __reason = String((e && e.message) || e).slice(0, 200); }
__aiGwEmit({ ok: __ok, reason: __reason });
`;
    let r = null;
    try {
      r = await this.phase(phaseName, body, { timeoutMs: 15000 });
    } catch (e) {
      // A phase that cannot even run is "cannot be watched", not a failed run:
      // the completion budget is worth more than a missing optimisation.
      r = { ok: false, reason: 'phase_failed:' + String((e && e.reason) || (e && e.message) || e).slice(0, 80) };
    }
    this.net = { on: !!(r && r.ok), reason: String((r && r.reason) || ''), gen: 0, requests: 0, rpcs: [] };
    this.ctx.log({ level: 'debug', msg: 'net_watch', on: this.net.on, reason: this.net.reason });
    return this.net;
  }

  // Drop what the tab already posted and start the count at zero. Called right
  // before the send click: a batchexecute POST from conversation loading is not
  // evidence about this prompt.
  async drainNet(phaseName = 'net_reset') {
    if (!this.net || !this.net.on) return { ok: false, gen: 0, requests: 0 };
    const body = `
${netLibPrelude()}
let __acc = { requests: 0, gen: 0, rpcs: [], unknown_rpcs: [], endpoints: [] };
try {
  const __evs = await __page.events();
  __acc = countGenerationPosts(__evs, __acc);
} catch (e) {
  __aiGwEmit({ ok: false, error: String((e && e.message) || e).slice(0, 160) });
}
__aiGwEmit({ ok: true, ...__acc });
`;
    let r = null;
    try {
      r = await this.phase(phaseName, body, { timeoutMs: 15000 });
    } catch (e) {
      // Failing to drain is not fatal — the next count may include an old POST,
      // which only makes the gateway more careful (no re-send).
      r = { ok: false };
    }
    this.net.gen = 0;
    this.net.requests = 0;
    this.net.rpcs = [];
    return { ok: !!(r && r.ok), discarded_gen: Number((r && r.gen) || 0), discarded_requests: Number((r && r.requests) || 0) };
  }

  // Clear the stop state the app left behind for a send it never issued.
  //
  // The app's own stop gesture first (it is exactly the "stop what you painted"
  // button, and on a fake stop it just clears), then — only if that did not
  // clear it — the app URL again, which rebuilds the composer from the server.
  // Reached only with proof that this run's send produced no generation request
  // (submitPrompt's stale guard), so a real answer is never cancelled here.
  async clearStaleStop(phaseName = 'stop_clear') {
    const clicked = await this.findTagClick(this.cfg.stop, phaseName).catch(() => ({ ok: false }));
    if (clicked && clicked.ok) {
      // Live 2026-12-01: the click is taken (the hit element is the button's own
      // icon, `onTopIsStop`), but the app needs ~2-3s to drop the button — and a
      // click that lands while the composer re-renders is dropped entirely. So
      // the window is 4s, not the 1.5s the first version used.
      for (let i = 0; i < 10; i++) {
        await sleep(400);
        try {
          const st = await this.probe(phaseName + ':check');
          if (!st.stop) return { cleared: true, via: 'stop_click', tries: i + 1 };
        } catch (e) { /* a probe that failed is not a cleared stop */ }
      }
    }
    try { await this.goto(GeminiAdapter.appUrl); } catch (e) { /* the probe below reports it */ }
    if (this.appSettleMs > 0) await sleep(Math.min(1000, this.appSettleMs));
    let facts = null;
    try { facts = await this.waitForApp(); } catch (e) { facts = null; }
    return { cleared: !!(facts && !facts.stop), via: 'reload', clicked: !!(clicked && clicked.ok) };
  }

  async submitPrompt(prompt) {
    const text = String(prompt ?? '');
    if (!text.trim()) fail(STATUS.BADARG, 'empty_prompt', {});
    this.lastPrompt = text;

    // P6: watch the tab's own network before anything is typed, so the answer
    // request a click may or may not issue is on the record from its first
    // millisecond. A daemon without page.cdp/events answers on=0 and the run
    // continues on the P1~P5 rules (see lib/netpost.mjs).
    await this.armNetWatch('net_watch');

    let facts = await this.probe('submit_pre');
    if (authLike(facts)) fail(STATUS.AUTH, 'login_required', { url: facts.url });
    if (!facts.editor) fail(STATUS.JS, 'editor_missing', { url: facts.url });
    if (facts.stop) {
      // A stop button is normally "another generation is running" → F-BUSY. With
      // the network watched it is only that when a generation request is really
      // on the wire: this run's own send that left no request behind paints the
      // same button and then refuses every re-send (19th loop). Clearing it is
      // allowed only for THIS run's send — a stop button that was already there
      // when the run started stays the operator's to reset.
      const stale = !!(this.net && this.net.on && this.netSent > 0 && Number(this.net.gen || 0) === 0);
      if (!stale) {
        fail(STATUS.BUSY, 'generation_in_progress', {
          url: facts.url,
          ...netSummary(this.net, { gen: this.net ? this.net.gen : 0 }),
          sent_this_run: this.netSent,
        });
      }
      const cleared = await this.clearStaleStop('stop_clear');
      this.staleStopCleared = true;
      process.stderr.write(STALE_STOP_NOTE + '\n');
      facts = await this.probe('submit_pre_after_stop_clear');
      if (authLike(facts)) fail(STATUS.AUTH, 'login_required', { url: facts.url, stop_clear: cleared.via || '' });
      if (!facts.editor) fail(STATUS.JS, 'editor_missing', { url: facts.url, stop_clear: cleared.via || '' });
      if (facts.stop) {
        fail(STATUS.BUSY, 'generation_in_progress', {
          url: facts.url,
          stop_clear_failed: 1,
          stop_clear_via: cleared.via || '',
          ...netSummary(this.net, { gen: this.net ? this.net.gen : 0 }),
        });
      }
    }

    await this.clearEditorIfNeeded(facts);

    const chunks = chunkText(text, this.chunkSize);
    const typed = await this.typeChunks(chunks);
    if (!typed.ok) fail(STATUS.JS, 'prompt_insert_failed', { reason: typed.reason || '', typed: typed.typed || 0 });

    // Let the composer commit the last chunk before the click (2026-12-01 live).
    // The chunks go in back-to-back, and a send clicked in the same tick as the
    // final Input.insertText can clear the composer while the app never issues
    // its generation request: no turn, no response, the stop button on forever —
    // the shape users describe as "질문을 인식하지 못한다". Two probes that read
    // the same committed length 250ms apart mean Quill is done with the insert.
    let settleLen = -1;
    for (let i = 0; i < 8; i++) {
      const st = await this.probe('submit_settle');
      const len = normPromptText(st.editor ? st.editor.text : '').length;
      if (len === settleLen && len > 0) break;
      settleLen = len;
      await sleep(250);
    }

    let check = await this.probe('submit_typed');
    let cmp = comparePrompt(text, check.editor ? check.editor.text : '');

    if (!cmp.ok && /\n/.test(text)) {
      // Long Markdown can lose its line breaks through Input.insertText in some
      // Scribe/Quill versions. Retry line by line with Shift+Enter, which is the
      // browser's own "new line" gesture and never submits.
      await this.clearEditorIfNeeded(check);
      const lines = text.replace(/\r\n/g, '\n').split('\n');
      const byLine = await this.typeLines(lines);
      if (byLine.ok) {
        check = await this.probe('submit_typed_lines');
        cmp = comparePrompt(text, check.editor ? check.editor.text : '');
        if (cmp.ok) cmp.via = 'lines';
      }
    }
    if (!cmp.ok) {
      fail(STATUS.JS, 'prompt_insert_mismatch', {
        expected_len: normPromptText(text).length,
        got_len: normPromptText(check.editor ? check.editor.text : '').length,
        ratio: Number(cmp.ratio.toFixed(3)),
        tail_ok: !!cmp.tail_ok,
      });
    }

    const turnsBefore = Number(check.turns || 0);
    const lenBefore = String(check.lastText || '').length;
    // P6: the count starts at the click. Whatever the app posted while the
    // prompt was being typed belongs to the conversation load, not to this send.
    await this.drainNet('net_reset');
    const sent = await this.send();
    this.netSent++;

    // Watch for the app accepting the prompt before waiting for the answer:
    // a prompt that never left the editor must not be reported as a timeout.
    //
    // A press that does not take is retried once with Enter (the composer's own
    // send gesture) before the run fails. Measured 2026-12-01: the send button now
    // paints as an icon button (aria-label "메시지 보내기") and a click on it
    // sometimes lands while the composer is still settling — the prompt stays in
    // the editor and the run ended `F-JS/send_not_observed` with nothing sent.
    // The retry is only taken while the editor still holds the text and no turn
    // arrived, so a prompt that DID leave is never sent twice.
    let observe = null;
    let via = sent.via;
    let retried = false;
    while (true) {
      const deadline = Date.now() + Math.min(this.sendWaitMs, Math.max(2000, this.ctx.deadline - Date.now()));
      let stuck = false;
      while (true) {
        observe = await this.probe('send_observe');
        if (authLike(observe) && !observe.editor) {
          fail(STATUS.AUTH, 'session_lost_during_send', { url: observe.url });
        }
        const turnsNow = Number(observe.turns || 0);
        const editorEmpty = !observe.editor || !String(observe.editor.text || '').trim();
        if (observe.stop || turnsNow > turnsBefore || editorEmpty) break;
        if (Date.now() >= deadline) { stuck = true; break; }
        await sleep(Math.min(400, this.pollMs));
      }
      if (!stuck) break;
      const held = String((observe.editor && observe.editor.text) || '');
      if (retried || !held.trim()) {
        fail(STATUS.JS, 'send_not_observed', {
          via,
          turns_before: turnsBefore,
          turns_now: Number(observe.turns || 0),
          editor_len: observe.editor ? held.length : null,
          retried: retried ? 1 : 0,
          url: observe.url,
        });
      }
      this.ctx.log({ level: 'warn', msg: 'send_retry', via, editor_len: held.length });
      retried = true;
      const again = await this.press('Enter');
      via = again && again.ok ? 'enter_retry' : via;
    }

    return {
      chars: normPromptText(text).length,
      chunks: chunks.length,
      via,
      retried: retried ? 1 : 0,
      insert: cmp.exact ? 'exact' : (cmp.via === 'lines' ? 'lines' : 'verified'),
      turns_before: turnsBefore,
      len_before: lenBefore,
    };
  }

  // ---------------------------------------------------------------- 4. answer
  async waitForCompletion({ turnsBefore = 0, lenBefore = 0 } = {}) {
    const started = Date.now();
    // The in-page loop and the bridge call that carries it must share ONE cap:
    // measured 2026-11-30, the loop was allowed ~178s while the phase's own
    // timeout was 120s, so a slow answer ended as `bridge_timeout` /
    // `outcome: unknown` with no chars, turns or stop evidence instead of this
    // command's own F-TIMEOUT/response_timeout. The loop now stops ~8s before the
    // cap and the bridge gets cap+6s, so the answer that exists is reported.
    // 25차(2026-12-05): the cap is read at call time, not at construction. The CLI
    // plans each recovery rung's share of the run (lib/budget.mjs) and writes it
    // to ctx.completionCapMs; a cap frozen in the constructor made every rung
    // believe it owned the whole budget, which is how the first dead rung ate
    // 107 s of a 180 s run and starved the model that answers.
    const cap = Math.max(10000, Number(this.effectiveCapMs()) || 120000);
    const left = Math.max(2000, this.ctx.deadline - Date.now() - 1500);
    const budget = Math.max(2000, Math.min(left, cap - 8000));
    // Sampling happens inside the page: one document, one acquire, no
    // stopLoading between samples. A Node-side loop here aborted the app's own
    // streaming fetch on every poll (see waitInPage).
    const body = `
const __cfg = ${this.cfgJson(this.cfg)};
const __pageProbe = ${pageProbe.toString()};
${netLibPrelude()}
let __netOn = ${this.net && this.net.on ? 'true' : 'false'};
let __netErr = '';
// Re-enable on this exact session: a page that was recreated between phases
// would otherwise look like a page with no requests at all.
if (__netOn) {
  try { await __page.cdp('Network.enable', {}); } catch (e) { __netOn = false; __netErr = 'enable:' + String((e && e.message) || e).slice(0, 120); }
}
let __netAcc = { requests: 0, gen: 0, rpcs: [], unknown_rpcs: [], endpoints: [] };
const __deadline = Date.now() + ${budget};
const __stableMs = ${this.stableMs};
const __pollMs = ${this.pollMs};
const __turnsBefore = ${Number(turnsBefore) || 0};
const __lenBefore = ${Number(lenBefore) || 0};
let __lastLen = -1, __stableSince = 0, __samples = 0, __stopSeen = false, __grew = false;
let __facts = null;
let __done = '';
const __started = Date.now();
// Nothing at all for this long (no new turn, no response, no stop button) is a
// dropped send, not a slow answer (measured 2026-12-01: a 32,000자 prompt left the
// page completely unchanged for 185s). Failing here lets the caller re-send in
// 20s instead of burning the whole completion budget.
const __dropMs = ${Math.max(8000, Math.min(this.dropMs, Math.floor(budget / 3)))};
// 25차: a rung that paints nothing at all (no turn, no response, no text) for the
// stall window is dead for THIS mode — the caller moves to the next rung instead
// of spending the rest of the run on it.
const __stallMs = ${Math.max(8000, Math.min(this.stallWindow(), Math.floor(budget)))};
while (true) {
  // P6: the network first, the probe second — a request issued during this poll
  // belongs to this poll's verdict.
  if (__netOn) {
    try { __netAcc = countGenerationPosts(await __page.events(), __netAcc); } catch (e) { __netOn = false; __netErr = 'events:' + String((e && e.message) || e).slice(0, 120); }
  }
  __facts = await __page.evaluate(__pageProbe, __cfg);
  const __len = String(__facts.lastText || '').length;
  const __turns = Number(__facts.turns || 0);
  if (__facts.stop) __stopSeen = true;
  if (__turns > __turnsBefore || __len > __lenBefore + 5) __grew = true;
  if (__len > 0 && __len === __lastLen) { if (!__stableSince) __stableSince = Date.now(); }
  else __stableSince = 0;
  __samples++;
  if (!__facts.stop && __grew && __len > 0 && __stableSince && (Date.now() - __stableSince) >= __stableMs && __samples >= 3) {
    __done = 'quiet';
    break;
  }
  if (promptDropped({ netOn: __netOn, genPosts: __netAcc.gen, grew: __grew, stopSeen: __stopSeen, waitedMs: Date.now() - __started, dropMs: __dropMs })) {
    // P6: with the network watched, "nothing on the wire" outranks the stop
    // button — it is the app's local paint, not a generation (measured
    // 2026-12-01: stop from 0.98s for 120s, zero POSTs, no turn, no response).
    // Without it, the pre-P6 rule stands: an unexplained stop is left alone.
    __done = 'dropped';
    break;
  }
  if (promptStalled({ turns: __turns, responses: __facts.responses, chars: __len, waitedMs: Date.now() - __started, stallMs: __stallMs })) {
    // Nothing was painted at all for the whole window: no turn to duplicate, so
    // the ladder is free to try another mode (a fresh chat on the next rung).
    __done = 'stalled';
    break;
  }
  __lastLen = __len;
  if (Date.now() >= __deadline) { __done = 'timeout'; break; }
  const __left = __deadline - Date.now();
  await new Promise((r) => setTimeout(r, Math.max(100, Math.min(__pollMs, __left))));
}
__aiGwEmit({ ok: true, done: __done, stall_ms: __stallMs, facts: __facts, samples: __samples, chars: String(__facts && __facts.lastText || '').length, turns: Number(__facts && __facts.turns || 0), stop_seen: __stopSeen, stable_ms: __stableSince ? Date.now() - __stableSince : 0, net_on: __netOn ? 1 : 0, gen_posts: __netAcc.gen, net_requests: __netAcc.requests, gen_rpcs: __netAcc.rpcs, gen_rpcs_unknown: __netAcc.unknown_rpcs, gen_endpoints: __netAcc.endpoints, net_err: __netErr });
`;
    const r = await this.phase('completion', body, { timeoutMs: Math.min(cap + 6000, budget + 10000) });
    const facts = r.facts || {};
    // The evidence this poll actually gathered, kept on the adapter: submitPrompt
    // needs it to tell a real generation from a send the app threw away (the
    // stop button looks identical in both cases).
    const netCounted = {
      gen: Number(r.gen_posts || 0),
      requests: Number(r.net_requests || 0),
      rpcs: Array.isArray(r.gen_rpcs) ? r.gen_rpcs : [],
      unknown_rpcs: Array.isArray(r.gen_rpcs_unknown) ? r.gen_rpcs_unknown : [],
      endpoints: Array.isArray(r.gen_endpoints) ? r.gen_endpoints : [],
    };
    if (this.net) {
      this.net.gen = netCounted.gen;
      this.net.requests = netCounted.requests;
      this.net.rpcs = netCounted.rpcs;
    }
    const netFacts = netSummary({ on: !!r.net_on }, netCounted);
    // A watch that died mid-run says why: an empty count then means "not
    // measured", and the caller can tell that apart from "measured zero".
    if (r.net_err) netFacts.net_err = String(r.net_err).slice(0, 160);
    if (authLike(facts) && !facts.editor) {
      fail(STATUS.AUTH, 'session_lost_during_response', { url: facts.url });
    }
    if (r.done === 'dropped') {
      // Same status as a timeout so lib/reask.mjs can take it, but the facts say
      // "nothing ever started" rather than "still thinking".
      fail(STATUS.TIMEOUT, 'response_timeout', {
        dropped: 1,
        waited_ms: Date.now() - started,
        chars: 0,
        turns: Number(r.turns || 0),
        responses: Number(facts.responses || 0),
        stop_visible: !!facts.stop,
        stop_seen: !!r.stop_seen,
        samples: Number(r.samples || 0),
        ...netFacts,
        url: facts.url,
        hint: r.net_on
          ? 'the app left no generation request on the wire and nothing appeared — it threw the send away'
          : 'no turn, no response and no stop button appeared — the app never started generating',
      });
    }
    if (r.done === 'quiet') {
      return {
        turns: Number(r.turns || 0),
        chars: Number(r.chars || 0),
        stop_seen: !!r.stop_seen,
        stable_ms: Number(r.stable_ms || 0),
        waited_ms: Date.now() - started,
        samples: Number(r.samples || 0),
        gen_posts: netCounted.gen,
        net_on: Number(r.net_on || 0),
        selector_url: facts.url,
      };
    }
    if (r.done === 'stalled') {
      // 25차: the wait ran its stall window with the page painting nothing at all.
      // Same F-TIMEOUT/response_timeout shape (the caller's ladder reads it), and
      // `stalled: 1` says the rung was cut for being dead rather than for running
      // out of the run's budget — a distinction an operator can act on.
      fail(STATUS.TIMEOUT, 'response_timeout', {
        stalled: 1,
        stall_ms: Number(r.stall_ms || 0),
        waited_ms: Date.now() - started,
        chars: 0,
        turns: Number(r.turns || 0),
        responses: Number(facts.responses || 0),
        stop_visible: !!facts.stop,
        stop_seen: !!r.stop_seen,
        samples: Number(r.samples || 0),
        ...netFacts,
        url: facts.url,
        body_len: facts.bodyLen,
        hint: 'no turn, response or character appeared within the stall window for this mode — the run moves to the next rung',
      });
    }
    fail(STATUS.TIMEOUT, 'response_timeout', {
      waited_ms: Date.now() - started,
      chars: Number(r.chars || 0),
      turns: Number(r.turns || 0),
      stop_visible: !!facts.stop,
      stop_seen: !!r.stop_seen,
      samples: Number(r.samples || 0),
      ...netFacts,
      url: facts.url,
      visibility: facts.visibility,
      responses: facts.responses,
      markdown: facts.markdown,
      body_len: facts.bodyLen,
      viewport: facts.vw + 'x' + facts.vh,
    });
  }

  // ------------------------------------------------------------ 5. markdown
  async extractMarkdown() {
    const body = `
const __cfg = ${this.cfgJson(this.cfg)};
const __serializeResponse = ${serializeResponse.toString()};
const __r = await __page.evaluate(__serializeResponse, {
  selectors: __cfg.response,
  skipTags: ${JSON.stringify(DEFAULT_SKIP_TAGS)},
  skipClasses: ${JSON.stringify(DEFAULT_SKIP_CLASSES)},
  skipLabels: ${JSON.stringify(DEFAULT_SKIP_LABELS)},
});
__aiGwEmit({ ok: true, found: !!__r.found, selector: __r.selector || '', url: __r.url || '', tree: __r.tree || null });
`;
    const r = await this.phase('extract', body, {
      timeoutMs: Math.min(30000, Math.max(5000, this.ctx.deadline - Date.now())),
    });
    if (!r.found) {
      fail(STATUS.JS, 'response_not_found', {
        selectors: this.cfg.response.length,
        why: r.why || '',
        outside_response: r.outside || 0,
      });
    }
    // Selector work needs the real tree, not a guess from the Markdown (2026-11-30).
    if (process.env.AI_GW_DUMP_TREE) {
      try {
        writeFileSync(process.env.AI_GW_DUMP_TREE, JSON.stringify({ selector: r.selector || '', url: r.url || '', tree: r.tree || null }, null, 1));
      } catch (e) {
        this.ctx.log({ level: 'warn', msg: 'dump_tree_failed', error: String((e && e.message) || e) });
      }
    }
    const markdown = treeToMarkdown(r.tree);
    if (!markdown.trim()) fail(STATUS.EMPTY, 'empty_response', { selector: r.selector || '' });
    // A body the user did not ask for is worse than no body: "status=ok" over UI
    // furniture is a silent wrong answer (2026-11-30 review). Two checks, both
    // narrow enough that a legitimately short answer ("2026년 11월 30일…") passes:
    //   * the body only echoes the prompt back,
    //   * the body is one of the app's own labels (mode pill, composer hint, …).
    const whyWrong = answerSanity(markdown, this.lastPrompt);
    if (whyWrong) {
      fail(STATUS.EMPTY, whyWrong, {
        selector: r.selector || '',
        chars: markdown.trim().length,
        head: markdown.trim().slice(0, 120),
      });
    }
    return { markdown, chars: markdown.length, selector: r.selector || '' };
  }

  // --------------------------------------------------------------- lifecycle
  // ---------------------------------------------------------------- lifecycle
  // Record the conversation the page is showing. Called at the start of the run
  // (that id becomes the "existing" one) and again after a send / after the
  // answer settled (a new id is a conversation THIS run created).
  noteChatUrl(url) {
    const id = chatIdOf(url);
    if (!this.chats.started) {
      this.chats.started = true;
      this.chats.start = id;
      return id;
    }
    if (id && id !== this.chats.start && this.chats.created.indexOf(id) < 0) this.chats.created.push(id);
    return id;
  }

  // A failure here is never the run's failure: the id is bookkeeping, and a miss
  // only means the cleanup has nothing to delete (or nothing it can prove it made).
  async trackChat(phaseName = 'chat_track') {
    // `location` is a page global, not a script-scope one: the id has to be read
    // through the page, exactly like pageProbe reads it.
    const body = `
const __r = await __page.evaluate(() => String((typeof location !== 'undefined' && location.href) || ''));
__aiGwEmit({ ok: true, url: String(__r || '') });
`;
    try {
      const r = await this.phase(phaseName, body, {
        timeoutMs: Math.min(8000, Math.max(2000, this.ctx.deadline - Date.now())),
      });
      const id = this.noteChatUrl(r.url);
      this.ctx.log({ level: 'debug', msg: 'chat_track', phase: phaseName, url: r.url, id: id || '', created: this.chats.created.join(',') });
      return id;
    } catch (e) {
      this.ctx.log({ level: 'debug', msg: 'chat_track_failed', phase: phaseName, error: String((e && e.message) || e).slice(0, 200) });
      return null;
    }
  }

  // Run one page function that reports what it found and does its own click.
  //
  // Why not the adapter's usual tag-then-`__page.click`: measured live
  // 2026-12-02, a coordinate click on the sidebar row's ⋯ is ACKed but the
  // menu never opens (Material icon button in a hover row); the page's own
  // `element.click()` does open it. These three steps therefore click in the
  // page and report `clicked`/what they saw — the same gesture
  // pageDismissConsent already uses — and Node decides from the reported facts.
  async runInPage(fn, arg, phaseName, timeoutMs) {
    const body = `
const __fn = ${fn.toString()};
const __r = await __page.evaluate(__fn, ${JSON.stringify({ ...arg, marker: this.cfg.marker })});
__aiGwEmit({ ...(__r || {}), ok: !!(__r && __r.ok) });
`;
    const r = await this.phase(phaseName, body, {
      timeoutMs: timeoutMs || Math.min(12000, Math.max(2000, this.ctx.deadline - Date.now())),
    });
    this.ctx.log({ level: 'debug', msg: 'chat_step', phase: phaseName, ok: !!r.ok, reason: r.reason || '', text: r.text || r.row_text || '', items: r.items || undefined });
    return r;
  }

  // Delete one conversation through the web UI: row ⋯ → 삭제 → confirm dialog,
  // then read the page back and require the row to be gone.
  //
  // Every step reports what it saw (`detail`), so a selector drift is a one-line
  // diagnosis rather than a mystery. A step that does not land throws a
  // ContractError with the reason the caller records as `cleanup_failed`.
  async deleteChat(id) {
    const cfg = this.cfg;
    const rowArg = { id, rowSelectors: cfg.chatRow, menuSelectors: cfg.chatMenu };
    let open = await this.runInPage(pageOpenChatMenu, rowArg, 'chat_menu');
    // The sidebar list can paint a beat after the answer (measured cold start
    // 2026-12-02: >2.5 s on the first acquisition), so give the row two more
    // tries before calling it a selector problem.
    for (let attempt = 0; !open.ok && attempt < 2; attempt++) {
      await sleep(Math.max(400, this.chatStepMs));
      open = await this.runInPage(pageOpenChatMenu, rowArg, 'chat_menu_retry' + (attempt ? String(attempt + 1) : ''));
    }
    if (!open.ok) fail(STATUS.JS, 'chat_menu_not_found', { id, why: open.reason || '', seen: open });
    if (this.chatStepMs > 0) await sleep(this.chatStepMs);

    const itemArg = { menuSelectors: cfg.chatMenuItems, labels: cfg.chatDeleteLabels };
    let item = await this.runInPage(pageClickChatDeleteItem, itemArg, 'chat_delete_item');
    if (!item.ok) {
      // A menu that closed between the click and this phase is one more open.
      await sleep(Math.max(300, this.chatStepMs));
      try { await this.runInPage(pageOpenChatMenu, rowArg, 'chat_menu_reopen'); } catch (e) { /* reported below */ }
      await sleep(Math.max(300, this.chatStepMs));
      item = await this.runInPage(pageClickChatDeleteItem, itemArg, 'chat_delete_item_retry');
    }
    if (!item.ok) fail(STATUS.JS, 'chat_delete_item_not_found', { id, why: item.reason || '', seen: item });
    if (this.chatStepMs > 0) await sleep(this.chatStepMs);

    const confirmArg = {
      dialogSelectors: cfg.chatDialog,
      buttonSelectors: cfg.chatDialogButtons,
      labels: cfg.chatDeleteLabels,
    };
    const confirm = await this.runInPage(pageClickChatConfirm, confirmArg, 'chat_confirm');
    if (!confirm.ok) fail(STATUS.JS, 'chat_confirm_not_found', { id, why: confirm.reason || '', seen: confirm });

    // The app answers the confirm with an async delete; poll briefly for the row
    // to disappear rather than declaring success on the click alone.
    const body = `
const __gone = ${pageChatGone.toString()};
const __cfg = ${this.cfgJson({ rowSelectors: cfg.chatRow })};
const __out = await __page.evaluate(__gone, { id: ${JSON.stringify(id)}, rowSelectors: __cfg.rowSelectors });
__aiGwEmit({ ok: true, gone: !!__out.gone, rows: __out.rows, href_id: __out.href_id, url: __out.url });
`;
    const started = Date.now();
    let last = null;
    while (Date.now() - started < Math.min(6000, this.chatDeleteMs)) {
      last = await this.phase('chat_verify', body, { timeoutMs: Math.min(8000, Math.max(2000, this.ctx.deadline - Date.now())) });
      if (last.gone) return { id, verified: true, ms: Date.now() - started, href: last.url || '' };
      await sleep(Math.min(400, this.chatStepMs || 400));
    }
    fail(STATUS.JS, 'chat_still_present', { id, rows: last && last.rows, href_id: last && last.href_id, url: last && last.url, waited_ms: Date.now() - started });
  }

  // The cleanup step the CLI runs at the end of `ask` (unless --keep-chat).
  // Never throws: the run's result is already written, and losing it because a
  // menu moved would be a worse outcome than one stale row.
  async cleanupChats({ keep = false } = {}) {
    const out = { state: '', start: this.chats.start || '', created: this.chats.created.slice(), deleted: [], failed: [] };
    // The run's own deadline has usually expired by now (the last phase was the
    // answer); give the cleanup its own small budget, then hand the old one back.
    const savedDeadline = this.ctx.deadline;
    this.ctx.deadline = Date.now() + this.chatDeleteMs;
    try {
      // Read the tab ONE more time before deciding. Live 2026-12-02: a run that
      // ended F-TIMEOUT while the app was still generating had only `/app` at
      // send time and got its `/app/<id>` a moment later — the id was created by
      // this run and is exactly the junk the cleanup exists for. Deciding on the
      // pre-timeout sample alone left that conversation behind.
      await this.trackChat('chat_cleanup_pre');
      out.created = this.chats.created.slice();
      if (keep) { out.state = 'kept'; return out; }
      if (!out.created.length) { out.state = out.start ? 'skipped_existing' : 'skipped_none'; return out; }
      for (const id of out.created) {
        try {
          const r = await this.deleteChat(id);
          out.deleted.push({ id, ms: r.ms });
        } catch (e) {
          out.failed.push({
            id,
            reason: (e && e.reason) || 'cleanup_failed',
            status: (e && e.status) || '',
            why: (e && e.detail && e.detail.why) || '',
            seen: (e && e.detail && e.detail.seen) || null,
            detail: (e && e.detail) || {},
          });
          this.ctx.log({ level: 'warn', msg: 'cleanup_failed', id, reason: (e && e.reason) || 'cleanup_failed', error: String((e && e.message) || e).slice(0, 200) });
        }
      }
    } finally {
      this.ctx.deadline = savedDeadline;
    }
    out.state = out.failed.length ? (out.deleted.length ? 'partial' : 'failed') : 'deleted';
    return out;
  }

  async startNewChat() {
    const r = await this.findTagClick(this.cfg.newChat, ' new_chat'.trim());
    if (!r.ok) return { ok: false, reason: r.reason || 'not_found' };
    if (this.appSettleMs > 0) await sleep(Math.min(600, this.appSettleMs));
    return { ok: true, text: r.text || '' };
  }

  // Close the tab (and the space) when the run is not --keep-alive.
  async release() {
    const body = `__aiGwEmit({ ok: true, released: true });\n`;
    try {
      return await this.phase('release', body, { keep: false, timeoutMs: 5000 });
    } catch (e) {
      this.ctx.log({ level: 'warn', msg: 'release_failed', error: String((e && e.message) || e) });
      return { ok: false };
    }
  }
}

export default GeminiAdapter;
