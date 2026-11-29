// ai-gw · tests/fake-dom.mjs
//
// A small DOM and CSS-selector engine for tests: enough of the real thing for
// the adapter's page functions to run unchanged (they are serialised with
// Function.prototype.toString(), so they must not need anything beyond
// document/location/window and basic element properties).
//
// It is intentionally NOT a browser. It supports the selector shapes the
// adapter uses — tag, .class, #id, [attr], [attr=v], [attr*=v], [attr^=v],
// [attr$=v], [attr~=v], descendant and child combinators, comma groups, and the
// `i` flag on attribute values — and reports what it cannot parse by matching
// nothing, which makes a typo in a selector visible as a failed assertion.

let idSeq = 0;

export function textNode(v) {
  return { nodeType: 3, nodeValue: String(v == null ? '' : v) };
}

export function el(tag, attrs = {}, children = [], meta = null) {
  const node = {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    _attrs: { ...attrs },
    _id: ++idSeq,
    childNodes: [],
    parentNode: null,
    meta: meta || null,
    _focused: false,
    getAttribute(n) {
      return Object.prototype.hasOwnProperty.call(this._attrs, n) ? String(this._attrs[n]) : null;
    },
    // Enough layout for the page scripts' "is this row actually clickable?"
    // check: a `hidden` attribute or a hidden/gone class means zero size, the
    // way a real closed submenu measures.
    getBoundingClientRect() {
      const hidden =
        Object.prototype.hasOwnProperty.call(this._attrs, 'hidden') ||
        /(^|\s)(hidden|gone)(\s|$)/i.test(String(this._attrs.class || ''));
      const w = hidden ? 0 : 10;
      const h = hidden ? 0 : 10;
      return { x: 0, y: 0, width: w, height: h, top: 0, left: 0, right: w, bottom: h };
    },
    setAttribute(n, v) { this._attrs[n] = String(v); },
    removeAttribute(n) { delete this._attrs[n]; },
    hasAttribute(n) { return Object.prototype.hasOwnProperty.call(this._attrs, n); },
    // Scoped queries, the way a real element has them: a page function that
    // looks INSIDE a banner (adapters/gemini-page.mjs `pageDismissConsent`)
    // must not need a different shape here than in the browser. selectAll is
    // hoisted, so defining these on the node is safe.
    querySelector(sel) { const l = selectAll(this, sel); return l.length ? l[0] : null; },
    querySelectorAll(sel) { return selectAll(this, sel); },
    focus() {
      this._focused = true;
      if (this.meta && typeof this.meta.onFocus === 'function') this.meta.onFocus(this);
    },
    click() {
      if (this.meta && typeof this.meta.onClick === 'function') this.meta.onClick(this);
    },
  };
  Object.defineProperty(node, 'textContent', {
    get() {
      return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
    },
  });
  Object.defineProperty(node, 'innerText', {
    get() { return this.textContent; },
  });
  Object.defineProperty(node, 'className', {
    get() { return this._attrs.class || ''; },
  });
  for (const c of children) append(node, c);
  return node;
}

export function append(parent, child) {
  child.parentNode = parent;
  parent.childNodes.push(child);
  return child;
}

export function replaceChildren(node, children) {
  node.childNodes = [];
  for (const c of children) append(node, c);
  return node;
}

