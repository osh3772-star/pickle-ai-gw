// ai-gw · tests/budget.test.mjs — the rung budget and the stall window, no browser.
//
// The live failure these pin (25차, 2026-12-05): with `--timeout 180`, three
// rungs on `4 Neon` (card / no response / card) spent 178 s between them and the
// last rung — `4 Hydrogen`, the only model that answered on this account — never
// ran, because `fallbackModel` refuses to switch with under 30 s left. The
// arithmetic that prevents it is here, and so is the window after which a rung
// that painted nothing is called dead (measured: card at ~3 s, a working
// Hydrogen turn at ~2 s, a Neon no-op for 107 s).
import { runSuite } from './lib/assert.mjs';
import {
  planRungCap,
  stallWindowMs,
  HYDROGEN_RESERVE_MS,
  RUN_TAIL_MS,
  MIN_RUNG_MS,
} from '../lib/budget.mjs';
import { promptStalled } from '../lib/netpost.mjs';

await runSuite('budget', async (t) => {
  // ------------------------------------------------------------ rung shares
  // 180 s run, 4 rungs, 120 s cap: (180-45-8)/4 = 31.75 s each.
  const r3 = planRungCap({ leftMs: 180000, rungsLeft: 3, fullCapMs: 120000 });
  t.eq(r3, 42333, 'plan: three rungs left share what is left after the reserve', 'cap=' + r3);
  t.ok(r3 < 60000, 'plan: no early rung may take the last rung\'s reserve');
  const r2 = planRungCap({ leftMs: 120000, rungsLeft: 2, fullCapMs: 120000 });
  t.eq(r2, 33500, 'plan: two rungs left', 'cap=' + r2);
  const last = planRungCap({ leftMs: 60000, rungsLeft: 1, fullCapMs: 120000 });
  t.eq(last, 52000, 'plan: the last rung gets all that is left minus the tail', 'cap=' + last);
  t.ok(last >= HYDROGEN_RESERVE_MS - RUN_TAIL_MS, 'plan: the last rung keeps its reserve');

  // A plan never exceeds the run's own completion cap, and never goes under the
  // floor (a 15 s cap cannot tell "no answer" from "not measured yet").
  t.eq(planRungCap({ leftMs: 600000, rungsLeft: 4, fullCapMs: 30000 }), 30000, 'plan: the run cap is the ceiling');
  t.eq(planRungCap({ leftMs: 20000, rungsLeft: 3, fullCapMs: 120000 }), MIN_RUNG_MS, 'plan: the floor holds when little is left');
  t.eq(planRungCap({ leftMs: 4000, rungsLeft: 1, fullCapMs: 120000 }), 10000, 'plan: the last rung never returns a nonsense cap');
  t.eq(planRungCap({}), 10000, 'plan: no facts, the simplest cap');
  t.eq(planRungCap({ leftMs: 180000, rungsLeft: 0, fullCapMs: 120000 }), 120000, 'plan: rungsLeft 0 is treated as the last rung');

  // The live shape: four rungs planned in sequence over a 180 s run must leave
  // the last one enough to answer (measured Hydrogen turn: ~23 s end to end).
  let left = 180000;
  const spent = [52000, 42000, 33000]; // the three Neon rungs run to their caps
  for (const s of spent) left -= s;
  const hydrogen = planRungCap({ leftMs: left, rungsLeft: 1, fullCapMs: 120000 });
  t.ok(hydrogen >= 45000, 'sequence: the last rung still has 45 s after three dead rungs', 'cap=' + hydrogen);

  // ------------------------------------------------------------ stall window
  t.eq(stallWindowMs(0), 45000, 'stall: a short prompt gets the base window');
  t.eq(stallWindowMs(40), 45400, 'stall: 40 chars adds 0.4 s — the base window for practical purposes');
  t.eq(stallWindowMs(16000), 110000, 'stall: a long paste gets the ceiling (first token 59 s live)');
  t.eq(stallWindowMs(3000), 75000, 'stall: the window grows with the prompt', 'ms=' + stallWindowMs(3000));
  t.eq(stallWindowMs('abc'), 45000, 'stall: a non-numeric prompt is the base window (no NaN leak)');
  t.eq(stallWindowMs(0, 30000), 30000, 'stall: the caller may pass its own base');
  t.eq(stallWindowMs(0, 5000), 15000, 'stall: but never below the 15 s floor');

  // ------------------------------------------------------------ the predicate
  t.eq(promptStalled({ turns: 0, responses: 0, chars: 0, waitedMs: 45000, stallMs: 45000 }), true, 'stall: nothing painted for the window is dead');
  t.eq(promptStalled({ turns: 0, responses: 0, chars: 0, waitedMs: 44000, stallMs: 45000 }), false, 'stall: not before the window');
  t.eq(promptStalled({ turns: 1, responses: 0, chars: 0, waitedMs: 90000, stallMs: 45000 }), false, 'stall: a model-response element means it started');
  t.eq(promptStalled({ turns: 0, responses: 2, chars: 0, waitedMs: 90000, stallMs: 45000 }), false, 'stall: a response element means it started');
  t.eq(promptStalled({ turns: 0, responses: 0, chars: 12, waitedMs: 90000, stallMs: 45000 }), false, 'stall: text means it started');
  t.eq(promptStalled({}), false, 'stall: no facts, no window elapsed — not stalled');
  t.eq(promptStalled({ waitedMs: 60000 }), true, 'stall: no facts, past the default window');
});
