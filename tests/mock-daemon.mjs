#!/usr/bin/env node
// ai-gw · tests/mock-daemon.mjs
//
// A stand-in for pickle-ultra's cdp-daemon that runs the gateway's *real*
// scripts against a fake page instead of Chrome.
//
// Why not mock the adapter's Node half: the interesting logic (mode readback,
// menu descent, prompt verification, completion detection) lives inside the
// page script, and a Node-level stub would test nothing but its own stub. Here
// the daemon executes the exact script the adapter builds — AsyncFunction with
// `taskSpace` / `acquirePage`, same as the real daemon — and the page it hands
// out models Gemini's DOM well enough to fail for the same reasons the real one
// would.
//
// The scenario file (<state-dir>/.mock-scenario.json) selects the behaviour:
//   auth: 'ok' | 'login' | 'signedout'
//   model / reasoning: initial button state
//   modeStuck: true        menu opens, choice does not stick
//   reasoningStuck: true   model changes, reasoning does not
//   menuNoSelection: true  (ui:'v2') the menu paints no `selected` mark — the
//                          live 2026-12-02 shape where the readback can only
//                          rely on the pill + the row the run clicked
//   pillLagMs: number      the pill paints the mode as it was this many ms ago —
//                          the 45차 shape (switch applied, readback one state
//                          behind). A readback that waits can beat it; one that
//                          reads once cannot.
//   modeVisible: false     no mode button at all
//   streamMs: number       how long an answer "streams"
//   stopForever: true      generation never ends (→ F-TIMEOUT)
//   sendNoop: true         the send button does nothing (→ send_not_observed)
//   dropSend: true         every send empties the composer with no turn and no
//                          stop button — the "prompt dropped" shape (→ F-TIMEOUT
//                          response_timeout with drops=1)
//   dropFirstSend: true    only the first send is dropped, the next one lands
//   fakeStop: true         every send empties the composer and paints the stop
//                          button forever, but no turn, no answer and NO
//                          generation POST — the app "sending" without asking
//                          the server (2026-12-01 live: 120s of stop, 0 POSTs)
//   fakeStopFirst: true    only the first send does that; the next one lands
//   slowNoTurn: true       a generation POST leaves and the stop button stays,
//                          but no turn/answer ever appears — a genuinely slow
//                          answer the gateway must NOT treat as dropped
//   stallNoStop: true      every send leaves a generation POST and then paints
//                          NOTHING — no turn, no response, no stop (the live
//                          25차 `4 Neon` shape, 2026-12-05)
//   stallFirst: true       only the first send does that; later sends answer
//   netPosts: 'none'       the app never posts a generation request (default:
//                          'gen', a batchexecute POST with rpcids=ESY5D)
//   hidePageMethods: [..]  the page object does not offer these calls (e.g.
//                          'cdp' — a daemon that cannot be watched, P6 fallback)
//   answer: tree spec      what the assistant answer contains
//   hideSpaceMethods: [..] the daemon does not offer these space calls (contract drift)
//   statusProtocol / statusVersion / statusMethods: what `status` advertises
//
// The same file doubles as the "browser" state: keep-alive/tab reuse is visible
// because page state survives between runs until finish() closes the tab.

import { createServer } from 'node:net';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { el, textNode, append, makeDocument, selectAll, walkElements } from './fake-dom.mjs';

const stateDir = process.argv[2];
if (!stateDir) {
  console.error('usage: mock-daemon.mjs <state-dir>');
  process.exit(2);
}
const sockPath = join(stateDir, 'cdp-daemon.sock');
const sc = JSON.parse(readFileSync(join(stateDir, '.mock-scenario.json'), 'utf8'));

const DEFAULT_MODELS = ['3 Flash\n빠른 응답', '2.5 Pro\n복잡한 작업', '4 Neon\n가장 강력한 사고'];
const DEFAULT_LEVELS = ['높음\n깊은 사고', '보통\n균형', '낮음\n빠른 응답'];

// 2026-11 UI (`ui: 'v2'`): the pill paints only the model *name* ("Neon"), the
// version lives on the menu row ("4 Neon"), the level lives in a 사고 수준
// submenu, the current pick is marked with a `selected` class, and choosing a
// model closes the popover (so reaching the level means reopening it).
const V2_MODELS = [
  { text: '자동 모드\n사용자의 요구에 맞게 조정', model: '' },
  { text: '일상생활 지원\n4 Hydrogen', model: '4 Hydrogen' },
  { text: '심층 분석\n4 Neon\n신규', model: '4 Neon', selected: 'selected' },
  { text: '코드 및 복잡한 작업\n4 카본', model: '4 Carbon' },
];
const V2_LEVELS = [
  { text: '낮음\n속도 및 효율성', level: '낮음' },
  { text: '보통\n균형 잡힌 깊이', level: '보통' },
  { text: '높음\n매우 철저함', level: '높음' },
];

