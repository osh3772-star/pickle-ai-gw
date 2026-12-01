// ai-gw · lib/reask.mjs — when a prompt that produced NOTHING gets one more send.
//
// The failure this answers (18th loop, 2026-12-01): Gemini's app sometimes drops
// a long technical prompt. The send is accepted — the composer empties, the
// adapter's own send retry (16th loop) sees no leftover text so it does not press
// Enter again — and then nothing ever starts: no turn is added (`turns=0`), no
// response element appears (`responses=0`), no stop button, no characters. The
// phase ends with `F-TIMEOUT response_timeout` after the completion budget, which
// is the same status a genuinely slow answer gets, so a caller cannot tell
// "still thinking" from "the app threw it away".
//
// The distinction is made from the facts the timeout already carries, and the
// answer is one more send — the ONLY safe automatic retry, because a run with no
// turn and no response has produced nothing that a second send could duplicate.
// It is deliberately narrow:
//
//   * only `response_timeout` (a bridge timeout, an auth loss or a JS error have
//     their own causes and are not retried here),
//   * only when the page shows NO trace of the prompt: turns 0, responses 0,
//     chars 0, AND no generation POST left the tab (19th loop: the CDP Network
//     domain is counted — see lib/netpost.mjs; a request on the wire is the app
//     really answering, however long it takes),
//   * only when there is still time to wait for an answer (a second send with
//     5 s left would just burn the deadline),
//   * once per run (`reask` is not a loop).
//
// Nothing here sends anything: it answers "would a second send be justified",
// and lib/cli.mjs does the sending. Tested by tests/reask.test.mjs.
import { STATUS } from './contract.mjs';

// Facts a timeout must carry to be a "dropped prompt" (see gemini.mjs
// waitForCompletion's fail() call — those fields are what make this decidable).
export const REASK_REASON = 'response_timeout';

const n = (v) => {
  const x = Number(v);
  return Number.isFinite(x) && x > 0 ? x : 0;
};

// shouldReask(error, {minLeftMs, deadline, now}) -> { reask: boolean, why: string }
// `why` is a closed vocabulary: status | reason | gen_posts | turns | responses |
// chars | no_time | once | ok.
export function shouldReask(err, { minLeftMs = 20000, deadline = 0, now = Date.now(), alreadyReasked = false } = {}) {
  const e = err || {};
  const d = (e && e.detail) || {};
  if (alreadyReasked) return { reask: false, why: 'once' };
  if (String(e.status || '') !== STATUS.TIMEOUT) return { reask: false, why: 'status' };
  if (String(e.reason || '') !== REASK_REASON) return { reask: false, why: 'reason' };
  // 19th loop: the app DID ask Gemini for an answer — it is just slow (live:
  // first token 0.5s at 200자, 59s at 16,000자). A second send here would put
  // the same question in the person's chat twice. This guard comes before the
  // zero-trace guards on purpose: no turn and no text yet is normal for a slow
  // generation, and the request is the only thing that tells them apart.
  if (n(d.gen_posts) > 0) return { reask: false, why: 'gen_posts' };
  if (n(d.turns) !== 0) return { reask: false, why: 'turns' };
  if (n(d.responses) !== 0) return { reask: false, why: 'responses' };
  if (n(d.chars) !== 0) return { reask: false, why: 'chars' };
  // `stop_seen` plays no part any more. It used to block the retry on its own
  // ("the app is thinking"); then, from the 18th loop, only when a turn existed.
  // Live 2026-12-01: the composer paints the stop button the moment the send is
  // clicked, before — and even without — any generation request leaving (16,000자:
  // stop from 1s for 120s, ZERO POSTs). The `gen_posts` guard above and the
  // `turns` guard below already say everything the button was standing in for.
  if (deadline && deadline - now < n(minLeftMs)) return { reask: false, why: 'no_time' };
  return { reask: true, why: 'ok' };
}

// The sentence the person gets when the second send is happening (stderr, once).
export const REASK_NOTE =
  'ai-gw: 응답이 시작되지 않았다 (turns=0 responses=0 chars=0) — 앱이 프롬프트를 버린 경우라 한 번만 다시 보낸다';
