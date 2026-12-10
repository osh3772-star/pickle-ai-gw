// ai-gw · adapters/gemini-page.mjs
//
// The page-side half of the Gemini adapter. Every function here is serialised
// with Function.prototype.toString() and evaluated inside the page, so each one
// must be self-contained: no imports, no closure over module state, only its
// `arg` and the page globals (document, location, window).
//
// Keeping this surface small is deliberate. The gateway's decisions (is this
// the right mode? did the prompt land? is the answer finished?) live in Node,
// where they are unit-tested; the page only reports facts and performs the
// narrow actions Node asks for ("tag the 3rd menu option", "insert this chunk").

// Facts the adapter needs before every decision. `mode` is text + aria-label,
// because Gemini puts the human label on the button's text and the full
// sentence ("현재 Neon 높음 모드 사용 중") in aria-label, and either can change
// between releases.
export function pageProbe(arg) {
  const cfg = arg || {};
  const pick = (sels) => {
    const list = sels || [];
    for (let i = 0; i < list.length; i++) {
      let e = null;
      try { e = document.querySelector(list[i]); } catch (err) { e = null; }
      if (e) return e;
    }
    return null;
  };
  const all = (sels) => {
    const out = [];
    const seen = [];
    const list = sels || [];
    for (let i = 0; i < list.length; i++) {
      let els = null;
      try { els = document.querySelectorAll(list[i]); } catch (err) { els = null; }
      if (!els) continue;
      for (let k = 0; k < els.length; k++) {
        const e = els[k];
        if (seen.indexOf(e) >= 0) continue;
        seen.push(e);
        out.push(e);
      }
    }
    return out;
  };
  const txt = (e) => {
    if (!e) return '';
    let v = '';
    if (e.innerText != null && e.innerText !== undefined && String(e.innerText).length) v = e.innerText;
    else if (e.textContent != null) v = e.textContent;
    else if (e.value != null) v = e.value;
    return String(v || '').replace(/\r/g, '').trim();
  };
  const attr = (e, n) => (e && e.getAttribute ? (e.getAttribute(n) || '') : '');
  // Is this row actually on screen? The 2026-11 UI keeps the 사고 수준 rows in
  // the DOM while its submenu is closed; clicking one of those lands nowhere,
  // so "exists" and "can be clicked" must be reported separately.
  const visible = (e) => {
    if (!e || typeof e.getBoundingClientRect !== 'function') return true;
    try {
      const cs = (typeof window !== 'undefined' && window.getComputedStyle) ? window.getComputedStyle(e) : null;
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
      const r = e.getBoundingClientRect();
      return !(r && (r.width === 0 || r.height === 0));
    } catch (err) { return true; }
  };
  const chosen = (e) =>
    /(^|\s)selected(\s|$)/.test(attr(e, 'class')) ||
    attr(e, 'aria-checked') === 'true' ||
    attr(e, 'aria-selected') === 'true';

  // The mode button a person actually sees.
  //
  // 26차(2026-12-10): `pick` takes the first match in document order, and while
  // the picker is open the switcher can hold more than one button (a row's own
  // button, a copy inside the closing popover). Document order is not painting
  // order, and a stale copy is one way a readback names the wrong mode — so a
  // visible match wins, and a match that is not visible is only the fallback
  // (a pill that is really missing must still be reported by its own name).
  const pickShown = (sels) => {
    let first = null;
    const list = sels || [];
    for (let i = 0; i < list.length; i++) {
      let e = null;
      try { e = document.querySelector(list[i]); } catch (err) { e = null; }
      if (!e) continue;
      if (visible(e)) return e;
      if (!first) first = e;
    }
    return first;
  };

  const btn = pickShown(cfg.modeButton);
  const editor = pick(cfg.editor);
  const sendEl = pick(cfg.send);
  const stopEl = pick(cfg.stop);

  // Turn count: use the first selector family that matches, not the union —
  // `model-response` and its inner `.model-response-text` both match a single
  // answer, and a union would count that answer twice and make deltas lie.
  let turnEls = [];
  const turnSels = cfg.turns || [];
  for (let i = 0; i < turnSels.length; i++) {
    let l = null;
    try { l = document.querySelectorAll(turnSels[i]); } catch (err) { l = null; }
    if (l && l.length) { turnEls = Array.prototype.slice.call(l); break; }
  }
  const lastTurn = turnEls.length ? turnEls[turnEls.length - 1] : null;

  let editorText = '';
  if (editor) {
    const tag = String(editor.tagName || '').toLowerCase();
    if (tag === 'textarea' || tag === 'input') editorText = String(editor.value == null ? '' : editor.value);
    else editorText = String((editor.innerText != null ? editor.innerText : editor.textContent) || '');
  }

  const optEls = all(cfg.optionSelectors);
  const options = [];
  for (let i = 0; i < optEls.length; i++) {
    options.push({
      i: i,
      text: txt(optEls[i]),
      role: attr(optEls[i], 'role'),
      cls: attr(optEls[i], 'class'),
      vis: visible(optEls[i]),
      sel: chosen(optEls[i]),
    });
  }

  const bodyEl = document.body;
  const btnParentEl = btn ? (btn.parentElement || btn.parentNode) : null;
  const btnParent = btnParentEl ? txt(btnParentEl) : '';
  const count = (s) => { try { return document.querySelectorAll(s).length; } catch (err) { return -1; } };
  // What sits on top of the mode pill's own centre? A consent/ToS banner over
  // the composer is not a selector problem, and saying which element covers it
  // is what tells the operator to dismiss it instead of hunting for a selector.
  const blocker = (() => {
    if (!btn || typeof btn.getBoundingClientRect !== 'function' || typeof document.elementFromPoint !== 'function') return '';
    try {
      const r = btn.getBoundingClientRect();
      const el = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      if (!el || el === btn || (btn.contains && btn.contains(el))) return '';
      const chain = [];
      let c = el;
      for (let i = 0; i < 4 && c; i++) {
        chain.push(String(c.tagName || '').toLowerCase() + (c.className ? '.' + String(c.className).split(' ')[0] : ''));
        c = c.parentElement;
      }
      return chain.join(' < ');
    } catch (err) { return ''; }
  })();
  return {
    url: String(location.href || ''),
    title: String(document.title || ''),
    visibility: (typeof document.visibilityState === 'string' ? document.visibilityState : ''),
    responses: count('model-response'),
    markdown: count('.markdown'),
    switchers: count('bard-mode-switcher'),
    blocker,
    vw: (typeof innerWidth === 'number' ? innerWidth : -1),
    vh: (typeof innerHeight === 'number' ? innerHeight : -1),
    trailing: (() => {
      try {
        const t = document.querySelector('.trailing-actions-wrapper');
        return t ? String(t.outerHTML || '').replace(/\s+/g, ' ').slice(0, 500) : '';
      } catch (err) { return ''; }
    })(),
    bodyLen: bodyEl ? String(bodyEl.innerText || '').length : 0,
    mode: btn ? { text: txt(btn), aria: attr(btn, 'aria-label'), title: attr(btn, 'title'), vis: visible(btn), container: btnParent.slice(0, 160) } : null,
    editor: editor ? { present: true, text: editorText } : null,
    send: !!sendEl,
    sendLabel: sendEl ? (txt(sendEl) || attr(sendEl, 'aria-label')) : '',
    stop: !!stopEl,
    turns: turnEls.length,
    lastText: lastTurn ? txt(lastTurn) : '',
    signIn: !!pick(cfg.signIn),
    options,
    bodyText: bodyEl ? txt(bodyEl).slice(0, 400) : '',
  };
}