const DEFAULT_ANSWER = {
  t: 'div',
  a: { class: 'markdown' },
  c: [
    { t: 'h2', c: [{ t: '#text', v: '핵심 요약' }] },
    {
      t: 'p',
      c: [
        { t: '#text', v: '이 답변은 ' },
        { t: 'strong', c: [{ t: '#text', v: '테스트' }] },
        { t: '#text', v: '용입니다.' },
      ],
    },
    {
      t: 'ul',
      c: [
        { t: 'li', c: [{ t: '#text', v: '첫 항목' }] },
        {
          t: 'li',
          c: [
            { t: '#text', v: '둘째 항목' },
            { t: 'ul', c: [{ t: 'li', c: [{ t: '#text', v: '중첩' }] }] },
          ],
        },
      ],
    },
    { t: 'pre', c: [{ t: 'code', a: { class: 'language-js' }, c: [{ t: '#text', v: 'const a = 1;\nconsole.log(a);\n' }] }] },
    {
      t: 'table',
      c: [
        { t: 'thead', c: [{ t: 'tr', c: [{ t: 'th', c: [{ t: '#text', v: '항목' }] }, { t: 'th', c: [{ t: '#text', v: '값' }] }] }] },
        { t: 'tbody', c: [{ t: 'tr', c: [{ t: 'td', c: [{ t: '#text', v: 'a' }] }, { t: 'td', c: [{ t: '#text', v: '1' }] }] }] },
      ],
    },
    { t: 'blockquote', c: [{ t: 'p', c: [{ t: '#text', v: '인용문' }] }] },
    { t: 'p', c: [{ t: 'a', a: { href: 'https://example.com/x' }, c: [{ t: '#text', v: '링크' }] }] },
  ],
};

function firstLine(s) {
  return String(s || '').split('\n').map((x) => x.trim()).filter(Boolean)[0] || '';
}

// What the chat list looks like right now, for a test to read after the CLI has
// exited: which conversation is open, which rows exist, which ids were deleted.
function saveChats(state) {
  try {
    writeFileSync(join(stateDir, '.mock-chats'), JSON.stringify({
      current: state.currentId || '',
      ids: state.conversations.map((c) => c.id),
      turns: state.turns,
      sends: state.sends,
      gen_ms: Math.max(0, Number(state.generatingUntil || 0) - Date.now()),
      titles: state.conversations.map((c) => c.title),
      deletions: state.deletions || [],
    }));
  } catch {}
}

function newPageState() {
  const p = {
    url: 'about:blank',
    model: sc.model || '4 Neon',
    reasoning: sc.reasoning || '높음',
    modeVisible: sc.modeVisible !== false,
    editorVisible: sc.editorVisible !== false,
    menu: null,
    editor: '',
    focusEditor: false,
    selectionAll: false,
    picks: new Set(),
    turns: 0,
    prompt: '',
    generatingUntil: 0,
    sends: 0,
    netEnabled: false,
    netEvents: [],
    // --- conversation list (2026-12-02: the run deletes the chat it made) ---
    // A real Gemini tab gets a conversation id the moment the first prompt lands
    // (`/app/<id>`), and the sidebar lists it. The mock does the same so the
    // cleanup's row → ⋯ → 삭제 → confirm path is exercised for real.
    conversations: Array.isArray(sc.conversations) ? sc.conversations.map((c) => ({ ...c })) : [],
    currentId: sc.startId || '',
    chatSeq: 0,
    chatMenu: '',
    confirmDelete: '',
    deletions: [],
  };
  if (sc.startUrl) p.url = String(sc.startUrl);
  else if (sc.startId) p.url = 'https://gemini.google.com/app/' + sc.startId;
  if (sc.auth === 'login') {
    p.url = 'https://accounts.google.com/signin/v2/identifier?continue=https%3A%2F%2Fgemini.google.com%2Fapp';
    p.editorVisible = false;
    p.modeVisible = false;
  } else if (sc.auth === 'signedout') {
    p.editorVisible = false;
    p.modeVisible = false;
  }
  saveChats(p);
  // 26차(2026-12-10): the pill can paint a switch a beat late (45차 실측: `4 Neon`
  // 클릭 직후 되읽기가 `Hydrogen`, 다음 런의 첫 화면은 `Neon`). The history lets
  // `pillLagMs` paint the pill from a moment ago, so the click→read once→F-MODEL
  // loop is reproducible without a browser.
  p.modeHistory = [{ at: Date.now() - 60000, model: p.model, reasoning: p.reasoning }];
  return p;
}

