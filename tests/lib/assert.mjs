// ai-gw · tests/lib/assert.mjs
//
// Tiny assertion harness. Every check prints one PASS/FAIL line so
// tests/run-tests.sh can count them; the process exit code is the second
// signal. No dependencies: the whole point of this tree is that it runs with
// the node binary we have.

export function suite(name) {
  const state = { name, pass: 0, fail: 0, failures: [] };

  const t = {
    ok(cond, label, detail = '') {
      if (cond) {
        state.pass++;
        console.log('PASS ' + label);
      } else {
        state.fail++;
        state.failures.push(label);
        console.log('FAIL ' + label + (detail ? ' — ' + detail : ''));
      }
      return !!cond;
    },
    eq(actual, expected, label) {
      const a = JSON.stringify(actual);
      const e = JSON.stringify(expected);
      return t.ok(a === e, label, a === e ? '' : 'expected ' + e + ' got ' + a);
    },
    ne(actual, unexpected, label) {
      return t.ok(JSON.stringify(actual) !== JSON.stringify(unexpected), label, 'unexpected ' + JSON.stringify(unexpected));
    },
    contains(hay, needle, label) {
      const h = String(hay == null ? '' : hay);
      const hit = h.indexOf(String(needle)) >= 0;
      return t.ok(hit, label, hit ? '' : 'missing ' + JSON.stringify(needle) + ' in ' + JSON.stringify(h.slice(0, 240)));
    },
    notContains(hay, needle, label) {
      const h = String(hay == null ? '' : hay);
      const hit = h.indexOf(String(needle)) < 0;
      return t.ok(hit, label, hit ? '' : 'unexpected ' + JSON.stringify(needle));
    },
    throws(fn, label, check) {
      try {
        fn();
        return t.ok(false, label, 'did not throw');
      } catch (e) {
        const good = typeof check === 'function' ? !!check(e) : true;
        return t.ok(good, label, good ? '' : 'threw unexpectedly: ' + (e && (e.stack || e.message)));
      }
    },
    summary() {
      console.log(`# ${state.name} pass=${state.pass} fail=${state.fail}`);
      if (state.fail) console.log('# failed: ' + state.failures.join(' | '));
      return state.fail === 0 ? 0 : 1;
    },
  };
  return t;
}

// Runs a suite body and exits with its result, so `node tests/x.test.mjs`
// is a single self-contained check.
export async function runSuite(name, body) {
  const t = suite(name);
  try {
    await body(t);
  } catch (e) {
    t.ok(false, name + ':suite_threw', String((e && e.stack) || e));
  }
  process.exitCode = t.summary();
}
