// ai-gw · tests/reask.test.mjs — when a dropped prompt earns one more send.
//
// The rule is small, and every branch of it is a case here: a timeout with no
// trace of the prompt is retried once; anything with a trace, any other status,
// a different reason, too little time left, or a second attempt in the same run
// is not. The point of locking each one is that this is an AUTOMATIC send on the
// user's account — it has to be narrow enough that a reader can check it.
import { shouldReask, REASK_NOTE, REASK_REASON } from '../lib/reask.mjs';
import { STATUS } from '../lib/contract.mjs';

let P = 0, F = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { P++; console.log('PASS ' + name + (detail ? '  ' + detail : '')); }
  else { F++; console.log('FAIL ' + name + (detail ? '  ' + detail : '')); }
};
const eq = (name, got, want, detail = '') =>
  ok(name, got === want, detail || ('got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want)));

const timeout = (detail, extra = {}) => Object.assign(
  { status: STATUS.TIMEOUT, reason: REASK_REASON, detail },
  extra,
);

// A page that shows nothing: the case the retry exists for.
const dropped = { turns: 0, responses: 0, chars: 0, stop_seen: false };

eq('dropped-yes', shouldReask(timeout(dropped), { deadline: 0 }).reask, true, 'a prompt with no trace is re-sent once');
eq('dropped-why', shouldReask(timeout(dropped), { deadline: 0 }).why, 'ok');

// Any trace of the prompt means it was NOT dropped.
eq('turns-no', shouldReask(timeout({ ...dropped, turns: 1 }), { deadline: 0 }).reask, false, 'a turn appeared');
eq('turns-why', shouldReask(timeout({ ...dropped, turns: 1 }), { deadline: 0 }).why, 'turns');
eq('responses-no', shouldReask(timeout({ ...dropped, responses: 2 }), { deadline: 0 }).reask, false, 'a response element exists');
eq('chars-no', shouldReask(timeout({ ...dropped, chars: 40 }), { deadline: 0 }).reask, false, 'text arrived');
// 2026-12-01: a visible stop button with no turn is the DROPPED case, not a slow
// answer (live: stop from 1s, zero generation POSTs, 120s). It stays a no only
// when a turn already exists.
eq('stop-no-turn', shouldReask(timeout({ ...dropped, stop_seen: true }), { deadline: 0 }).reask, true, 'a stop button alone is not a turn');
eq('stop-with-turn', shouldReask(timeout({ ...dropped, turns: 1, stop_seen: true }), { deadline: 0 }).why, 'turns', 'a turn is the real reason not to re-send');
// 2026-12-01 (P6): the generation POST is the ground truth the page paint is
// not. A request on the wire means the app IS answering, however little it has
// painted yet — re-sending would put the same question in the chat twice.
eq('gen-post-no', shouldReask(timeout({ ...dropped, stop_seen: true, gen_posts: 1 }), { deadline: 0 }).reask, false, 'a generation POST blocks the re-send');
eq('gen-post-why', shouldReask(timeout({ ...dropped, stop_seen: true, gen_posts: 1 }), { deadline: 0 }).why, 'gen_posts');
eq('gen-post-slow', shouldReask(timeout({ ...dropped, stop_seen: true, gen_posts: 3, net_on: 1 }), { deadline: Date.now() + 120000 }).reask, false, 'three POSTs and no turn is still a live generation');
eq('gen-zero-yes', shouldReask(timeout({ ...dropped, stop_seen: true, gen_posts: 0, net_on: 1 }), { deadline: 0 }).reask, true, 'measured zero POSTs + a painted stop is the dropped case');
eq('gen-unmeasured-yes', shouldReask(timeout(dropped), { deadline: 0 }).reask, true, 'an adapter that does not report the network keeps the old rule');

// Only this one failure shape earns it.
eq('status-no', shouldReask({ status: STATUS.NET, reason: REASK_REASON, detail: dropped }, { deadline: 0 }).reask, false, 'F-NET is not a dropped prompt');
eq('status-why', shouldReask({ status: STATUS.NET, reason: REASK_REASON, detail: dropped }, { deadline: 0 }).why, 'status');
eq('reason-no', shouldReask({ status: STATUS.TIMEOUT, reason: 'bridge_timeout', detail: dropped }, { deadline: 0 }).reask, false, 'a bridge timeout is not a dropped prompt');
eq('reason-why', shouldReask({ status: STATUS.TIMEOUT, reason: 'bridge_timeout', detail: dropped }, { deadline: 0 }).why, 'reason');
eq('reason-name', REASK_REASON, 'response_timeout', 'the reason vocabulary is the adapter-s own');

// Time and repetition.
eq('no-time', shouldReask(timeout(dropped), { deadline: Date.now() + 5000, minLeftMs: 20000 }).reask, false, '5 s left is not enough for a re-send');
eq('no-time-why', shouldReask(timeout(dropped), { deadline: Date.now() + 5000, minLeftMs: 20000 }).why, 'no_time');
eq('time-ok', shouldReask(timeout(dropped), { deadline: Date.now() + 120000, minLeftMs: 20000 }).reask, true, 'two minutes left is');
eq('once', shouldReask(timeout(dropped), { deadline: 0, alreadyReasked: true }).reask, false, 'a second attempt is not retried');
eq('once-why', shouldReask(timeout(dropped), { deadline: 0, alreadyReasked: true }).why, 'once');

// Missing facts are not a licence to resend: an adapter that reports nothing is
// treated as "turns unknown", and `n(undefined)` is 0 — so the guard is the
// status+reason pair, which is why those are asserted above. An empty detail is
// still a dropped prompt (the fields default to 0 on the wire).
eq('empty-detail', shouldReask(timeout({}), { deadline: 0 }).reask, true, 'a timeout with no detail fields is the old shape');
eq('no-error', shouldReask(null, { deadline: 0 }).reask, false, 'no error is not a case');
eq('garbage', shouldReask({ status: STATUS.TIMEOUT, reason: REASK_REASON, detail: { turns: 'many', responses: 'x', chars: '' } }, { deadline: 0 }).reask, true, 'words are not counts; all three read 0');

// The sentence is one line, names the facts, and cannot be mistaken for an answer.
ok('note-one-line', !/\n/.test(REASK_NOTE), 'no newline');
ok('note-names-facts', /turns=0/.test(REASK_NOTE) && /responses=0/.test(REASK_NOTE), REASK_NOTE.slice(0, 60));
ok('note-says-once', /한 번만/.test(REASK_NOTE), 'says it sends once');

console.log('\nreask: ' + P + ' PASS / ' + F + ' FAIL');
process.exit(F === 0 ? 0 : 1);