// The app's answer request, as the browser reports it (2026-12-01 live: POST to
// /_/BardChatUi/data/batchexecute?rpcids=ESY5D). Only recorded once the test
// page has had Network.enable called on it, exactly like CDP.
function netGenerationPost(state, rpc = 'ESY5D') {
  if (sc.netPosts === 'none') return;
  if (!state.netEnabled) return;
  state.netEvents = state.netEvents || [];
  state.netEvents.push({
    method: 'Network.requestWillBeSent',
    params: {
      type: 'Fetch',
      request: {
        url: 'https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=' + rpc + '&rt=c',
        method: 'POST',
        postData: 'f.req=%5B%5B%5B%22' + rpc + '%22%5D%5D%5D',
      },
    },
  });
}

function sendPrompt(state) {
  if (sc.sendNoop) return;
  if (!String(state.editor || '').trim()) return;
  state.sends = Number(state.sends || 0) + 1;
  // What the real app does when a send is dropped (measured 2026-12-01): the
  // composer empties and the prompt is gone — no turn, no response, and the stop
  // button never appears. `dropFirstSend` drops only the first click so a test
  // can prove the gateway re-sent and the second one landed.
  if (sc.dropSend || (sc.dropFirstSend && state.sends === 1)) {
    try { writeFileSync(join(stateDir, '.mock-last-prompt'), state.editor); } catch {}
    state.prompt = state.editor;
    state.editor = '';
    state.selectionAll = false;
    try { writeFileSync(join(stateDir, '.mock-sends'), String(state.sends)); } catch {}
    return;
  }
  // The "sent in the UI, never asked the server" shape: composer empty, stop
  // button painted, and nothing else — no turn, no answer, no generation POST.
  if (sc.fakeStop || (sc.fakeStopFirst && state.sends === 1)) {
    try { writeFileSync(join(stateDir, '.mock-last-prompt'), state.editor); } catch {}
    state.prompt = state.editor;
    state.editor = '';
    state.selectionAll = false;
    state.generatingUntil = Date.now() + 3600 * 1000;
    try { writeFileSync(join(stateDir, '.mock-sends'), String(state.sends)); } catch {}
    return;
  }
  // The live 25차 shape (2026-12-05, `4 Neon`): the generation POST DID leave, the
  // composer emptied, and then the page painted nothing at all — no turn, no
  // response, no stop button. The gateway may not re-send in this conversation
  // (the request may still be open server-side), but the rung is dead for this
  // mode and the ladder has to move on.
  if (sc.stallNoStop || (sc.stallFirst && state.sends === 1)) {
    netGenerationPost(state);
    try { writeFileSync(join(stateDir, '.mock-last-prompt'), state.editor); } catch {}
    state.prompt = state.editor;
    state.editor = '';
    state.selectionAll = false;
    try { writeFileSync(join(stateDir, '.mock-sends'), String(state.sends)); } catch {}
    return;
  }
  // A real, slow answer: the POST did leave, the page just has nothing to show
  // yet. The gateway must wait, not re-send.
  if (sc.slowNoTurn) {
    netGenerationPost(state);
    try { writeFileSync(join(stateDir, '.mock-last-prompt'), state.editor); } catch {}
    state.prompt = state.editor;
    state.editor = '';
    state.selectionAll = false;
    state.generatingUntil = Date.now() + 3600 * 1000;
    try { writeFileSync(join(stateDir, '.mock-sends'), String(state.sends)); } catch {}
    return;
  }
  state.turns += 1;
  // A prompt that lands in a blank chat mints the conversation (and its URL) —
  // the exact moment the cleanup has to notice.
  if (!state.currentId) {
    state.chatSeq = Number(state.chatSeq || 0) + 1;
    const id = 'c' + state.chatSeq;
    state.currentId = id;
    state.conversations.push({ id, title: firstLine(state.prompt || state.editor).slice(0, 40) || id });
    state.url = 'https://gemini.google.com/app/' + id;
    saveChats(state);
  }
  // Which answer this turn shows (scenario `answers`, indexed by SEND number, so
  // a new chat followed by a second send shows answers[1] as it would live).
  if (!Array.isArray(state.turnAnswers)) state.turnAnswers = [];
  state.turnAnswers.push(Math.max(1, state.sends));
  state.prompt = state.editor;
  state.editor = '';
  state.selectionAll = false;
  state.generatingUntil = sc.stopForever ? Date.now() + 3600 * 1000 : Date.now() + Number(sc.streamMs != null ? sc.streamMs : 250);
  netGenerationPost(state);
  // What the page actually received — lets a test prove that a long prompt
  // arrived intact through chunked insertion, not just that a send happened.
  try { writeFileSync(join(stateDir, '.mock-last-prompt'), state.prompt); } catch {}
  try { writeFileSync(join(stateDir, '.mock-sends'), String(state.sends)); } catch {}
}

