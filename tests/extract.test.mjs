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
import { answerSanity, UI_LABELS, chunkText } from '../adapters/gemini.mjs';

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

  // 4b) 앱의 오류 카드는 답이 아니다 (P1, 2026-12-01). 발신이 버려지면 앱이 답변 자리에
  //     "오류가 발생했습니다" 카드를 그리는데, 그것이 model-response 안에 들어오면
  //     status=ok로 노트에 저장됐다. 짧은 본문 + 그 문구로 시작할 때만 실패로 읽는다.
  t.eq(answerSanity('오류가 발생했습니다', '질문'), 'app_error_text', 'sanity: app error card rejected');
  t.eq(answerSanity('오류가 발생했습니다. 다시 시도해 주세요.', '질문'), 'app_error_text', 'sanity: error card with retry label rejected');
  t.eq(answerSanity('문제가 발생했습니다. 잠시 후 다시 시도하세요.', '질문'), 'app_error_text', 'sanity: 문제가 발생했습니다 card rejected');
  t.eq(answerSanity('Something went wrong. Try again.', '질문'), 'app_error_text', 'sanity: English error card rejected');
  t.eq(answerSanity('An error occurred while generating a response.', '질문'), 'app_error_text', 'sanity: English error card (long tail) rejected');
  // 19차 실측(2026-12-02) — 앱이 실제로 그린 두 모양. 둘 다 status=ok로 저장됐다.
  t.eq(answerSanity('죄송합니다. 문제가 발생했습니다. 요청을 다시 시도해 주세요.', '질문'), 'app_error_text',
    'sanity: apology-prefixed card rejected (live 2026-12-02)');
  t.eq(answerSanity('오류가 발생한 것 같습니다. 다른 작업을 도와드릴까요?', '질문'), 'app_error_text',
    'sanity: "…것 같습니다" soft card rejected (live 2026-12-02)');
  // 20차 실측(2026-12-02 07:40) — 세 번째 모양. '오류/문제'로 시작하지 않아
  // status=ok · chars=39로 노트에 답처럼 저장됐다.
  t.eq(answerSanity('요청을 처리하는 데 어려움이 있습니다. 대신 다른 것을 도와드릴까요?', '질문'), 'app_error_text',
    'sanity: "요청을 처리하는 데 어려움이" card rejected (live 2026-12-02)');
  // 21차 실측(2026-12-02 09:38~09:42) — 네 번째 모양. 문장 첫머리가 "요청하신 작업을
  // 처리하는 중에"라 `^` 앵커가 빗나갔고, 43자짜리 카드가 status=ok · recovered=1로
  // 노트에 두 번 저장됐다(Q3·Q5). 이제는 오류 문구 + 재시도/도움 제안으로 읽는다.
  const CARD4 = '요청하신 작업을 처리하는 중에 오류가 발생했습니다. 다시 시도해 주시겠어요?';
  t.eq(answerSanity(CARD4, '질문'), 'app_error_text', 'sanity: fourth card shape rejected (live 2026-12-02)');
  t.eq(answerSanity(CARD4.replace('다시 시도해 주시겠어요?', '다시 한 번 시도해 주세요.'), '질문'), 'app_error_text',
    'sanity: the same card with another retry wording is still the card');
  t.eq(answerSanity('잠시 후 다시 시도해 주세요.', '질문'), '',
    'sanity: a retry offer with no failure phrase is not the card');
  t.eq(answerSanity('요청하신 작업을 처리하는 중에 오류가 발생했습니다.', '질문'), 'app_error_text',
    'sanity: the bare failure sentence (no offer) is caught by the anchored rule');
  t.eq(answerSanity('작업을 처리하는 중에 문제가 발생했습니다. 다시 시도해 주세요.', '질문'), 'app_error_text',
    'sanity: the 요청하신-less variant is caught too');
  t.eq(answerSanity('요청하신 작업을 처리하는 중에 오류가 발생했습니다. 문제가 계속되면 설정에서 대화를 새로 열고 같은 질문을 다시 보내 주세요. 그때는 정상적으로 답이 옵니다. 대화가 길어져 문맥이 너무 커진 경우에도 같은 증상이 나오니, 새 대화에서 질문을 다시 나누어 보내는 것이 좋습니다. 이 안내는 Gemini 웹과 모바일 앱 모두에 해당합니다.', '질문'), '',
    'sanity: a longer explanation around the same words is still an answer (over the 160-char card cap)');
  t.eq(answerSanity('죄송합니다만 그 질문에는 제가 답할 수 없습니다.', '질문'), '',
    'sanity: an apology with no error phrase is still an answer');
  // A real answer that merely talks about the phrase is not the card: it is long,
  // or the phrase is not at the start.
  t.eq(answerSanity('오류가 발생했습니다 같은 문구가 뜰 때는 보통 전송이 버려진 경우입니다. 이때는 다시 보내면 됩니다. '.repeat(3), '질문'), '', 'sanity: long answer about the error phrase passes');
  t.eq(answerSanity('Gemini에서 "오류가 발생했습니다"가 뜨면 새로고침 후 다시 보내세요.', '질문'), '', 'sanity: error phrase mid-sentence passes');

  // 4c) chunkText 는 UTF-16 코드유닛이 아니라 코드포인트로 자른다 (P5, 2026-12-01):
  //     1,800자 경계에 이모지가 걸리면 서로게이트 쌍이 갈라져 DOM에서 U+FFFD가 됐다.
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  // The measured case: 1,799 'a' + 😀. As UTF-16 units that is 1,801, so the old
  // fixed-index slice cut the pair (chunk 1 ended in \ud83d, chunk 2 began with
  // \ude00). As code points it is exactly 1,800 and fits in one chunk.
  const emojiAtBoundary = 'a'.repeat(1799) + '😀';
  const ce = chunkText(emojiAtBoundary, 1800);
  t.eq(ce.length, 1, 'chunk: 1799a+emoji is 1800 code points = one chunk');
  t.eq(ce[0], emojiAtBoundary, 'chunk: the emoji survives whole');
  t.ok(!ce.some((c) => lone.test(c)), 'chunk: no lone surrogate in any chunk');
  // Forced across the boundary: 1,800 'a' + 😀 → the emoji opens the next chunk.
  const cf = chunkText('a'.repeat(1800) + '😀', 1800);
  t.eq(cf.length, 2, 'chunk: forced boundary makes two chunks');
  t.eq(cf[0].length, 1800, 'chunk: first chunk is a full 1800 code points');
  t.eq(cf[1], '😀', 'chunk: the emoji opens the next chunk');
  t.eq(cf.join(''), 'a'.repeat(1800) + '😀', 'chunk: forced round-trip is exact');
  t.ok(!cf.some((c) => lone.test(c)), 'chunk: forced split has no lone surrogate');
  const mixed = '가'.repeat(3600) + '😀🇰🇷' + '나'.repeat(1798);
  const cm = chunkText(mixed, 1800);
  t.eq(cm.join(''), mixed, 'chunk: mixed text round-trip is exact');
  t.ok(!cm.some((c) => lone.test(c)), 'chunk: mixed text has no lone surrogate');
  t.ok(cm.every((c) => Array.from(c).length <= 1800), 'chunk: every chunk is at most 1800 code points');
  t.eq(chunkText('', 1800), [], 'chunk: empty text is no chunks');
  t.eq(chunkText('짧은 질문', 1800), ['짧은 질문'], 'chunk: short text is one chunk');
});