// Page-side twin of lib/gemini-mode.mjs parseReasoningOption. A page function
// is serialised with Function.prototype.toString(), so it cannot close over the
// module's token table — the table has to live inside it.
export function pageReasoningLevel(text) {
  const LEVELS = {
    high: ['높음', '높게', '깊게', 'high'],
    standard: ['보통', '기본', '중간', 'standard'],
    low: ['낮음', '최소', '빠르게', 'low'],
    auto: ['자동', '동적', 'auto'],
  };
  const lines = String(text == null ? '' : text).split('\n').map((s) => s.trim()).filter(Boolean);
  if (!lines.length) return '';
  const stripped = lines[0].replace(
    /^(사고\s*수준|thinking\s*level|reasoning(?:\s*level)?)\s*[:·=‑-]?\s*/i,
    ''
  ).trim();
  if (!stripped) return '';
  const label = stripped.split(/[:·(—–]/)[0].trim().toLowerCase();
  if (!label) return '';
  const keys = Object.keys(LEVELS);
  for (let i = 0; i < keys.length; i++) {
    const toks = LEVELS[keys[i]];
    for (let k = 0; k < toks.length; k++) if (toks[k] === label) return keys[i];
  }
  return '';
}

// Page-side twin of lib/gemini-mode.mjs isModelOption (same reason as
// pageReasoningLevel: no closure over module scope).
export function pageIsModelOption(text, model) {
  const WORDS = 'neon|네온|flash|pro(?:\\s*exp)?|ultra|hydrogen';
  const canon = (w) => {
    const v = String(w || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (v === '네온') return 'neon';
    if (v.indexOf('pro') === 0) return 'pro';
    return v;
  };
  const flat = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  let version = null;
  let name = null;
  const m1 = flat.match(new RegExp('(\\d+(?:\\.\\d+)?)\\s*[-_. ]?\\s*(' + WORDS + ')', 'i'));
  const m2 = flat.match(new RegExp('(' + WORDS + ')\\s*(\\d+(?:\\.\\d+)?)', 'i'));
  const m3 = flat.match(new RegExp('(' + WORDS + ')', 'i'));
  if (m1) { version = m1[1]; name = canon(m1[2]); }
  else if (m2) { version = m2[2]; name = canon(m2[1]); }
  else if (m3) { name = canon(m3[1]); }
  if (!name) return false;
  const sm = String(model == null ? '' : model).match(new RegExp('(\\d+(?:\\.\\d+)?)?\\s*[-_. ]?\\s*(' + WORDS + ')', 'i'));
  if (!sm) return false;
  const wantName = canon(sm[2]);
  const wantVer = sm[1] || null;
  if (name !== wantName) return false;
  if (!wantVer) return true;
  if (!version) return false;
  return String(version).split('.')[0] === String(wantVer).split('.')[0];
}

// Tag the last element matching `arg.selectors` so a real mouse click can be
// sent to it by its own selector. Returns the tag selector.
//
// "Last" alone is not enough in this app: Angular renders responsive duplicates
// (a hidden copy of the composer toolbar next to the visible one), and tagging a
// hidden copy makes the click guard refuse a button that is plainly on screen.
// The last *visible* match wins; when none is visible the last match is kept, so
// a genuinely hidden target still fails loudly at click time.
export function findAndTag(arg) {
  const a = arg || {};
  const sels = a.selectors || [];
  const marker = a.marker || 'data-ai-gw-pick';
  const visible = (e) => {
    if (!e || typeof e.getBoundingClientRect !== 'function') return true;
    try {
      const cs = (typeof window !== 'undefined' && window.getComputedStyle) ? window.getComputedStyle(e) : null;
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
      const r = e.getBoundingClientRect();
      return !(r && (r.width === 0 || r.height === 0));
    } catch (err) { return true; }
  };
  let el = null;
  for (let i = 0; i < sels.length; i++) {
    let l = null;
    try { l = document.querySelectorAll(sels[i]); } catch (e) { l = null; }
    if (!l || !l.length) continue;
    for (let k = l.length - 1; k >= 0; k--) {
      if (visible(l[k])) { el = l[k]; break; }
    }
    if (!el) el = l[l.length - 1];
    break;
  }
  if (!el) return { ok: false, selector: '' };
  if (el.setAttribute) el.setAttribute(marker, '1');
  const t = String((el.innerText != null ? el.innerText : el.textContent) || '').trim();
  return { ok: true, selector: '[' + marker + '="1"]', text: t, role: (el.getAttribute && el.getAttribute('role')) || '' };
}

// Tag the i-th entry of the overlay option enumeration (same order pageProbe
// reports), so Node can choose by text and then click by selector.
export function tagIndexedOption(arg) {
  const a = arg || {};
  const sels = a.selectors || [];
  const marker = a.marker || 'data-ai-gw-pick';
  const index = Number(a.index || 0);
  const out = [];
  const seen = [];
  for (let i = 0; i < sels.length; i++) {
    let els = null;
    try { els = document.querySelectorAll(sels[i]); } catch (e) { els = null; }
    if (!els) continue;
    for (let k = 0; k < els.length; k++) {
      const e = els[k];
      if (seen.indexOf(e) >= 0) continue;
      seen.push(e);
      out.push(e);
    }
  }
  const el = out[index];
  if (!el) return { ok: false, count: out.length };
  if (el.setAttribute) el.setAttribute(marker, '1');
  const t = String((el.innerText != null ? el.innerText : el.textContent) || '').trim();
  return { ok: true, selector: '[' + marker + '="1"]', text: t, role: (el.getAttribute && el.getAttribute('role')) || '', count: out.length };
}

export function clearMarker(arg) {
  const a = arg || {};
  const marker = a.marker || 'data-ai-gw-pick';
  let els = [];
  try { els = document.querySelectorAll('[' + marker + ']'); } catch (e) { els = []; }
  for (let i = 0; i < els.length; i++) {
    try { els[i].removeAttribute(marker); } catch (e) {}
  }
  return { ok: true, cleared: els.length };
}

// Focus the editor and select everything currently in it, so a stray draft is
// replaced instead of appended to.
export function selectEditorContents(arg) {
  const cfg = arg || {};
  const sels = cfg.editor || [];
  let editor = null;
  for (let i = 0; i < sels.length; i++) {
    let l = null;
    try { l = document.querySelectorAll(sels[i]); } catch (e) { l = null; }
    if (l && l.length) { editor = l[l.length - 1]; break; }
  }
  if (!editor) return { ok: false, reason: 'editor_missing' };
  try { editor.focus(); } catch (e) {}
  try {
    const sel = window.getSelection ? window.getSelection() : null;
    if (sel && document.createRange) {
      const r = document.createRange();
      r.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(r);
      return { ok: true, via: 'range' };
    }
  } catch (e) {}
  return { ok: false, reason: 'selection_unavailable' };
}

// ------------------------------------------------------- conversation cleanup
// Page-side half of "delete the conversation this run made". Node decides WHICH
// conversation (the id it watched appear); these functions only find the row for
// that exact id and tag the one control the next step needs.
//
// Why href and not a title: the caller's safety rule is "never delete by guessed
// title", so the anchor's own href (`/app/<id>`) is the only identity used here.
// A row whose href cannot be read is not a candidate, and a menu button is only
// accepted when it belongs to the same row (walking up to the nearest anchor).
//
// Each function carries its own copy of the three small helpers: a page function
// is serialised with Function.prototype.toString(), so it cannot close over
// anything defined here.

// 1. Open the row's ⋯ menu (href = /app/<arg.id>) with a DOM click.
//
// Live 2026-12-02: a coordinate click (the daemon's `page.click` on a tagged
// selector) on this button does NOT open the menu — the button is a Material
// icon button inside a hover row, and the click is acknowledged but Angular
// never runs its handler. `element.click()` in the page does open it (measured:
// overlay 0 → 6608 bytes, items 대화 공유 / 고정 / 이름 변경 / … / 삭제). So the
// gesture here is the page's own click, the same one pageDismissConsent uses.
export function pageOpenChatMenu(arg) {
  const a = arg || {};
  const id = String(a.id || '');
  const sels = a.rowSelectors || [];
  const menuSels = a.menuSelectors || [];
  const up = (e) => (e && (e.parentElement || e.parentNode)) || null;
  const idOf = (h) => {
    const m = String(h == null ? '' : h).match(/\/app\/([A-Za-z0-9_-]+)/);
    return m ? m[1] : '';
  };
  const vis = (e) => {
    if (!e) return false;
    try {
      if (e.hasAttribute && e.hasAttribute('hidden')) return false;
      if (typeof e.getBoundingClientRect !== 'function') return true;
      const r = e.getBoundingClientRect();
      return !(r && (r.width === 0 || r.height === 0));
    } catch (err) { return true; }
  };
  const txt = (e) => String((e && (e.innerText != null ? e.innerText : e.textContent)) || '').replace(/\s+/g, ' ').trim();
  let row = null;
  let rows = 0;
  for (let i = 0; i < sels.length; i++) {
    let l = null;
    try { l = document.querySelectorAll(sels[i]); } catch (err) { l = null; }
    if (!l || !l.length) continue;
    for (let k = 0; k < l.length; k++) {
      const hid = idOf(l[k].getAttribute ? l[k].getAttribute('href') : '');
      if (hid) rows += 1;
      if (!row && hid === id) row = l[k];
    }
  }
  if (!row) return { ok: false, reason: 'row_not_found', id: id, rows: rows, menu_open: 0 };
  // Only a container that holds THIS conversation and no other row can say whose
  // button is whose (li > a + ⋯); a container with two conversations is too high.
  const idsIn = (c) => {
    const out = [];
    for (let i = 0; i < sels.length; i++) {
      let l = null;
      try { l = c.querySelectorAll(sels[i]); } catch (err) { l = null; }
      if (!l) continue;
      for (let k = 0; k < l.length; k++) {
        const v = idOf(l[k].getAttribute ? l[k].getAttribute('href') : '');
        if (v && out.indexOf(v) < 0) out.push(v);
      }
    }
    return out;
  };
  const firstMenuIn = (c) => {
    for (let i = 0; i < menuSels.length; i++) {
      let l = null;
      try { l = c.querySelectorAll(menuSels[i]); } catch (err) { l = null; }
      if (!l || !l.length) continue;
      for (let k = 0; k < l.length; k++) if (vis(l[k])) return l[k];
    }
    return null;
  };
  let target = null;
  let c = row;
  for (let depth = 0; depth < 4 && !target; depth++) {
    c = up(c);
    if (!c || c.nodeType !== 1) break;
    const ids = idsIn(c);
    if (ids.length !== 1 || ids[0] !== id) continue;
    target = firstMenuIn(c);
  }
  if (!target) return { ok: false, reason: 'menu_button_not_found', id: id, rows: rows, row_text: txt(row).slice(0, 80), menu_open: 0 };
  let clicked = false;
  try {
    if (typeof target.click === 'function') { target.click(); clicked = true; }
    else if (typeof MouseEvent === 'function' && target.dispatchEvent) {
      target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      clicked = true;
    }
  } catch (err) {
    return { ok: false, reason: 'menu_click_failed', id: id, error: String((err && err.message) || err).slice(0, 120), menu_open: 0 };
  }
  return { ok: clicked, reason: clicked ? '' : 'menu_click_unavailable', id: id, rows: rows, text: String((target.getAttribute && target.getAttribute('aria-label')) || '').slice(0, 80), row_text: txt(row).slice(0, 80), menu_open: 1 };
}

// 2. Click the menu's own delete item (exact label after trimming). The label
// list is the caller's; live 2026-12-02 the item is a
// `button.mat-mdc-menu-item[role=menuitem]` with the text `삭제`.
export function pageClickChatDeleteItem(arg) {
  const a = arg || {};
  const sels = a.menuSelectors || [];
  const marker = a.marker || '';
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').replace(/[…\.]+$/, '').trim().toLowerCase();
  const labels = (a.labels || []).map((s) => norm(s));
  const vis = (e) => {
    if (!e) return false;
    try {
      if (e.hasAttribute && e.hasAttribute('hidden')) return false;
      if (typeof e.getBoundingClientRect !== 'function') return true;
      const r = e.getBoundingClientRect();
      return !(r && (r.width === 0 || r.height === 0));
    } catch (err) { return true; }
  };
  const txt = (e) => String((e && (e.innerText != null ? e.innerText : e.textContent)) || '');
  // What the popup actually looks like, for the day the menu moves: the overlay
  // and the short labels inside it. Diagnostic only — recorded in the failure.
  const menuShape = () => {
    try {
      const over = document.querySelector('.cdk-overlay-container') || document.querySelector('mat-menu') || document.querySelector('gem-menu') || document.querySelector('[role="menu"]');
      const root = over || document.body;
      const sample = [];
      const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
      for (let i = 0; i < all.length && sample.length < 10; i++) {
        const t = txt(all[i]).replace(/\s+/g, ' ').trim();
        if (!t || t.length > 24) continue;
        if (!/삭제|delete|이름|공유|고정|보관|노트북/i.test(t)) continue;
        const r = all[i].getBoundingClientRect ? all[i].getBoundingClientRect() : { width: 0, height: 0 };
        sample.push({
          tag: String(all[i].tagName || '').toLowerCase(),
          cls: String(all[i].getAttribute ? (all[i].getAttribute('class') || '') : '').slice(0, 60),
          role: String(all[i].getAttribute ? (all[i].getAttribute('role') || '') : ''),
          text: t.slice(0, 24),
          w: Math.round(r.width || 0),
        });
      }
      return {
        overlay: over ? String(over.tagName || '').toLowerCase() + '.' + String((over.getAttribute && over.getAttribute('class')) || '').slice(0, 40) : '',
        menu_sample: sample,
      };
    } catch (err) {
      return { overlay: '', menu_sample: [], shape_error: String((err && err.message) || err).slice(0, 120) };
    }
  };
  const cands = [];
  for (let i = 0; i < sels.length; i++) {
    let l = null;
    try { l = document.querySelectorAll(sels[i]); } catch (err) { l = null; }
    if (!l) continue;
    for (let k = 0; k < l.length; k++) if (l[k] && cands.indexOf(l[k]) < 0) cands.push(l[k]);
  }
  const seen = [];
  let target = null;
  for (let i = 0; i < cands.length; i++) {
    const t = norm(txt(cands[i]));
    seen.push(t.slice(0, 30));
    if (!target && vis(cands[i]) && labels.indexOf(t) >= 0) target = cands[i];
  }
  if (!target) return { ok: false, reason: 'delete_item_not_found', items: seen.slice(0, 12), ...menuShape() };
  try {
    if (typeof target.click === 'function') target.click();
    else if (typeof MouseEvent === 'function' && target.dispatchEvent) target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    else return { ok: false, reason: 'delete_click_unavailable', items: seen.slice(0, 12) };
  } catch (err) {
    return { ok: false, reason: 'delete_click_failed', error: String((err && err.message) || err).slice(0, 120), items: seen.slice(0, 12) };
  }
  if (marker && target.setAttribute) target.setAttribute(marker, '1');
  return { ok: true, clicked: 1, text: norm(txt(target)).slice(0, 40), items: seen.slice(0, 12) };
}

// 3. Click the confirm button inside the delete dialog that the item opened.
// Only a button INSIDE a visible dialog counts. Live 2026-12-02: the dialog's
// buttons are `취소` and `삭제`.
export function pageClickChatConfirm(arg) {
  const a = arg || {};
  const dialogSels = a.dialogSelectors || [];
  const buttonSels = a.buttonSelectors || ['button', '[role="button"]'];
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();
  const labels = (a.labels || []).map((s) => norm(s));
  const vis = (e) => {
    if (!e) return false;
    try {
      if (e.hasAttribute && e.hasAttribute('hidden')) return false;
      if (typeof e.getBoundingClientRect !== 'function') return true;
      const r = e.getBoundingClientRect();
      return !(r && (r.width === 0 || r.height === 0));
    } catch (err) { return true; }
  };
  const txt = (e) => String((e && (e.innerText != null ? e.innerText : e.textContent)) || '').replace(/\s+/g, ' ').trim();
  let dialog = null;
  for (let i = 0; i < dialogSels.length && !dialog; i++) {
    let l = null;
    try { l = document.querySelectorAll(dialogSels[i]); } catch (err) { l = null; }
    if (!l) continue;
    for (let k = 0; k < l.length; k++) if (vis(l[k])) { dialog = l[k]; break; }
  }
  if (!dialog) return { ok: false, reason: 'dialog_not_found' };
  const cands = [];
  for (let i = 0; i < buttonSels.length; i++) {
    let l = null;
    try { l = dialog.querySelectorAll(buttonSels[i]); } catch (err) { l = null; }
    if (!l) continue;
    for (let k = 0; k < l.length; k++) if (l[k] && cands.indexOf(l[k]) < 0) cands.push(l[k]);
  }
  const seen = [];
  let target = null;
  for (let i = 0; i < cands.length; i++) {
    const t = norm(txt(cands[i]));
    seen.push(t.slice(0, 30));
    if (!target && vis(cands[i]) && labels.indexOf(t) >= 0) target = cands[i];
  }
  if (!target) return { ok: false, reason: 'confirm_button_not_found', buttons: seen.slice(0, 8), dialog: txt(dialog).slice(0, 120) };
  try {
    if (typeof target.click === 'function') target.click();
    else if (typeof MouseEvent === 'function' && target.dispatchEvent) target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    else return { ok: false, reason: 'confirm_click_unavailable', buttons: seen.slice(0, 8) };
  } catch (err) {
    return { ok: false, reason: 'confirm_click_failed', error: String((err && err.message) || err).slice(0, 120), buttons: seen.slice(0, 8) };
  }
  return { ok: true, clicked: 1, text: norm(txt(target)).slice(0, 40), buttons: seen.slice(0, 8), dialog: txt(dialog).slice(0, 120) };
}

// 4. Did it go? The row's href must be gone from the sidebar AND the page must
// no longer be sitting on that conversation.
export function pageChatGone(arg) {
  const a = arg || {};
  const id = String(a.id || '');
  const sels = a.rowSelectors || ['a[href^="/app/"]'];
  const idOf = (h) => {
    const m = String(h == null ? '' : h).match(/\/app\/([A-Za-z0-9_-]+)/);
    return m ? m[1] : '';
  };
  let rows = 0;
  for (let i = 0; i < sels.length; i++) {
    let l = null;
    try { l = document.querySelectorAll(sels[i]); } catch (err) { l = null; }
    if (!l) continue;
    for (let k = 0; k < l.length; k++) if (idOf(l[k].getAttribute ? l[k].getAttribute('href') : '') === id) rows += 1;
  }
  const href = String((typeof location !== 'undefined' && location.href) || '');
  const hrefId = idOf(href);
  return { ok: true, gone: rows === 0 && hrefId !== id, rows: rows, href_id: hrefId, url: href };
}


// The consent/notice banner that can cover the composer and the mode pill
// (2026-11-30, measured: section.gem-banner-container < gem-banner <
// condensed-tos-disclaimer, with a [확인] button). It is not a selector problem:
// while it is up, a click on the pill lands on the banner, the mode reads as
// missing, and every run ends F-MODEL/mode_button_missing with `blocker=…`.
//
// The operator asked for exactly one gesture here — press the banner's own
// confirm button and carry on — so this function is narrow on purpose:
//   * it only looks INSIDE a banner element matched by cfg.consent.banners;
//   * it only presses a button whose text (or aria-label) equals one of
//     cfg.consent.accept, after stripping trailing punctuation;
//   * a banner whose buttons are only 취소/닫기/나중에/설정/거부/… is reported as
//     `found=1 clicked=0 reason=no_accept` and left alone — pressing a reject or
//     a settings button would be a different decision than the one given;
//   * it reports what it saw (selector, button labels) either way, so a banner
//     whose wording changed is a one-line diagnosis instead of a mystery.
// Called before the mode is read, and again if the pill turns out to be covered.
export function pageDismissConsent(arg) {
  const cfg = arg || {};
  const consent = cfg.consent || {};
  const bannerSels = consent.banners || [];
  const buttonSels = consent.buttons || ['button', '[role="button"]', 'a[role="button"]'];
  const accept = (consent.accept || []).map((s) => String(s).toLowerCase());
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').replace(/[.．。!！:：>»›·…\-–—]+$/g, '').trim().toLowerCase();
  const txt = (e) => {
    if (!e) return '';
    if (e.innerText != null && String(e.innerText).length) return String(e.innerText).replace(/\s+/g, ' ').trim();
    if (e.textContent != null) return String(e.textContent).replace(/\s+/g, ' ').trim();
    return '';
  };
  const visible = (e) => {
    if (!e || typeof e.getBoundingClientRect !== 'function') return true;
    try {
      const r = e.getBoundingClientRect();
      if (r && (r.width === 0 || r.height === 0)) return false;
    } catch (err) { /* no layout: assume visible */ }
    return true;
  };
  const bannerCount = () => {
    let n = 0;
    for (let i = 0; i < bannerSels.length; i++) {
      try { n = Math.max(n, document.querySelectorAll(bannerSels[i]).length); } catch (err) { /* bad selector */ }
    }
    return n;
  };
  const out = { found: 0, clicked: 0, label: '', selector: '', buttons: [], remaining: 0, reason: '' };
  let banner = null;
  let usedSel = '';
  for (let i = 0; i < bannerSels.length; i++) {
    let list = null;
    try { list = document.querySelectorAll(bannerSels[i]); } catch (err) { list = null; }
    if (!list || !list.length) continue;
    for (let k = 0; k < list.length; k++) {
      if (!visible(list[k])) continue;
      banner = list[k];
      usedSel = bannerSels[i];
      break;
    }
    if (banner) break;
  }
  out.remaining = bannerCount();
  if (!banner) { out.reason = 'absent'; return out; }
  out.found = 1;
  out.selector = usedSel;
  const cands = [];
  for (let i = 0; i < buttonSels.length; i++) {
    let list = null;
    try { list = banner.querySelectorAll(buttonSels[i]); } catch (err) { list = null; }
    if (!list) continue;
    for (let k = 0; k < list.length; k++) {
      if (list[k] && cands.indexOf(list[k]) < 0) cands.push(list[k]);
    }
  }
  let target = null;
  for (let i = 0; i < cands.length; i++) {
    const t = norm(txt(cands[i]));
    const al = norm(cands[i].getAttribute ? cands[i].getAttribute('aria-label') : '');
    out.buttons.push(txt(cands[i]).slice(0, 40));
    if (!target && (accept.indexOf(t) >= 0 || (al && accept.indexOf(al) >= 0))) target = cands[i];
  }
  if (!target) { out.reason = 'no_accept'; return out; }
  out.label = txt(target).slice(0, 40);
  try {
    if (typeof target.click === 'function') target.click();
    else if (typeof MouseEvent === 'function' && target.dispatchEvent) target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    else { out.reason = 'no_click'; return out; }
  } catch (err) {
    out.reason = 'click_threw';
    out.error = String((err && err.message) || err).slice(0, 160);
    return out;
  }
  out.clicked = 1;
  out.reason = 'clicked';
  return out;
}