function setMode(state, model, reasoning) {
  if (state.model === model && state.reasoning === reasoning) return;
  state.model = model;
  state.reasoning = reasoning;
  if (!Array.isArray(state.modeHistory)) state.modeHistory = [];
  state.modeHistory.push({ at: Date.now(), model, reasoning });
}

function onClick(node, state) {
  const role = (node.meta && node.meta.role) || '';
  if (role === 'mode') {
    if (!sc.modeLocked) state.menu = 'models';
    return;
  }
  if (role === 'model-option') {
    // `4 카본` is locked on a Pro account: the row is in the picker but pressing
    // it selects nothing (measured 2026-12-02, 자물쇠).
    if (Array.isArray(sc.lockedModels) && sc.lockedModels.includes(node.meta.model)) { state.menu = sc.ui === 'v2' ? null : 'models'; return; }
    if (sc.modeStuck) { state.menu = null; return; }
    setMode(state, node.meta.model || firstLine(node.meta.text), state.reasoning);
    // The current UI closes the picker as soon as a model is chosen.
    state.menu = sc.ui === 'v2' ? null : (sc.noReasoningMenu ? null : 'reasoning');
    return;
  }
  if (role === 'reasoning-option') {
    if (sc.reasoningStuck) { state.menu = null; return; }
    setMode(state, state.model, node.meta.level || firstLine(node.meta.text));
    state.menu = null;
    return;
  }
  if (role === 'level-entry') { state.menu = 'reasoning'; return; }
  if (role === 'send') { sendPrompt(state); return; }
  if (role === 'newchat') {
    state.turns = 0;
    state.turnAnswers = [];
    state.prompt = '';
    state.menu = null;
    state.currentId = '';
    state.url = 'https://gemini.google.com/app';
    saveChats(state);
    return;
  }
  // --- conversation cleanup: the row menu, its 삭제 item, the confirm dialog ---
  if (role === 'chat-menu') {
    state.chatMenu = node.meta.id;
    return;
  }
  if (role === 'chat-delete') {
    state.chatMenu = '';
    state.confirmDelete = node.meta.id;
    return;
  }
  if (role === 'dialog-cancel') {
    state.confirmDelete = '';
    return;
  }
  if (role === 'dialog-delete') {
    // `deleteFails`: the app accepts the click and does nothing — the shape the
    // cleanup must report as `cleanup_failed` without touching the answer.
    if (sc.deleteFails) return;
    const id = state.confirmDelete || node.meta.id;
    state.confirmDelete = '';
    state.conversations = state.conversations.filter((c) => c.id !== id);
    state.deletions.push(id);
    if (state.currentId === id) {
      state.currentId = '';
      state.turns = 0;
      state.turnAnswers = [];
      state.url = 'https://gemini.google.com/app';
    }
    saveChats(state);
    return;
  }
  if (role === 'stop') {
    // The app's own stop gesture: whatever it was painting as "generating",
    // pressing it returns the composer to idle (that is what the adapter uses
    // to clear a fake stop state before a re-send).
    state.generatingUntil = 0;
    return;
  }
}

function appendSpec(parent, spec) {
  if (!spec) return;
  if (spec.t === '#text') { append(parent, textNode(spec.v)); return; }
  const node = el(spec.t, spec.a || {});
  for (const c of spec.c || []) appendSpec(node, c);
  append(parent, node);
}

