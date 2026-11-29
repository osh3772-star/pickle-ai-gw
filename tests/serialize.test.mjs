// ai-gw · tests/serialize.test.mjs — page-side serialiser against a fake DOM.
//
// This is the half of extraction that cannot be unit-tested from a tree, so it
// runs the real `serializeResponse` source (the same string the adapter embeds
// in its page script) against tests/fake-dom.mjs.
import vm from 'node:vm';
import { runSuite } from './lib/assert.mjs';
import { el, textNode, append, makeDocument, specToEl, appendSpec, selectAll } from './fake-dom.mjs';
import {
  serializeResponse,
  treeToMarkdown,
  DEFAULT_SKIP_CLASSES,
  DEFAULT_SKIP_LABELS,
  DEFAULT_SKIP_TAGS,
} from '../lib/dom2md.mjs';
import { GEMINI_CFG } from '../adapters/gemini.mjs';

const T = (v) => ({ t: '#text', v });

function runSerialize(body, cfg) {
  const doc = makeDocument(body, { url: 'https://gemini.google.com/app', title: 'Gemini' });
  const sandbox = {
    document: doc,
    location: doc.location,
    JSON, String, Number, Boolean, Array, Object, RegExp, Math,
  };
  const src = `(${serializeResponse.toString()})(${JSON.stringify(cfg)})`;
  return vm.runInNewContext(src, sandbox, { timeout: 5000 });
}

const ANSWER = {
  t: 'div',
  a: { class: 'markdown' },
  c: [
    { t: 'h2', c: [T('요약')] },
    { t: 'p', c: [T('본문 '), { t: 'code', c: [T('x=1')] }, T(' 끝')] },
    { t: 'pre', c: [{ t: 'code', a: { class: 'language-py' }, c: [T('print(1)\nprint(2)\n')] }] },
    { t: 'ul', c: [{ t: 'li', c: [T('항목')] }] },
  ],
};

function answerBody(extra = []) {
  const body = el('body');
  const content = el('message-content', { class: 'model-response-text markdown' });
  appendSpec(content, ANSWER);
  for (const e of extra) append(content, e);
  const resp = el('model-response', {}, [content]);
  append(body, resp);
  return { body, content, resp };
}

await runSuite('serialize', async (t) => {
  const { body, content } = answerBody();

  const cfg = {
    selectors: GEMINI_CFG.response,
    skipTags: DEFAULT_SKIP_TAGS,
    skipClasses: DEFAULT_SKIP_CLASSES,
    skipLabels: DEFAULT_SKIP_LABELS,
  };
  const r = runSerialize(body, cfg);
  t.ok(r.found, 'found: answer container is located');
  t.contains(r.selector, 'model-response', 'found: selector reports which rule hit');

  const md = treeToMarkdown(r.tree);
  t.eq(
    md,
    '## 요약\n\n본문 `x=1` 끝\n\n```py\nprint(1)\nprint(2)\n```\n\n- 항목\n',
    'markdown: serialised answer round-trips'
  );
  t.eq(r.tree.t, 'div', 'tree: root is the answer element');
  t.eq(r.tree.a && r.tree.a.c, 'markdown', 'tree: root is the answer body, not its wrappers');

  // UI furniture inside the answer must not leak into the markdown.
  const copyBtn = el('button', { 'aria-label': '복사' }, [textNode('복사')]);
  const toolbar = el('div', { class: 'response-footer' }, [textNode('좋아요')]);
  const labelled = el('span', { 'aria-label': '공유하기' }, [textNode('공유')]);
  const { body: body2 } = answerBody([copyBtn, toolbar, labelled]);
  const r2 = runSerialize(body2, cfg);
  const md2 = treeToMarkdown(r2.tree);
  t.notContains(md2, '복사', 'skip: copy button dropped');
  t.notContains(md2, '좋아요', 'skip: footer dropped');
  t.notContains(md2, '공유', 'skip: aria-labelled share dropped');

  // No answer on the page → not found (the adapter turns this into F-JS).
  const empty = el('body');
  append(empty, el('rich-textarea', {}, [el('div', { class: 'ql-editor' }, [])]));
  const r3 = runSerialize(empty, cfg);
  t.ok(!r3.found, 'missing: empty page reports not found');
  t.eq(r3.tried, GEMINI_CFG.response.length, 'missing: tried count reported');

  // Several turns → the LAST one is the answer to this prompt.
  const many = el('body');
  for (const body2 of ['첫 답', '둘째 답']) {
    const c = el('message-content', { class: 'model-response-text markdown' });
    append(c, el('p', {}, [textNode(body2)]));
    append(many, el('model-response', {}, [c]));
  }
  const r4 = runSerialize(many, cfg);
  t.eq(treeToMarkdown(r4.tree), '둘째 답\n', 'turns: last answer wins');

  // The selector engine must agree with itself: what we tag is what we read.
  const all = selectAll(body, '[data-ai-gw-pick="1"]');
  t.eq(all.length, 0, 'dom: no stale pick tags');
  content.setAttribute('data-ai-gw-pick', '1');
  t.eq(selectAll(body, '[data-ai-gw-pick="1"]').length, 1, 'dom: tagged element is selectable');
});
