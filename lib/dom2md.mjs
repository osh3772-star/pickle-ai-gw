// ai-gw · lib/dom2md.mjs
//
// Response extraction: the page serialises the answer element into a small
// JSON tree (serializeResponse), and Node turns that tree into Markdown
// (treeToMarkdown).
//
// Why this split. The gateway must not depend on a "copy" button that only
// exists while a mouse is over the answer, and reading the clipboard needs
// permissions the daemon does not grant. The DOM is always there. But the
// fragile part of DOM→Markdown is not "walk the tree", it is the rules
// (nested lists, code fences, tables, inline emphasis, whitespace) — and those
// are pure functions of a tree, so they are testable with no browser at all.
// The page side stays tiny: tags, attributes and text, nothing else.
//
// The tree shape:
//   { t: 'p', a: { href?, c?(class), alt?, src?, 'data-language'? }, c: [node...] }
//   { t: '#text', v: '...' }
// A text node's `v` is kept exactly as the page had it; collapsing happens on
// the Markdown side, except inside <pre> where whitespace is content.

const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'main', 'header', 'footer', 'aside',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'pre', 'blockquote',
  'table', 'hr', 'figure', 'figcaption', 'details', 'summary', 'dl', 'dt', 'dd',
  'form', 'fieldset',
]);

// Default UI furniture to drop from an answer body. Gemini wraps every answer
// in buttons (copy, thumbs, share) and icon fonts; none of that is the answer.
export const DEFAULT_SKIP_TAGS = [
  'button', 'mat-icon', 'svg', 'script', 'style', 'noscript', 'iframe',
  'input', 'textarea', 'select', 'option', 'nav', 'audio', 'video',
];
export const DEFAULT_SKIP_CLASSES = [
  'response-footer', 'toolbar', 'copy-button', 'response-buttons', 'actions',
  'mat-mdc-tooltip-trigger', 'cdk-visually-hidden', 'screen-reader-only', 'sr-only',
];
export const DEFAULT_SKIP_LABELS = ['복사', 'copy', '좋아요', '싫어요', '공유', 'share', '수정', 'edit'];

// ---------------------------------------------------------------- page side
// Self-contained: it runs inside the page and may use only `document`,
// `location` and its `cfg` argument. tests/serialize.test.mjs runs this exact
// source against a fake DOM.
// An answer lives inside <model-response>. A match outside it (a template, a
// date chip, another panel that happens to carry `.markdown`) is not the answer,
// so it is skipped and reported instead of silently becoming the body — the same
// class of defect as the 2026-11-30 code-fence leak: `status=ok` over text the
// user never asked for. The helper lives inside serializeResponse because that
// function is embedded in the page as source text, where module scope does not
// exist (parentNode walk, so the fake DOM in tests needs no closest()).