function buildBody(state) {
  const body = el('body');

  if (state.modeVisible && sc.ui === 'v2') {
    // `pillLagMs`: what the pill paints is a moment behind the state (`shown`).
    let shown = { model: state.model, reasoning: state.reasoning };
    const lag = Number(sc.pillLagMs);
    if (lag > 0 && Array.isArray(state.modeHistory) && state.modeHistory.length) {
      const cut = Date.now() - lag;
      let hit = state.modeHistory[0];
      for (const h of state.modeHistory) if (h.at <= cut) hit = h;
      shown = hit;
    }
    const disp = String(shown.model || '').replace(/^\s*\d+(?:\.\d+)?\s*/, '') || shown.model;
    // 22차(2026-12-02), live: the pill paints the level only when it is not
    // 낮음 — `Neon 높음` / `Hydrogen 높음`, but plain `Neon` / `Hydrogen` at 낮음.
    // The 21차 mock special-cased Hydrogen; the real rule is the 음 omission
    // for every model, and that is what used to be misread as
    // `reasoning_unknown`.
    const lvl = shown.reasoning && shown.reasoning !== '낮음' ? ' ' + shown.reasoning : '';
    const btn = el(
      'button',
      { 'aria-label': `모드 선택 도구 열기, 현재 ${disp}${lvl} 모드 사용 중`, title: 'mode' },
      [textNode(disp + (lvl ? '\n' + shown.reasoning : ''))],
      { role: 'mode' }
    );
    append(body, el('bard-mode-switcher', {}, [el('div', { class: 'pill-ui-logo-container' }, [btn])]));
  } else if (state.modeVisible) {
    const btn = el(
      'button',
      { 'aria-label': `현재 ${state.model} ${state.reasoning} 모드 사용 중`, title: `${state.model} ${state.reasoning}` },
      [textNode(state.model + '\n' + state.reasoning)],
      { role: 'mode' }
    );
    append(body, el('bard-mode-switcher', {}, [btn]));
  }

  if (state.editorVisible) {
    const editor = el(
      'div',
      { class: 'ql-editor', contenteditable: 'true', role: 'textbox', 'aria-label': '메시지 입력' },
      state.editor ? [textNode(state.editor)] : [],
      { role: 'editor', onFocus: (n) => { state.focusEditor = true; state.selectionAll = false; } }
    );
    append(body, el('rich-textarea', {}, [editor]));
    append(body, el('button', { class: 'send-button', 'aria-label': '메시지 보내기' }, [textNode('보내기')], { role: 'send' }));
  } else if (sc.auth === 'signedout' || sc.auth === 'login') {
    append(body, el('a', { href: 'https://accounts.google.com/ServiceLogin?continue=https://gemini.google.com/app' }, [textNode('로그인')]));
    append(body, el('p', {}, [textNode('로그인이 필요합니다')]));
  }

  if (Date.now() < state.generatingUntil) {
    append(body, el('button', { 'aria-label': '응답 생성 중지' }, [textNode('중지')], { role: 'stop' }));
  }

  for (let i = 0; i < state.turns; i++) {
    const content = el('message-content', { class: 'model-response-text markdown' });
    // `answers` (20th loop) lets a scenario answer differently per send — the
    // shape a real failure has: the first send is met with the app's error card
    // and a later turn (after a new chat) is a normal answer.
    const perSend = Array.isArray(sc.answers) && sc.answers.length ? sc.answers : null;
    const turnSend = Array.isArray(state.turnAnswers) && state.turnAnswers[i] ? state.turnAnswers[i] : Math.max(1, state.sends);
    const spec = perSend ? perSend[Math.min(turnSend - 1, perSend.length - 1)] : null;
    appendSpec(content, spec || sc.answer || DEFAULT_ANSWER);
    if (i === state.turns - 1 && Date.now() < state.generatingUntil) {
      append(content, el('p', {}, [textNode('▍')]));
    }
    append(body, el('model-response', {}, [content]));
  }

  // The sidebar's 새 채팅 anchor. Always present in the signed-in app; the
  // gateway's recovery opens a new conversation through it (20th loop).
  if (state.editorVisible) {
    append(body, el('a', { class: 'side-nav-sparkle-button', 'aria-label': '새 채팅' }, [textNode('새 채팅')], { role: 'newchat' }));
  }

  // The sidebar's conversation list. Rows carry the identity the cleanup uses —
  // `a[href="/app/<id>"]` — and their own ⋯ button, exactly like the real app.
  if (state.conversations.length) {
    const list = el('conversations-list', {});
    for (const c of state.conversations) {
      const row = el('li', { class: 'conversation' });
      append(row, el('a', { class: 'conversation-link', href: '/app/' + c.id }, [textNode(c.title)], { role: 'chat-row', id: c.id }));
      if (!sc.deleteNoMenuButton) {
        // A fixed label, not "<title> 옵션 더보기": the real app embeds the
        // conversation title here, and a title carrying "중지" then matches the
        // adapter's stop selector (`button[aria-label*="중지"]`) and looks like a
        // generation that never ends. That collision is a real, separate finding
        // (reported 2026-12-02); the mock keeps the stop signal unambiguous so
        // this suite tests cleanup, not unrelated selector drift.
        append(row, el('button', { 'aria-label': '대화 옵션 더보기' }, [textNode('⋮')], { role: 'chat-menu', id: c.id }));
      }
      append(list, row);
    }
    append(body, el('side-nav', {}, [list]));
  }

  // The row menu (⋯ → 이름 바꾸기 / 고정 / 삭제 / 공유).
  if (state.chatMenu) {
    const menu = el('div', { role: 'menu', class: 'cdk-overlay-pane' });
    for (const label of ['이름 바꾸기', '고정']) {
      append(menu, el('div', { role: 'menuitem' }, [textNode(label)], { role: 'chat-menu-item' }));
    }
    if (!sc.deleteEmptyMenu) {
      append(menu, el('div', { role: 'menuitem' }, [textNode('삭제')], { role: 'chat-delete', id: state.chatMenu }));
    }
    append(menu, el('div', { role: 'menuitem' }, [textNode('공유')], { role: 'chat-menu-item' }));
    append(body, menu);
  }

  // The confirm dialog the 삭제 item opens.
  if (state.confirmDelete) {
    const dlg = el('mat-dialog-container', { role: 'dialog', 'aria-modal': 'true' }, [
      el('h2', {}, [textNode('대화를 삭제하시겠습니까?')]),
      el('button', {}, [textNode('취소')], { role: 'dialog-cancel' }),
      el('button', {}, [textNode('삭제')], { role: 'dialog-delete', id: state.confirmDelete }),
    ]);
    append(body, el('div', { class: 'cdk-overlay-container' }, [dlg]));
  }

  if (state.menu === 'models' && sc.ui === 'v2') {
    const menu = el('gem-menu', { role: 'menu' });
    for (const m of sc.modelsV2 || V2_MODELS) {
      const on = !sc.menuNoSelection && m.model && m.model === state.model;
      append(menu, el('gem-menu-item', { role: 'menuitemradio', class: on ? 'selected' : '' }, [textNode(m.text)], { role: 'model-option', text: m.text, model: m.model }));
    }
    append(menu, el('gem-menu-item', { role: 'menuitem' }, [textNode('사고 수준')], { role: 'level-entry' }));
    // Closed submenu rows stay in the DOM in this UI, painted as one line and
    // carrying the current pick — they must never be clicked.
    const sub = el('gem-menu', {});
    for (const lv of sc.levelsV2 || V2_LEVELS) {
      const on = !sc.menuNoSelection && lv.level === state.reasoning;
      append(sub, el('gem-menu-item', { role: 'menuitemradio', class: on ? 'selected' : '', hidden: '' }, [textNode(' ' + lv.text.replace(/\n/g, ' '))], { role: 'reasoning-option', text: lv.text, level: lv.level }));
    }
    append(menu, sub);
    append(body, el('div', { class: 'popover-menu' }, [el('div', { class: 'cdk-overlay-pane' }, [menu])]));
  } else if (state.menu === 'reasoning' && sc.ui === 'v2') {
    const menu = el('gem-menu', { role: 'menu' });
    for (const lv of sc.levelsV2 || V2_LEVELS) {
      const on = lv.level === state.reasoning;
      append(menu, el('gem-menu-item', { role: 'menuitemradio', class: on ? 'selected' : '' }, [textNode(lv.text)], { role: 'reasoning-option', text: lv.text, level: lv.level }));
    }
    append(body, el('div', { class: 'submenu-container' }, [el('div', { class: 'cdk-overlay-pane' }, [menu])]));
  } else if (state.menu === 'models') {
    const menu = el('div', { role: 'menu' });
    for (const m of sc.models || DEFAULT_MODELS) {
      append(menu, el('button', { role: 'menuitemradio' }, [textNode(m)], { role: 'model-option', text: m }));
    }
    append(body, el('cdk-overlay-container', {}, [menu]));
  } else if (state.menu === 'reasoning') {
    const menu = el('div', { role: 'menu' });
    for (const lv of sc.levels || DEFAULT_LEVELS) {
      append(menu, el('button', { role: 'menuitemradio' }, [textNode(lv)], { role: 'reasoning-option', text: lv }));
    }
    append(body, el('cdk-overlay-container', {}, [menu]));
  }

  return body;
}

