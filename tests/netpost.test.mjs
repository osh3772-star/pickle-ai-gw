// ai-gw · tests/netpost.test.mjs — the P6 rule, without a browser.
//
// Two questions, both answered here:
//   1. what counts as "the app asked Gemini for an answer"? (a POST on the
//      generation endpoints; GET/telemetry/other hosts do not)
//   2. when may a send with no visible trace be called dropped? (never if the
//      page grew; measured-zero generation POSTs overrule a painted stop
//      button, and without network evidence the old rule stands)
//
// The live shapes these assert come from the 18th-loop investigation
// (2026-12-01): `POST /_/BardChatUi/data/batchexecute?rpcids=ESY5D` on a real
// send, and the same 16,000자 pasted a different way producing none at all
// while the stop button stayed on for 120s.
import { runSuite } from './lib/assert.mjs';
import {
  GEN_POST_RE,
  GEN_RPCIDS,
  rpcIdOf,
  classifyGenerationPost,
  countGenerationPosts,
  promptDropped,
  netSummary,
  STALE_STOP_NOTE,
} from '../lib/netpost.mjs';

const GEN_URL = 'https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=ESY5D&source-path=%2Fapp&rt=c';
const req = (over = {}) => ({ url: GEN_URL, method: 'POST', postData: 'f.req=%5B%5B%5B%22ESY5D%22%5D%5D%5D', ...over });
const ev = (request, method = 'Network.requestWillBeSent') => ({ method, params: { request } });

