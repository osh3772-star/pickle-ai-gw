// ai-gw · tests/contract.test.mjs — status vocabulary, verdict line, JSON shape.
import { runSuite } from './lib/assert.mjs';
import {
  STATUS,
  EXIT,
  exitCodeFor,
  ContractError,
  asContractError,
  verdictLine,
  formatValue,
  resultJson,
} from '../lib/contract.mjs';

await runSuite('contract', async (t) => {
  // The seven names the brief fixes must never drift.
  t.eq(STATUS.OK, 'ok', 'status: ok');
  t.eq(STATUS.AUTH, 'F-AUTH', 'status: F-AUTH');
  t.eq(STATUS.MODEL, 'F-MODEL', 'status: F-MODEL');
  t.eq(STATUS.TIMEOUT, 'F-TIMEOUT', 'status: F-TIMEOUT');
  t.eq(STATUS.BUSY, 'F-BUSY', 'status: F-BUSY');
  t.eq(STATUS.NET, 'F-NET', 'status: F-NET');
  t.eq(STATUS.BADARG, 'F-BADARG', 'status: F-BADARG');
  t.eq(STATUS.INCOMPAT, 'F-INCOMPAT', 'status: F-INCOMPAT');

  t.eq(exitCodeFor(STATUS.OK), 0, 'exit: ok is 0');
  t.eq(exitCodeFor(STATUS.AUTH), 10, 'exit: auth is 10');
  t.eq(exitCodeFor(STATUS.MODEL), 11, 'exit: model is 11');
  t.eq(exitCodeFor(STATUS.TIMEOUT), 12, 'exit: timeout is 12');
  t.eq(exitCodeFor(STATUS.BUSY), 4, 'exit: busy is 4');
  t.eq(exitCodeFor(STATUS.NET), 13, 'exit: net is 13');
  t.eq(exitCodeFor(STATUS.BADARG), 2, 'exit: badarg is 2');
  t.eq(exitCodeFor(STATUS.INCOMPAT), 18, 'exit: incompat is 18');
  t.eq(exitCodeFor('nonsense'), 1, 'exit: unknown is 1');
  t.eq(Object.keys(EXIT).length, 12, 'exit: all statuses have a code');

  t.eq(formatValue('plain-value'), 'plain-value', 'value: bare when safe');
  t.eq(formatValue('has space'), '"has space"', 'value: quoted when not');
  t.eq(formatValue(12), '12', 'value: number');
  t.eq(formatValue(null), '-', 'value: null as dash');

  const line = verdictLine({ status: 'ok', provider: 'gemini', note: 'two words', skipped: undefined });
  t.eq(line, 'status=ok provider=gemini note="two words"', 'verdict: one line, undefined dropped');

  const err = new ContractError(STATUS.MODEL, 'mode_not_applied', { seen: 'x' });
  t.eq(err.status, 'F-MODEL', 'error: status');
  t.eq(err.reason, 'mode_not_applied', 'error: reason');
  t.eq(err.message, 'F-MODEL: mode_not_applied', 'error: message');
  t.eq(asContractError(err).status, 'F-MODEL', 'error: passthrough');
  t.eq(asContractError(new Error('boom')).status, STATUS.INTERNAL, 'error: unknown becomes internal');
  t.eq(asContractError(new Error('boom')).detail.error, 'boom', 'error: message kept');

  const j = resultJson({
    status: 'ok', provider: 'gemini', model: '4-neon', reasoning: 'high', ms: 12,
    out: '/tmp/a.md', chars: 3, turns: 1, warnings: ['w'], detail: { a: 1 },
  });
  t.eq(j.ok, true, 'json: ok flag');
  t.eq(j.status, 'ok', 'json: status');
  t.eq(j.out, '/tmp/a.md', 'json: out');
  t.eq(j.warnings, ['w'], 'json: warnings');
  t.eq(j.detail, { a: 1 }, 'json: detail');

  const jf = resultJson({ status: 'F-MODEL', provider: 'gemini', model: '4-neon', reasoning: 'high', ms: 1, reason: 'r' });
  t.eq(jf.ok, false, 'json: failure ok=false');
  t.eq(jf.reason, 'r', 'json: failure reason');
});