// A real DOM keeps an attribute set by a page script until something removes
// it; this fake rebuilds its document on every access, so the adapter's
// "tag the element, click that tag" step would lose its target. Recording the
// tag by structural path and re-applying it on rebuild keeps the same
// observable behaviour (and keeps the tag-then-click contract honest).
function decorate(body, state) {
  const map = new Map();
  const walk = (node, path) => {
    node.childNodes.forEach((c, i) => {
      if (c.nodeType !== 1) return;
      const p = path + '/' + i;
      map.set(p, c);
      walk(c, p);
    });
  };
  walk(body, '');
  for (const [p, node] of map) {
    // A page script clicks with `element.click()`, which the real DOM routes to
    // the app's own handler — so the fake element must have one too (2026-12-02:
    // the chat-cleanup page functions click in-page, because a coordinate click
    // on the row's ⋯ does not open the real menu).
    if (node.meta && !node.meta.onClick) node.meta = { ...node.meta, onClick: (n) => onClick(n, state) };
    const origSet = node.setAttribute.bind(node);
    const origRemove = node.removeAttribute.bind(node);
    node.setAttribute = (n, v) => {
      origSet(n, v);
      if (String(n).indexOf('data-ai-gw') === 0) state.picks.add(p);
    };
    node.removeAttribute = (n) => {
      origRemove(n);
      if (String(n).indexOf('data-ai-gw') === 0) state.picks.delete(p);
    };
  }
  for (const p of state.picks) {
    const node = map.get(p);
    if (node) node._attrs['data-ai-gw-pick'] = '1';
  }
  return body;
}

