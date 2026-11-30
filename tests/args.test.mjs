// ai-gw · tests/args.test.mjs — CLI parsing (the part that must never guess).
import { runSuite } from './lib/assert.mjs';
import { parseArgs, DEFAULT_STATE_DIR, DEFAULT_TIMEOUT_S } from '../lib/cli.mjs';

await runSuite('args', async (t) => {
  const d = parseArgs(['ask', '-p', 'hi']);
  t.eq(d.error, null, 'parse: simple ask ok');
  t.eq(d.command, 'ask', 'parse: command');
  t.eq(d.opt.provider, 'gemini', 'parse: default provider');
  t.eq(d.opt.stateDir, DEFAULT_STATE_DIR, 'parse: default state dir');
  t.eq(d.opt.timeoutS, DEFAULT_TIMEOUT_S, 'parse: default timeout');
  t.eq(d.opt.prompt, 'hi', 'parse: -p');

  const long = parseArgs(['ask', '--prompt', 'hello', '--provider', 'claude', '--model', 'opus-4', '--reasoning', 'low', '--timeout', '30', '--json', '--keep-alive']);
  t.eq(long.error, null, 'parse: long flags ok');
  t.eq(long.opt.provider, 'claude', 'parse: provider');
  t.eq(long.opt.model, 'opus-4', 'parse: model');
  t.eq(long.opt.reasoning, 'low', 'parse: reasoning');
  t.eq(long.opt.timeoutS, 30, 'parse: timeout seconds');
  t.eq(long.opt.json, true, 'parse: json');
  t.eq(long.opt.keepAlive, true, 'parse: keep-alive');

  const eq = parseArgs(['ask', '--prompt=values with = sign', '--state-dir=/tmp/s']);
  t.eq(eq.opt.prompt, 'values with = sign', 'parse: --flag=value keeps inner =');
  t.eq(eq.opt.stateDir, '/tmp/s', 'parse: --state-dir=value');

  const file = parseArgs(['ask', '-f', '/tmp/p.md', '-o', '/tmp/o.md']);
  t.eq(file.opt.promptFile, '/tmp/p.md', 'parse: -f');
  t.eq(file.opt.out, '/tmp/o.md', 'parse: -o');

  const unknown = parseArgs(['ask', '--nope', 'x']);
  t.eq(unknown.error.reason, 'unknown_flag', 'parse: unknown flag rejected');
  t.eq(unknown.error.flag, '--nope', 'parse: unknown flag named');

  const missing = parseArgs(['ask', '--prompt']);
  t.eq(missing.error.reason, 'missing_value', 'parse: missing value rejected');
  t.eq(missing.error.flag, '--prompt', 'parse: missing value names the flag');

  const badProvider = parseArgs(['ask', '--provider', 'bard', '-p', 'x']);
  t.eq(badProvider.error.reason, 'invalid_provider', 'parse: unknown provider rejected');

  const badTimeout = parseArgs(['ask', '--timeout', 'soon', '-p', 'x']);
  t.eq(badTimeout.error.reason, 'invalid_timeout', 'parse: non-numeric timeout rejected');

  const negTimeout = parseArgs(['ask', '--timeout', '-3', '-p', 'x']);
  t.eq(negTimeout.error.reason, 'invalid_timeout', 'parse: negative timeout rejected');

  const dup = parseArgs(['ask', '-p', 'a', '--prompt', 'b']);
  t.eq(dup.error.reason, 'duplicate_flag', 'parse: duplicate flag rejected (no silent last-wins)');

  const positional = parseArgs(['ask', 'hello']);
  t.eq(positional.error.reason, 'unexpected_positional', 'parse: stray positional rejected');

  const help = parseArgs(['--help']);
  t.eq(help.opt.help, true, 'parse: --help');
  t.eq(help.command, '', 'parse: help without command');

  const spaced = parseArgs(['ask', '--prompt', '--not-a-flag']);
  t.eq(spaced.error.reason, 'missing_value', 'parse: a flag-looking next token is not swallowed as a prompt');

  // The vault subcommands take positionals; `ask` still does not.
  const notes = parseArgs(['notes', 'search', '표로', '정리', '--tag', 'gemini', '--limit', '5']);
  t.eq(notes.error, null, 'parse: notes search accepts positionals');
  t.eq(notes.command, 'notes', 'parse: notes command');
  t.eq(notes.opt.positionals, ['search', '표로', '정리'], 'parse: notes keeps the verb and every query word');
  t.eq(notes.opt.tags, ['gemini'], 'parse: --tag');
  t.eq(notes.opt.limit, 5, 'parse: --limit');
  const twoTags = parseArgs(['notes', 'search', 'x', '--tag', 'a', '--tag', 'b,c']);
  t.eq(twoTags.opt.tags, ['a', 'b', 'c'], 'parse: --tag repeats and splits commas');

  const reuse = parseArgs(['ask', '-p', 'x']);
  t.eq(reuse.opt.reuse, true, 'parse: reuse is the default');
  t.eq(reuse.opt.maxAgeS, 86400, 'parse: default reuse window is 24h');
  t.eq(parseArgs(['ask', '-p', 'x', '--no-reuse']).opt.reuse, false, 'parse: --no-reuse');
  t.eq(parseArgs(['ask', '-p', 'x', '--max-age', '90m']).opt.maxAgeS, 5400, 'parse: --max-age minutes');
  t.eq(parseArgs(['ask', '-p', 'x', '--max-age', '7d']).opt.maxAgeS, 604800, 'parse: --max-age days');
  t.eq(parseArgs(['ask', '-p', 'x', '--max-age', '0']).opt.maxAgeS, 0, 'parse: --max-age 0 is allowed');
  t.eq(parseArgs(['ask', '-p', 'x', '--max-age', 'soon']).error.reason, 'invalid_max_age', 'parse: bad duration rejected');
  t.eq(parseArgs(['ask', '-p', 'x', '--limit', '0']).error.reason, 'invalid_limit', 'parse: --limit 0 rejected');
});