export function serializeResponse(cfg) {
  const insideTag = (el, tagName) => {
    let n = el;
    for (let i = 0; n && i < 60; i++) {
      if (String(n.tagName || '').toLowerCase() === tagName) return true;
      n = n.parentNode;
    }
    return false;
  };
  const C = cfg || {};
  const selectors = C.selectors || [];
  const skipTags = new Set((C.skipTags || []).map((s) => String(s).toLowerCase()));
  const skipClasses = C.skipClasses || [];
  const skipLabels = C.skipLabels || [];

  let root = null;
  let used = '';
  let outside = 0;
  for (let i = 0; i < selectors.length; i++) {
    let list = null;
    try { list = document.querySelectorAll(selectors[i]); } catch (e) { list = null; }
    if (!list || !list.length) continue;
    for (let j = list.length - 1; j >= 0; j--) {
      if (insideTag(list[j], 'model-response')) { root = list[j]; used = selectors[i]; break; }
      outside++;
    }
    if (root) break;
  }
  if (!root) {
    return {
      found: false,
      why: outside ? 'outside_response' : 'no_match',
      outside,
      tried: selectors.length,
      url: String(location.href || ''),
    };
  }

  const skipped = (el) => {
    const tag = String(el.tagName || '').toLowerCase();
    if (skipTags.has(tag)) return true;
    const cls = (el.getAttribute && el.getAttribute('class')) || '';
    if (cls) {
      const parts = String(cls).split(/\s+/);
      for (let i = 0; i < skipClasses.length; i++) if (parts.indexOf(skipClasses[i]) >= 0) return true;
    }
    const label = (el.getAttribute && el.getAttribute('aria-label')) || '';
    if (label) {
      const low = String(label).toLowerCase();
      for (let i = 0; i < skipLabels.length; i++) {
        if (low.indexOf(String(skipLabels[i]).toLowerCase()) >= 0) return true;
      }
    }
    return false;
  };

  const walk = (el) => {
    const node = { t: String(el.tagName || '').toLowerCase(), c: [] };
    const g = (n) => ((el.getAttribute && el.getAttribute(n)) || '');
    const attrs = {};
    const named = ['href', 'class', 'alt', 'src', 'title', 'data-language', 'lang'];
    for (let i = 0; i < named.length; i++) {
      const v = g(named[i]);
      if (!v) continue;
      attrs[named[i] === 'class' ? 'c' : named[i]] = String(v);
    }
    if (Object.keys(attrs).length) node.a = attrs;
    const kids = el.childNodes || [];
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      if (!k) continue;
      if (k.nodeType === 3) {
        node.c.push({ t: '#text', v: String(k.nodeValue == null ? '' : k.nodeValue) });
        continue;
      }
      if (k.nodeType !== 1) continue;
      if (skipped(k)) continue;
      node.c.push(walk(k));
    }
    return node;
  };

  const tree = walk(root);
  return {
    found: true,
    selector: used,
    url: String(location.href || ''),
    title: String(document.title || ''),
    tree,
  };
}

// ---------------------------------------------------------------- markdown side
export function textOf(node) {
  if (!node) return '';
  if (node.t === '#text') return String(node.v == null ? '' : node.v);
  if (node.t === 'br') return '\n';
  return (node.c || []).map(textOf).join('');
}

function collapse(s) {
  return String(s == null ? '' : s).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ');
}

function inlineCode(text) {
  const t = collapse(text).trim();
  if (!t) return '';
  if (t.indexOf('`') < 0) return '`' + t + '`';
  return '`` ' + t + ' ``';
}

function inline(nodes) {
  let out = '';
  for (const n of nodes || []) {
    if (!n) continue;
    if (n.t === '#text') { out += collapse(n.v); continue; }
    const kids = () => inline(n.c || []);
    switch (n.t) {
      case 'br': out += '\\\n'; break;
      case 'strong': case 'b': { const t = kids().trim(); out += t ? '**' + t + '**' : ''; break; }
      case 'em': case 'i': { const t = kids().trim(); out += t ? '*' + t + '*' : ''; break; }
      case 'del': case 's': case 'strike': { const t = kids().trim(); out += t ? '~~' + t + '~~' : ''; break; }
      case 'code': case 'kbd': out += inlineCode(textOf(n)); break;
      case 'a': {
        const t = kids().trim();
        const href = (n.a && n.a.href) || '';
        if (!t) break;
        out += href ? '[' + t + '](' + href + ')' : t;
        break;
      }
      case 'img': {
        const alt = (n.a && n.a.alt) || '';
        const src = (n.a && n.a.src) || '';
        if (src) out += '![' + alt + '](' + src + ')';
        break;
      }
      case 'sup': { const t = kids().trim(); out += t ? '^' + t : ''; break; }
      case 'sub': { const t = kids().trim(); out += t ? '~' + t + '~' : ''; break; }
      case 'hr': out += '\n---\n'; break;
      default: {
        if (isCustom(n)) {
          const pre = firstDescendant(n, 'pre');
          if (pre) { out += '\n' + renderCodeComponent(n) + '\n'; break; }
          out += kids();
          break;
        }
        if (BLOCK_TAGS.has(n.t)) out += '\n' + inline(n.c || []) + '\n';
        else out += kids();
      }
    }
  }
  return out;
}