class FakePage {
  constructor(state, label) {
    this.state = state;
    this.label = label;
    // Scenario knob: a daemon page that does not offer these calls at all
    // (P6's fallback path asks `typeof __page.cdp`).
    for (const m of sc.hidePageMethods || []) this[m] = undefined;
  }
  // The daemon's own CDP passthrough; Network.enable turns the fake tab's
  // network recording on, like the real domain on a real session.
  async cdp(method) {
    if (method === 'Network.enable') this.state.netEnabled = true;
    return {};
  }
  // Network events since the last drain, in CDP's shape.
  async events() {
    const out = this.state.netEvents || [];
    this.state.netEvents = [];
    return out;
  }
  doc() {
    return makeDocument(decorate(buildBody(this.state), this.state), { url: this.state.url, title: 'Gemini' });
  }
  async goto(url) {
    // A signed-out profile is redirected by Google, not by us.
    if (sc.auth === 'login') {
      this.state.url = 'https://accounts.google.com/signin/v2/identifier?continue=https%3A%2F%2Fgemini.google.com%2Fapp';
    } else if (sc.gotoUrl) {
      this.state.url = sc.gotoUrl;
    } else {
      this.state.url = String(url);
    }
    this.state.menu = null;
    return { url: this.state.url };
  }
  async evaluate(fnOrExpr, arg) {
    const doc = this.doc();
    const state = this.state;
    const win = {
      getSelection() {
        return {
          removeAllRanges() { state.selectionAll = false; },
          addRange() { state.selectionAll = true; },
        };
      },
    };
    const sandbox = {
      document: doc,
      location: doc.location,
      window: win,
      navigator: { userAgent: 'ai-gw-mock' },
      console: { log() {}, warn() {}, error() {}, info() {} },
      JSON, Math, Date, String, Number, Boolean, Array, Object, RegExp, Promise,
      setTimeout, clearTimeout, parseInt, parseFloat, Error, encodeURIComponent, decodeURIComponent,
    };
    let expr;
    if (typeof fnOrExpr === 'function') expr = `(${fnOrExpr.toString()})(${arg === undefined ? '' : JSON.stringify(arg)})`;
    else expr = String(fnOrExpr);
    return vm.runInNewContext(expr, sandbox, { timeout: 10000 });
  }
  async click(ref) {
    const doc = this.doc();
    const els = selectAll(doc.body, ref);
    if (!els.length) throw new Error('element_not_found: ' + ref);
    const node = els[0];
    onClick(node, this.state);
    return { clicked: ref, ack: 'ok' };
  }
  async focus(ref) {
    const doc = this.doc();
    const els = selectAll(doc.body, ref);
    if (!els.length) throw new Error('element_not_found: ' + ref);
    els[0].focus();
    return { focused: ref };
  }
  async type(ref, text, opts = {}) {
    await this.focus(ref);
    if (opts && opts.clear) this.state.editor = '';
    this.state.editor += String(text);
    return { chars: String(text).length };
  }
  async typeText(text) {
    if (!this.state.focusEditor) throw new Error('typeText: nothing focused');
    this.state.editor += String(text);
    return { chars: String(text).length };
  }
  async press(key) {
    if (key === 'Escape') { this.state.menu = null; return { pressed: key }; }
    if (key === 'Backspace') {
      if (this.state.selectionAll) this.state.editor = '';
      return { pressed: key };
    }
    return { pressed: key };
  }
  async docState() { return { url: this.state.url, loaderId: 'mock-' + this.state.turns }; }
  async snapshot() { return ''; }
  async close() {}
}

