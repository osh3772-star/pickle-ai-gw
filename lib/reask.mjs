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
//     chars 0, no stop button ever seen,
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
// `why` is a closed vocabulary: turns | responses | chars | stop_seen | reason |
// status | no_time | once | ok.
export function shouldReask(err, { minLeftMs = 20000, deadline = 0, now = Date.now(), alreadyReasked = false } = {}) {
  const e = err || {};
  const d = (e && e.detail) || {};
  if (alreadyReasked) return { reask: false, why: 'once' };
  if (String(e.status || '') !== STATUS.TIMEOUT) return { reask: false, why: 'status' };
  if (String(e.reason || '') !== REASK_REASON) return { reask: false, why: 'reason' };
  if (n(d.turns) !== 0) return { reask: false, why: 'turns' };
  if (n(d.responses) !== 0) return { reask: false, why: 'responses' };
  if (n(d.chars) !== 0) return { reask: false, why: 'chars' };
  // `stop_seen` used to block the retry on its own ("the app is thinking"). Live
  // 2026-12-01: the composer paints the stop button the moment the send is
  // clicked, before — and even without — any generation request leaving; a
  // 16,000자 run showed stop from 1s for 120s with ZERO generation POSTs. With
  // turns=0/responses=0/chars=0 already required above, a visible stop button is
  // not evidence that the prompt left, so it no longer blocks the retry on its
  // own (the `turns` guard above still refuses when a turn exists).
  if (d.stop_seen && n(d.turns) > 0) return { reask: false, why: 'stop_seen' };
  if (deadline && deadline - now < n(minLeftMs)) return { reask: false, why: 'no_time' };
  return { reask: true, why: 'ok' };
}

// The sentence the person gets when the second send is happening (stderr, once).
export const REASK_NOTE =
  'ai-gw: 응답이 시작되지 않았다 (turns=0 responses=0 chars=0) — 앱이 프롬프트를 버린 경우라 한 번만 다시 보낸다';
