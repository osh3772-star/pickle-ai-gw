// ai-gw · tests/consent.test.mjs — the consent/notice banner harness
// (2026-11-30, operator instruction: press the banner's own [확인] and go on).
//
// The page function runs against tests/fake-dom.mjs, the same way
// serialize.test.mjs runs the serialiser: the source that ships is the source
// that is executed here, so a rename cannot pass both.
//
// What is locked:
//   1. a banner with a [확인] button is clicked once, and the answer names the
//      selector and the label (that is the line an operator reads);
//   2. a banner offering only 취소/닫기 is left alone — `no_accept`, no click on
//      any of its buttons (pressing a reject is a different decision);
//   3. no banner, or a banner with no box (hidden), is `absent` — nothing is
//      pressed and nothing is invented;
//   4. the label match tolerates punctuation and whitespace, and a button whose
//      text is empty but whose aria-label is 확인 also counts;
//   5. a second call after the banner is gone reports `absent` (the harness is
//      safe to run on every prompt, not a one-shot);
//   6. the wiring: GEMINI_CFG.consent carries the measured selector and the
//      accept list, and the adapter asks the page before it reads the mode.
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSuite } from './lib/assert.mjs';
import { el, textNode, append, makeDocument, selectAll } from './fake-dom.mjs';
import { pageDismissConsent } from '../adapters/gemini-page.mjs';
import { GEMINI_CFG } from '../adapters/gemini.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);

function runDismiss(body, consent) {
  const doc = makeDocument(body, { url: 'https://gemini.google.com/app', title: 'Gemini' });
  const sandbox = {
    document: doc,
    location: doc.location,
    JSON, String, Number, Boolean, Array, Object, RegExp, Math,
    MouseEvent: function MouseEvent(type, opts) { return { type: type, ...(opts || {}) }; },
  };
  const cfg = { consent: consent || GEMINI_CFG.consent };
  const src = `(${pageDismissConsent.toString()})(${JSON.stringify(cfg)})`;
  return vm.runInNewContext(src, sandbox, { timeout: 5000 });
}

const clicked = { list: [] };
const btn = (label, attrs = {}) => el('button', attrs, [textNode(label)], { onClick: (n) => clicked.list.push(label) });
const banner = (children, attrs = {}, tag = 'condensed-tos-disclaimer') => el(tag, attrs, children);

runSuite('consent', async (t) => {
  // 1. the measured shape: banner > [취소] [확인]
  clicked.list = [];
  let body = el('body', {}, [
    el('rich-textarea', {}, [el('div', { contenteditable: 'true' }, [])]),
    banner([btn('취소'), btn('확인')]),
  ]);
  let r = runDismiss(body);
  t.eq(r.found, 1, 'banner: found');
  t.eq(r.clicked, 1, 'banner: clicked once');
  t.eq(r.label, '확인', 'banner: the label is 확인');
  t.eq(r.selector, 'condensed-tos-disclaimer', 'banner: the selector is named');
  t.eq(clicked.list, ['확인'], 'banner: only the accept button was pressed');
  t.eq(r.remaining, 1, 'banner: still counted before it disappears');

  // 2. a reject-only banner is not dismissed
  clicked.list = [];
  body = el('body', {}, [banner([btn('취소'), btn('나중에')])]);
  r = runDismiss(body);
  t.eq(r.found, 1, 'reject-only: found');
  t.eq(r.clicked, 0, 'reject-only: not clicked');
  t.eq(r.reason, 'no_accept', 'reject-only: reason=no_accept');
  t.eq(clicked.list, [], 'reject-only: no button was pressed');
  t.ok((r.buttons || []).join(',').indexOf('취소') >= 0, 'reject-only: the buttons it saw are reported');

  // 3. no banner at all
  r = runDismiss(el('body', {}, [el('rich-textarea', {}, [])]));
  t.eq(r.found, 0, 'absent: not found');
  t.eq(r.reason, 'absent', 'absent: reason=absent');
  t.eq(r.clicked, 0, 'absent: nothing pressed');

  // 3b. a banner with no box (closed) is not a banner on screen
  r = runDismiss(el('body', {}, [banner([btn('확인')], { hidden: '' })]));
  t.eq(r.found, 0, 'hidden: not treated as a banner');

  // 4. punctuation / whitespace / aria-label
  clicked.list = [];
  r = runDismiss(el('body', {}, [banner([btn(' 확인. ')])]));
  t.eq(r.clicked, 1, 'label: trailing punctuation and spaces are tolerated');
  r = runDismiss(el('body', {}, [banner([el('button', { 'aria-label': '확인' }, [])])]));
  t.eq(r.clicked, 1, 'label: an aria-label counts when the text is empty');
  t.eq(r.label, '', 'label: no text means the label is empty (the aria-label matched)');

  // 5. running it again after the banner is gone presses nothing
  clicked.list = [];
  const host = el('body', {}, []);
  const b = banner([el('button', {}, [textNode('확인')], { onClick: () => {
    clicked.list.push('확인');
    host.childNodes = host.childNodes.filter((c) => c !== b);
  } })]);
  append(host, b);
  r = runDismiss(host);
  t.eq(r.clicked, 1, 'twice: first call clicks');
  const r2 = runDismiss(host);
  t.eq(r2.found, 0, 'twice: second call finds nothing');
  t.eq(clicked.list, ['확인'], 'twice: exactly one press in total');

  // 6. wiring
  t.ok((GEMINI_CFG.consent.banners || []).join(',').indexOf('condensed-tos-disclaimer') >= 0,
    'config: the measured banner selector is listed');
  t.ok((GEMINI_CFG.consent.accept || []).indexOf('확인') >= 0, 'config: 확인 is an accepted label');
  t.ok((GEMINI_CFG.consent.accept || []).indexOf('취소') < 0, 'config: 취소 is not an accepted label');
  const src = readFileSync(join(ROOT, 'adapters', 'gemini.mjs'), 'utf8');
  t.ok(/pageDismissConsent/.test(src), 'wiring: the adapter imports the page function');
  const ensure = src.slice(src.indexOf('async ensureModelAndReasoning()'));
  const firstConsent = ensure.indexOf('dismissConsent(');
  const firstRead = ensure.indexOf('readModeState(');
  t.ok(firstConsent >= 0 && firstConsent < firstRead, 'wiring: the banner is handled before the mode is read');
  t.ok(/consent: consent \|\| null/.test(ensure), 'wiring: the F-MODEL detail carries what the banner probe saw');

  // 7. the selector list is ordered from the specific to the general, so a
  // generic container never answers for a specific banner first.
  const bs = GEMINI_CFG.consent.banners || [];
  t.eq(bs[0], 'condensed-tos-disclaimer', 'config: the specific element is asked first');
});