// ------------------------------------------------------------------ selectors
function splitTop(sel, sep) {
  const out = [];
  let depth = 0;
  let quote = null;
  let cur = '';
  for (const ch of String(sel)) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '[') depth++;
    if (ch === ']') depth--;
    if (ch === sep && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

export function parseCompound(s) {
  const out = { tag: null, classes: [], id: null, attrs: [] };
  let i = 0;
  const m = String(s).match(/^(\*|[A-Za-z][\w-]*)/);
  if (m) {
    out.tag = m[1] === '*' ? null : m[1].toLowerCase();
    i = m[1].length;
  }
  while (i < s.length) {
    const ch = s[i];
    if (ch === '.' || ch === '#') {
      const mm = s.slice(i + 1).match(/^[\w-]+/);
      if (!mm) { i++; continue; }
      if (ch === '.') out.classes.push(mm[0]);
      else out.id = mm[0];
      i += 1 + mm[0].length;
      continue;
    }
    if (ch === '[') {
      const end = s.indexOf(']', i);
      if (end < 0) break;
      const body = s.slice(i + 1, end).trim();
      const am = body.match(/^([\w:-]+)\s*(?:([*^$~|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?\s*(i)?$/);
      if (am) {
        out.attrs.push({
          name: am[1],
          op: am[2] || '',
          val: am[3] !== undefined ? am[3] : (am[4] !== undefined ? am[4] : (am[5] !== undefined ? am[5] : '')),
          ci: !!am[6],
        });
      }
      i = end + 1;
      continue;
    }
    i++;
  }
  return out;
}

export function parseSelector(sel) {
  const steps = [];
  let comb = ' ';
  let cur = '';
  let depth = 0;
  let quote = null;
  const push = (next) => {
    if (cur.trim()) {
      steps.push({ comp: parseCompound(cur.trim()), comb: steps.length ? comb : null });
      cur = '';
    }
    comb = next;
  };
  const s = String(sel);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '[') depth++;
    if (ch === ']') depth--;
    if (depth === 0) {
      if (ch === '>') { push('>'); continue; }
      if (/\s/.test(ch)) {
        let j = i;
        while (j < s.length && /\s/.test(s[j])) j++;
        if (s[j] === '>') { push('>'); i = j; }
        else { push(' '); }
        continue;
      }
    }
    cur += ch;
  }
  push(' ');
  return steps;
}

function matchesCompound(node, comp) {
  if (!node || node.nodeType !== 1) return false;
  if (comp.tag && String(node.tagName).toLowerCase() !== comp.tag) return false;
  if (comp.id && node.getAttribute('id') !== comp.id) return false;
  if (comp.classes.length) {
    const cls = String(node.getAttribute('class') || '').split(/\s+/);
    for (const c of comp.classes) if (cls.indexOf(c) < 0) return false;
  }
  for (const a of comp.attrs) {
    const raw = node.getAttribute(a.name);
    if (raw === null) return false;
    const v = a.ci ? String(raw).toLowerCase() : String(raw);
    const want = a.ci ? String(a.val).toLowerCase() : String(a.val);
    switch (a.op) {
      case '': break;
      case '=': if (v !== want) return false; break;
      case '*=': if (v.indexOf(want) < 0) return false; break;
      case '^=': if (v.indexOf(want) !== 0) return false; break;
      case '$=': if (v.length < want.length || v.slice(v.length - want.length) !== want) return false; break;
      case '~=': if (v.split(/\s+/).indexOf(want) < 0) return false; break;
      default: return false;
    }
  }
  return true;
}

function matchFrom(node, root, steps, idx) {
  if (!matchesCompound(node, steps[idx].comp)) return false;
  if (idx === 0) return true;
  const comb = steps[idx].comb || ' ';
  let p = node.parentNode;
  if (comb === '>') {
    return !!(p && p !== root && p.nodeType === 1 && matchFrom(p, root, steps, idx - 1));
  }
  while (p && p !== root) {
    if (p.nodeType === 1 && matchFrom(p, root, steps, idx - 1)) return true;
    p = p.parentNode;
  }
  return false;
}

export function selectAll(root, selector) {
  const groups = splitTop(selector, ',').map(parseSelector).filter((g) => g.length);
  if (!groups.length) return [];
  const found = [];
  const walk = (node) => {
    for (const c of node.childNodes || []) {
      if (c.nodeType !== 1) continue;
      for (const g of groups) {
        if (matchFrom(c, root, g, g.length - 1)) { found.push(c); break; }
      }
      walk(c);
    }
  };
  walk(root);
  return found;
}

export function makeDocument(body, opts = {}) {
  const doc = {
    nodeType: 9,
    body,
    documentElement: body,
    title: opts.title || '',
    location: { href: opts.url || 'about:blank' },
    querySelector(sel) {
      const l = selectAll(body, sel);
      return l.length ? l[0] : null;
    },
    querySelectorAll(sel) { return selectAll(body, sel); },
    createRange() { return { selectNodeContents() {} }; },
    createElement(tag) { return el(tag); },
    getElementById(id) {
      const l = selectAll(body, '#' + id);
      return l.length ? l[0] : null;
    },
  };
  return doc;
}

export function makeWindow() {
  return {
    getSelection() {
      return { removeAllRanges() {}, addRange() {} };
    },
  };
}

export function specToEl(spec) {
  if (!spec) return null;
  if (spec.t === '#text') return textNode(spec.v);
  const meta = spec.meta || null;
  const node = el(spec.t, spec.a || {}, [], meta);
  for (const c of spec.c || []) {
    const child = specToEl(c);
    if (child) append(node, child);
  }
  return node;
}

export function appendSpec(parent, spec) {
  const node = specToEl(spec);
  if (node) append(parent, node);
  return node;
}

export function walkElements(node, fn) {
  for (const c of node.childNodes || []) {
    if (c.nodeType !== 1) continue;
    fn(c);
    walkElements(c, fn);
  }
}