function cleanBlock(s) {
  return String(s == null ? '' : s)
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+$/gm, '')
    .replace(/^\n+|\n+$/g, '');
}

function firstDescendant(node, tag) {
  for (const c of node.c || []) {
    if (!c || c.t === '#text') continue;
    if (c.t === tag) return c;
    const d = firstDescendant(c, tag);
    if (d) return d;
  }
  return null;
}

// The serializer stores `class` under the short key `c` to keep the tree small;
// hand-written trees (tests, fixtures) may use the real attribute name.
function classOf(node) {
  const a = (node && node.a) || {};
  return String(a.c || a.class || '');
}

function renderPre(pre) {
  const codeEl = firstDescendant(pre, 'code') || pre;
  return renderFence(langOf(codeEl, pre), textOf(codeEl));
}

// Code-block components (2026-11-30). Gemini renders a code answer as
//   <code-block> → div.code-block → div.code-block-decoration > span("Python")
//                                 → pre > code.code-container > span.hljs-…
// The tag is a custom element, so the old default branch walked it inline and the
// stored answer became "Python" + an inline `code` span — the fence and the
// language were both lost. Rules: a component carrying <pre> is a code block
// (header text is metadata, not body); any other component is a container.
const LANG_ALIASES = {
  python: 'python', py: 'python', python3: 'python',
  javascript: 'javascript', js: 'javascript', node: 'javascript', nodejs: 'javascript',
  typescript: 'typescript', ts: 'typescript', jsx: 'jsx', tsx: 'tsx',
  java: 'java', 'c++': 'cpp', cpp: 'cpp', cxx: 'cpp', c: 'c', 'c#': 'csharp', csharp: 'csharp',
  go: 'go', golang: 'go', rust: 'rust', ruby: 'ruby', rb: 'ruby', php: 'php',
  swift: 'swift', kotlin: 'kotlin', kt: 'kotlin', scala: 'scala', dart: 'dart',
  sql: 'sql', mysql: 'sql', postgresql: 'sql', psql: 'sql', sqlite: 'sql',
  bash: 'bash', shell: 'bash', sh: 'bash', zsh: 'bash', console: 'bash', terminal: 'bash',
  powershell: 'powershell', ps1: 'powershell', bat: 'bat', cmd: 'bat',
  html: 'html', css: 'css', scss: 'scss', sass: 'sass', less: 'less',
  json: 'json', jsonc: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml', ini: 'ini',
  xml: 'xml', svg: 'xml', markdown: 'markdown', md: 'markdown',
  text: 'text', txt: 'text', plaintext: 'text', plain: 'text', csv: 'csv',
  dockerfile: 'dockerfile', makefile: 'makefile', graphql: 'graphql',
  r: 'r', matlab: 'matlab', perl: 'perl', lua: 'lua', objective: 'objectivec',
};