await runSuite('netpost', async (t) => {
  // ---------------------------------------------------------------- the POST
  t.eq(rpcIdOf(GEN_URL), 'ESY5D', 'rpc: read from the URL');
  t.eq(rpcIdOf('https://gemini.google.com/app'), '', 'rpc: absent is empty');
  t.eq(rpcIdOf(null), '', 'rpc: null is empty');

  const g = classifyGenerationPost(req());
  t.ok(!!g, 'post: the live batchexecute POST is a generation request');
  t.eq(g && g.rpc, 'ESY5D', 'post: rpc id recorded');
  t.eq(g && g.known, true, 'post: ESY5D is a known generation rpc id');
  t.ok(g && g.post_len > 0, 'post: body length recorded', 'post_len=' + (g && g.post_len));
  t.ok(g && /batchexecute/.test(g.endpoint), 'post: endpoint recorded', g && g.endpoint);

  t.eq(classifyGenerationPost(req({ method: 'GET' })), null, 'post: a GET of the same URL is not a send');
  t.eq(classifyGenerationPost(req({ url: 'https://accounts.google.com/signin/v2/identifier', method: 'POST' })), null, 'post: another host is not a send');
  t.ok(!!classifyGenerationPost(req({ url: 'https://gemini.google.com/_/BardChatUi/data/batchexecute' })), 'post: no rpcids query still counts (unknown id is not a veto)');
  t.ok(!!classifyGenerationPost(req({ url: 'https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?bl=boq' })), 'post: older StreamGenerate endpoint counts');
  t.ok(!!classifyGenerationPost(req({ url: 'https://example.com/v1/GenerateContent' })), 'post: GenerateContent endpoint counts');
  t.eq(classifyGenerationPost(req({ url: 'https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=zzTOP', method: 'POST' })).known, false, 'post: an unknown rpc id is flagged, not dropped');
  t.eq(classifyGenerationPost(null), null, 'post: null request is nothing');
  t.eq(classifyGenerationPost({}), null, 'post: empty request is nothing');
  t.eq(classifyGenerationPost({ method: 'post', url: GEN_URL }).rpc, 'ESY5D', 'post: lowercase method still a POST');

  t.ok(GEN_POST_RE.test(GEN_URL), 're: matches the live URL');
  t.ok(!GEN_POST_RE.test('https://gemini.google.com/app'), 're: does not match the app shell');
  t.ok(GEN_RPCIDS.indexOf('ESY5D') >= 0, 'rpcids: ESY5D is documented as the measured answer request');

  // ---------------------------------------------------------------- counting
  let acc = countGenerationPosts([
    ev(req()),
    ev({ url: 'https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=abc123', method: 'POST' }),
    ev({ url: 'https://gemini.google.com/app', method: 'GET' }),
    { method: 'Network.responseReceived', params: { response: { url: GEN_URL, status: 200 } } },
    { method: 'Page.loadEventFired', params: {} },
    null,
    { method: 'Network.requestWillBeSent' },
  ]);
  t.eq(acc.gen, 2, 'count: two generation POSTs');
  t.eq(acc.requests, 4, 'count: every requestWillBeSent counts, params or not', 'requests=' + acc.requests);
  t.eq(acc.rpcs.indexOf('ESY5D') >= 0, true, 'count: ESY5D listed');
  t.eq(acc.unknown_rpcs.indexOf('abc123') >= 0, true, 'count: the unknown rpc id is listed for the report');

  acc = countGenerationPosts([], acc);
  t.eq(acc.gen, 2, 'count: an empty batch keeps the running total');
  acc = countGenerationPosts([ev(req())], acc);
  t.eq(acc.gen, 3, 'count: batches merge');
  t.eq(countGenerationPosts(null).gen, 0, 'count: null is zero');
  t.eq(countGenerationPosts('nope').requests, 0, 'count: a string is zero');

  // ------------------------------------------------------------------ verdict
  t.eq(promptDropped({ netOn: true, genPosts: 0, grew: false, stopSeen: true, waitedMs: 20000, dropMs: 20000 }), true, 'drop: no POST + painted stop is the fake busy');
  t.eq(promptDropped({ netOn: true, genPosts: 0, grew: false, stopSeen: true, waitedMs: 19000, dropMs: 20000 }), false, 'drop: not before the window');
  t.eq(promptDropped({ netOn: true, genPosts: 1, grew: false, stopSeen: true, waitedMs: 60000, dropMs: 20000 }), false, 'drop: a real POST is never a drop, however quiet the page');
  t.eq(promptDropped({ netOn: true, genPosts: 0, grew: true, stopSeen: true, waitedMs: 60000, dropMs: 20000 }), false, 'drop: a turn or text means it started');
  t.eq(promptDropped({ netOn: false, genPosts: 0, grew: false, stopSeen: true, waitedMs: 60000, dropMs: 20000 }), false, 'drop: without network evidence a painted stop is left alone');
  t.eq(promptDropped({ netOn: false, genPosts: 0, grew: false, stopSeen: false, waitedMs: 20000, dropMs: 20000 }), true, 'drop: pre-P6 rule still drops a silently empty page');
  t.eq(promptDropped({}), false, 'drop: no facts, no drop');

  const on = netSummary({ on: true }, { gen: 2, requests: 7, rpcs: ['ESY5D'], unknown_rpcs: [] });
  t.eq(on.net_on, 1, 'summary: watched');
  t.eq(on.gen_posts, 2, 'summary: generation posts');
  t.eq(on.net_requests, 7, 'summary: requests');
  t.eq(on.gen_rpcs, 'ESY5D', 'summary: rpc ids joined');
  t.eq(on.gen_rpcs_unknown, undefined, 'summary: no unknown rpcs reported');
  const off = netSummary({ on: false, reason: 'no_cdp' }, { gen: 0, requests: 0 });
  t.eq(off.net_on, 0, 'summary: unwatched');
  t.eq(off.net_off_reason, 'no_cdp', 'summary: and why');
  t.eq(off.gen_posts, 0, 'summary: zero posts, but net_on says it means nothing');

  t.ok(!/\n/.test(STALE_STOP_NOTE), 'note: one line');
  t.ok(/POST/.test(STALE_STOP_NOTE) && /다시 보낸다/.test(STALE_STOP_NOTE), 'note: names the evidence and the action', STALE_STOP_NOTE.slice(0, 60));
});