// Shift+Enter is a line break (modifiers 8), plain Enter sends — same rule the
// adapter relies on for its line-by-line fallback.
const origPress = FakePage.prototype.press;
FakePage.prototype.press = async function press(key, modifiers) {
  if (key === 'Enter') {
    if (Number(modifiers) === 8) { this.state.editor += '\n'; return { pressed: key, shift: 1 }; }
    if (String(this.state.editor || '').trim()) { sendPrompt(this.state); return { pressed: key, sent: 1 }; }
    return { pressed: key };
  }
  return origPress.call(this, key, modifiers);
};

const pages = new Map();
function getPage(label) {
  const key = String(label || 'main');
  if (!pages.has(key)) pages.set(key, newPageState());
  return pages.get(key);
}

// Spaces are keyed by name, like the real daemon: a probe asking for its own
// space name must not see (or finish) another run's pages.
const spaces = new Map();
function taskSpace(name) {
  const key = String(name);
  if (!spaces.has(key)) spaces.set(key, makeSpace(key));
  return spaces.get(key);
}

function makeSpace(name) {
  const own = new Map(); // label -> FakePage for this space
  const space = {
    id: spaces.size + 1,
    name,
    async acquirePage(label) {
      const key = String(label || 'main');
      if (!own.has(key)) own.set(key, new FakePage(getPage(key), key));
      return own.get(key);
    },
    async newPage(label) { return this.acquirePage(label); },
    async pages() { return [...own.values()]; },
    async finish({ keep = [] } = {}) {
      const keepLabels = new Set((keep || []).map((p) => (p && p.label) || p));
      for (const label of [...own.keys()]) {
        if (!keepLabels.has(label)) { own.delete(label); pages.delete(label); }
      }
      return {};
    },
  };
  // Scenario knob: pretend the daemon is a different generation and does not
  // offer these calls (e.g. hideSpaceMethods: ['acquirePage']).
  for (const m of sc.hideSpaceMethods || []) delete space[m];
  Object.defineProperty(space, '__pages', { value: own, enumerable: false });
  return space;
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

const server = createServer((sock) => {
  let buf = '';
  let handled = false;
  sock.on('data', async (chunk) => {
    buf += chunk.toString('utf8');
    const nl = buf.indexOf('\n');
    if (nl < 0 || handled) return;
    handled = true;
    let msg;
    try { msg = JSON.parse(buf.slice(0, nl)); } catch { sock.end(); return; }
    const emit = (type, text) => { try { sock.write(JSON.stringify({ type, text }) + '\n'); } catch {} };
    const done = (code) => { try { sock.write(JSON.stringify({ type: 'done', code }) + '\n'); sock.end(); } catch {} };

    if (msg.type === 'run') {
      const con = {
        log: (...a) => emit('out', a.map((x) => String(x)).join(' ') + '\n'),
        info: (...a) => emit('out', a.map((x) => String(x)).join(' ') + '\n'),
        warn: (...a) => emit('err', a.map((x) => String(x)).join(' ') + '\n'),
        error: (...a) => emit('err', a.map((x) => String(x)).join(' ') + '\n'),
      };
      try {
        const fn = new AsyncFunction('taskSpace', 'claimTaskSpace', 'console', msg.script || '');
        await fn(async (n) => taskSpace(n), async (n) => taskSpace(n), con);
        done(0);
      } catch (e) {
        emit('err', 'mock-daemon: ' + String((e && e.stack) || e).slice(0, 2000) + '\n');
        done(1);
      }
    } else if (msg.type === 'status') {
      const out = {
        daemon: 'up', pid: process.pid, chrome: 'up', port: 0, profile: '(mock)',
        spaces: [...spaces.values()].map((s) => ({ id: s.id, name: s.name, pages: s.__pages.size })),
      };
      // Scenario knobs that model a daemon reporting its own surface/version.
      if (sc.statusProtocol) out.protocol = sc.statusProtocol;
      if (sc.statusVersion) out.version = sc.statusVersion;
      if (sc.statusMethods) out.methods = sc.statusMethods;
      emit('out', JSON.stringify(out) + '\n');
      done(0);
    } else if (msg.type === 'stop') {
      done(0);
      server.close(() => process.exit(0));
    } else {
      done(1);
    }
  });
  sock.on('error', () => {});
});

try { rmSync(sockPath, { force: true }); } catch {}
server.listen(sockPath, () => {
  process.stdout.write('mock-daemon ready ' + sockPath + '\n');
});