function langFromLabel(s) {
  const t = collapse(s).trim().replace(/[:：]+$/, '').toLowerCase();
  if (!t || t.length > 24) return '';
  if (LANG_ALIASES[t]) return LANG_ALIASES[t];
  // An unknown but plausible single token ("Solidity") still beats an empty
  // info string; a sentence or a UI label ("코드 복사") does not pass the shape.
  return /^[a-z][a-z0-9+#.-]{0,14}$/.test(t) ? t : '';
}

function langOf(codeEl, preEl) {
  // The <code> class already names the language the site chose; keep it verbatim
  // (lowercased). Only header labels go through the alias table, because those are
  // display names ("Python", "C++").
  const m = String(classOf(codeEl)).match(/language-([A-Za-z0-9_+#.-]+)/);
  if (m) return m[1].toLowerCase();
  const dl = (codeEl.a && codeEl.a['data-language']) || (preEl && preEl.a && preEl.a['data-language']) || '';
  if (dl) return String(dl).toLowerCase().trim();
  return '';
}

// The header label of a code-block component ("Python"). Only elements whose
// class says header/decoration/language are read, so a stray word in the body
// cannot become the fence language.
function labelLangOf(node) {
  const found = [];
  const walk = (n) => {
    for (const c of n.c || []) {
      if (!c || c.t === '#text') continue;
      if (/decoration|header|language/i.test(classOf(c))) {
        const t = collapse(textOf(c)).trim();
        if (t && t.length <= 24) found.push(t);
      }
      walk(c);
    }
  };
  walk(node);
  for (const f of found) {
    const l = langFromLabel(f);
    if (l) return l;
  }
  return '';
}

function renderFence(lang, rawText) {
  const text = String(rawText == null ? '' : rawText).replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
  if (!text.trim()) return '';
  return '```' + (lang || '') + '\n' + text + '\n```';
}

function renderCodeComponent(node) {
  const pre = firstDescendant(node, 'pre');
  if (!pre) return '';
  const codeEl = firstDescendant(pre, 'code') || pre;
  return renderFence(langOf(codeEl, pre) || labelLangOf(node), textOf(codeEl));
}

// A custom element (tag with a dash) is the page's own component: <code-block>,
// <response-element>, … . The browser tells Markdown nothing about them.
function isCustom(node) {
  return !!node && node.t !== '#text' && String(node.t).indexOf('-') > 0;
}

function renderList(list, depth) {
  const ordered = list.t === 'ol';
  const start = Number((list.a && (list.a.start || 1)) || 1) || 1;
  let idx = start;
  const lines = [];
  const items = (list.c || []).filter((c) => c && c.t === 'li');
  const stray = (list.c || []).filter((c) => c && c.t !== 'li' && !(c.t === '#text' && !String(c.v || '').trim()));
  if (stray.length) lines.push(...renderBlocks(stray));

  for (const li of items) {
    const marker = ordered ? String(idx++) + '.' : '-';
    const indent = ' '.repeat(Math.max(0, depth) * 2);
    const pad = ' '.repeat(marker.length + 1);
    let inlineText = '';
    const subLists = [];
    for (const c of li.c || []) {
      if (!c) continue;
      if (c.t === 'ul' || c.t === 'ol') { subLists.push(c); continue; }
      if (c.t === '#text') { inlineText += inline([c]); continue; }
      if (c.t === 'p' || c.t === 'div' || c.t === 'section') {
        const t = inline(c.c || []).trim();
        if (t) inlineText += (inlineText ? '\n' : '') + t;
        continue;
      }
      if (BLOCK_TAGS.has(c.t)) {
        const b = renderBlocks([c]).join('\n');
        if (b.trim()) inlineText += (inlineText ? '\n' : '') + b;
        continue;
      }
      inlineText += inline([c]);
    }
    let body = inlineText;
    body = body.replace(/[ \t]+\n/g, '\n').replace(/^\n+|\n+$/g, '').trim();
    const bodyLines = body ? body.split('\n') : [''];
    lines.push(indent + marker + ' ' + bodyLines[0]);
    for (let i = 1; i < bodyLines.length; i++) lines.push(indent + pad + bodyLines[i]);
    for (const sub of subLists) lines.push(renderList(sub, depth + 1));
  }
  return lines.join('\n');
}

function cellText(cell) {
  return inline(cell.c || []).replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');
}

function collectRows(node, out) {
  for (const c of node.c || []) {
    if (!c) continue;
    if (c.t === 'tr') out.push(c);
    else if (c.t === 'thead' || c.t === 'tbody' || c.t === 'tfoot') collectRows(c, out);
  }
  return out;
}

function renderTable(table) {
  const rows = collectRows(table, []);
  if (!rows.length) return '';
  const parsed = rows.map((tr) => {
    const cells = (tr.c || []).filter((c) => c && (c.t === 'td' || c.t === 'th'));
    return {
      head: cells.some((c) => c.t === 'th'),
      cells: cells.map((c) => cellText(c) || ' '),
    };
  });
  const width = Math.max(...parsed.map((r) => r.cells.length));
  const pad = (cells) => {
    const c = cells.slice();
    while (c.length < width) c.push(' ');
    return c;
  };
  const lines = [];
  lines.push('| ' + pad(parsed[0].cells).join(' | ') + ' |');
  lines.push('| ' + pad([]).map(() => '---').join(' | ') + ' |');
  for (let i = 1; i < parsed.length; i++) lines.push('| ' + pad(parsed[i].cells).join(' | ') + ' |');
  return lines.join('\n');
}

function renderBlocks(nodes) {
  const out = [];
  let buf = '';
  const flush = () => {
    const t = cleanBlock(buf).trim();
    if (t) out.push(t);
    buf = '';
  };
  for (const n of nodes || []) {
    if (!n) continue;
    if (n.t === '#text') { buf += inline([n]); continue; }
    switch (n.t) {
      case 'br': buf += '\\\n'; continue;
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
        const level = Number(n.t.slice(1));
        const t = inline(n.c || []).trim();
        if (t) { flush(); out.push('#'.repeat(level) + ' ' + t); }
        continue;
      }
      case 'p': {
        const t = inline(n.c || []).trim();
        if (t) { flush(); out.push(t); }
        continue;
      }
      case 'hr': flush(); out.push('---'); continue;
      case 'pre': { const t = renderPre(n); if (t) { flush(); out.push(t); } continue; }
      case 'code-block': { const t = renderCodeComponent(n); if (t) { flush(); out.push(t); } continue; }
      case 'ul': case 'ol': {
        const t = renderList(n, 0);
        if (t.trim()) { flush(); out.push(t); }
        continue;
      }
      case 'blockquote': {
        const inner = renderBlocks(n.c || []).join('\n\n');
        if (inner.trim()) {
          flush();
          out.push(inner.split('\n').map((l) => (l ? '> ' + l : '>')).join('\n'));
        }
        continue;
      }
      case 'table': { const t = renderTable(n); if (t) { flush(); out.push(t); } continue; }
      case 'figure': case 'details': {
        flush();
        for (const b of renderBlocks(n.c || [])) out.push(b);
        continue;
      }
      case 'summary': {
        const t = inline(n.c || []).trim();
        if (t) { flush(); out.push('**' + t + '**'); }
        continue;
      }
      case 'dt': { const t = inline(n.c || []).trim(); if (t) { flush(); out.push('- **' + t + '**'); } continue; }
      case 'dd': { const t = inline(n.c || []).trim(); if (t) { flush(); out.push('  ' + t); } continue; }
      case 'li': {
        const t = renderList({ t: 'ul', c: [n] }, 0);
        if (t.trim()) { flush(); out.push(t); }
        continue;
      }
      case 'code': case 'strong': case 'b': case 'em': case 'i': case 'a':
      case 'span': case 'img': case 'del': case 's': case 'kbd': case 'sup': case 'sub': {
        buf += inline([n]);
        continue;
      }
      default: {
        if (isCustom(n)) {
          // <code-block> and friends: a component with a <pre> is a code block;
          // otherwise it is a container whose blocks (or text) are the body.
          const pre = firstDescendant(n, 'pre');
          if (pre) { const t = renderCodeComponent(n); if (t) { flush(); out.push(t); } continue; }
          const blocks = renderBlocks(n.c || []);
          if (blocks.length) { flush(); for (const b of blocks) out.push(b); }
          else { const t = inline(n.c || []).trim(); if (t) { flush(); out.push(t); } }
          continue;
        }
        if (BLOCK_TAGS.has(n.t)) {
          // Container-ish block: prefer its blocks, fall back to inline text.
          const blocks = renderBlocks(n.c || []);
          if (blocks.length) { flush(); for (const b of blocks) out.push(b); }
          else { const t = inline(n.c || []).trim(); if (t) { flush(); out.push(t); } }
        } else {
          buf += inline([n]);
        }
      }
    }
  }
  flush();
  return out;
}

export function treeToMarkdown(tree, opts = {}) {
  if (!tree || !tree.t) return '';
  const blocks = renderBlocks([tree]);
  let md = blocks.join('\n\n');
  md = md.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  if (!md) return '';
  return opts.noTrailingNewline ? md : md + '\n';
}
