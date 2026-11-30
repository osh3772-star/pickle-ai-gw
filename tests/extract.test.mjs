// ai-gw · tests/extract.test.mjs — 무엇을 '답'으로 읽는가 (2026-11-30 리뷰).
//
// 두 결함을 막는다:
//   1) 모델 답변 컨테이너(<model-response>) 밖의 요소를 답으로 집는 것 —
//      날짜 칩·템플릿·다른 패널이 `.markdown`/`message-content`를 달고 있어도 답이 아니다.
//   2) 답이 아니라 앱의 UI 라벨을 본문으로 저장해 `status=ok`로 조용히 틀리는 것.
//      단, 정말 짧은 정상 답변("2026년 11월 30일 월요일입니다.")은 통과해야 한다.
import vm from 'node:vm';
import { runSuite } from './lib/assert.mjs';
import { el, textNode, append, makeDocument, specToEl, appendSpec } from './fake-dom.mjs';
import {
  serializeResponse,
  treeToMarkdown,
  DEFAULT_SKIP_CLASSES,
  DEFAULT_SKIP_LABELS,
  DEFAULT_SKIP_TAGS,
} from '../lib/dom2md.mjs';
import { GEMINI_CFG } from '../adapters/gemini.mjs';
import { answerSanity, UI_LABELS } from '../adapters/gemini.mjs';

const T = (v) => ({ t: '#text', v });

const CFG = {
  selectors: GEMINI_CFG.response,
  skipTags: DEFAULT_SKIP_TAGS,
  skipClasses: DEFAULT_SKIP_CLASSES,
  skipLabels: DEFAULT_SKIP_LABELS,
};

function runSerialize(body, cfg = CFG) {
  const doc = makeDocument(body, { url: 'https://gemini.google.com/app', title: 'Gemini' });
  const sandbox = {
    document: doc,
    location: doc.location,
    JSON, String, Number, Boolean, Array, Object, RegExp, Math,
  };
  const src = `(${serializeResponse.toString()})(${JSON.stringify(cfg)})`;
  return vm.runInNewContext(src, sandbox, { timeout: 5000 });
}

// A real answer inside <model-response>.
function answerBody(text) {
  const body = el('body');
  const content = el('message-content', { class: 'model-response-text markdown' });
  appendSpec(content, { t: 'p', c: [T(text)] });
  append(body, el('model-response', {}, [content]));
  return body;
}

// An element that matches a response selector but sits outside <model-response>.
function outsideAnswerElement(text) {
  const outside = el('message-content', { class: 'model-response-text markdown' });
  appendSpec(outside, { t: 'p', c: [T(text)] });
  return outside;
}

await runSuite('extract', async (t) => {
  // 1) answer inside model-response is chosen even if a later match sits outside
  const body = answerBody('본문 답변입니다.');
  append(body, outsideAnswerElement('오늘'));
  const r = runSerialize(body);
  t.ok(r.found, 'scope: answer found');
  t.eq(treeToMarkdown(r.tree), '본문 답변입니다.\n', 'scope: outside match never becomes the body');

  // 2) only an outside match → not found, with a reason (F-JS response_not_found)
  const body2 = el('body');
  append(body2, outsideAnswerElement('2026년 11월 30일'));
  const r2 = runSerialize(body2);
  t.ok(!r2.found, 'scope: no answer inside model-response');
  t.eq(r2.why, 'outside_response', 'scope: reason names the outside match');
  t.ok(r2.outside >= 1, 'scope: outside count reported');

  // 3) empty document → no_match
  const r3 = runSerialize(el('body'));
  t.eq(r3.why, 'no_match', 'scope: empty page is no_match');

  // 4) answerSanity — UI furniture is not an answer (F-EMPTY), short real answers pass
  t.eq(answerSanity('2026년 11월 30일 월요일입니다.', '오늘 날짜를 한 줄로 알려줘.'), '', 'sanity: short real answer passes');
  t.eq(answerSanity('2026년 11월 30일 월요일.', '오늘 날짜를 한 줄로 알려줘.'), '', 'sanity: punctuation does not matter');
  t.eq(answerSanity('자동 모드', '아무거나'), 'ui_text_not_answer', 'sanity: mode pill rejected');
  t.eq(answerSanity('오늘', '아무거나'), 'ui_text_not_answer', 'sanity: date chip label rejected');
  t.eq(answerSanity('   ', '아무거나'), 'empty_response', 'sanity: blank body');
  t.eq(answerSanity('네.', '이거 맞아?'), '', 'sanity: one-word answer passes');
  t.eq(answerSanity('^^^', '아무거나'), 'body_too_short', 'sanity: symbol-only body is too short');
  t.eq(answerSanity('파이썬으로 더하는 코드', '파이썬으로 더하는 코드'), 'prompt_echo', 'sanity: prompt echo rejected');
  for (const label of UI_LABELS) {
    t.eq(answerSanity(label, 'prompt'), 'ui_text_not_answer', `sanity: label ${label} rejected`);
  }
});
