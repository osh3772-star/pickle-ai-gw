// ai-gw · lib/netpost.mjs — "did the app actually ask Gemini to generate?"
//
// The failure this answers (19th loop, 2026-12-01): the composer empties and the
// stop button paints, but the app never issues its generation request. Measured
// live by the 18th-loop investigation: a 16,000자 paste left the editor at
// 16,000 chars, the send button pressed, the stop button on from 0.98s for
// 120s — and ZERO `batchexecute` POSTs carrying `rpcids=ESY5D`, no conversation
// created, no `model-response`. The same text inserted with Input.insertText
// issued the POST at 7.4s and answered at 9.3s. So the stop button is a LOCAL
// paint on send, not evidence that anything left the page.
//
// The gateway reads the browser's own network events: pickle-ultra's daemon
// page object exposes `cdp(method, params)` and `events()`, so the adapter can
// enable the CDP Network domain on the tab it already drives and count the
// requests the app made — no change to pickle-ultra, nothing injected into the
// page, nothing written anywhere (`Network.enable` is per CDP session and dies
// with the tab).
//
// What counts as a generation request, deliberately in the SAFE direction:
//
//   * `POST` only (a GET of the same URL is not a generation),
//   * URL on one of the app's generation endpoints (`batchexecute` today,
//     `StreamGenerate` / `GenerateContent` in earlier builds),
//   * the `rpcids` hint is recorded but does NOT filter the count: an unknown
//     RPC id (Google rotates them) is still counted as a generation POST. A
//     false positive costs a missed automatic re-send (the run times out and
//     the person can ask again); a false negative would re-send a prompt that
//     is really being answered — the same question twice in their chat.
//
// Everything here is pure and self-contained (no imports) because the counting
// half is serialised into the daemon-side completion script with toString(),
// the same way adapters/gemini-page.mjs functions reach the page.

// Endpoints the Gemini web app uses to ask for an answer. Matched on the whole
// URL; the app builds them as /_/BardChatUi/data/batchexecute?rpcids=…&…
export const GEN_POST_RE = /(?:\/batchexecute|StreamGenerate|GenerateContent|BardFrontendService)/i;

// RPC ids measured live to be the answer request (2026-12-01). Reported only:
// the count does not depend on this list (see the header).
export const GEN_RPCIDS = ['ESY5D'];

// How many RPC ids a report carries before it is truncated (stderr/JSON).
export const MAX_RPCS = 6;

export function rpcIdOf(url) {
  const m = String(url == null ? '' : url).match(/[?&]rpcids=([^&]+)/);
  return m ? m[1] : '';
}

// One CDP `Network.requestWillBeSent` request → a generation record, or null.
// Self-contained: called from this module and from the daemon-side script.
export function classifyGenerationPost(request) {
  const req = request || {};
  const url = String(req.url == null ? '' : req.url);
  const method = String(req.method == null ? '' : req.method).toUpperCase();
  if (method !== 'POST') return null;
  if (!GEN_POST_RE.test(url)) return null;
  const rpc = rpcIdOf(url);
  return {
    endpoint: url.split('?')[0].slice(-60),
    rpc: rpc,
    known: !rpc || GEN_RPCIDS.indexOf(rpc) >= 0,
    post_len: req.postData ? String(req.postData).length : 0,
  };
}

// Fold a batch of CDP events into an accumulator. Returns the same shape every
// time so a caller can merge batches: {requests, gen, rpcs, unknown_rpcs,
// endpoints}. `requests` counts every requestWillBeSent seen (the liveness
// figure: a page that made no request at all is a page that did nothing).
export function countGenerationPosts(events, acc) {
  const out = acc && typeof acc === 'object'
    ? {
        requests: Number(acc.requests) || 0,
        gen: Number(acc.gen) || 0,
        rpcs: Array.isArray(acc.rpcs) ? acc.rpcs.slice() : [],
        unknown_rpcs: Array.isArray(acc.unknown_rpcs) ? acc.unknown_rpcs.slice() : [],
        endpoints: Array.isArray(acc.endpoints) ? acc.endpoints.slice() : [],
      }
    : { requests: 0, gen: 0, rpcs: [], unknown_rpcs: [], endpoints: [] };
  const list = Array.isArray(events) ? events : [];
  for (let i = 0; i < list.length; i++) {
    const ev = list[i];
    if (!ev || ev.method !== 'Network.requestWillBeSent') continue;
    out.requests++;
    const g = classifyGenerationPost(ev.params && ev.params.request);
    if (!g) continue;
    out.gen++;
    if (g.rpc && out.rpcs.indexOf(g.rpc) < 0 && out.rpcs.length < MAX_RPCS) out.rpcs.push(g.rpc);
    if (!g.known && g.rpc && out.unknown_rpcs.indexOf(g.rpc) < 0 && out.unknown_rpcs.length < MAX_RPCS) out.unknown_rpcs.push(g.rpc);
    if (g.endpoint && out.endpoints.indexOf(g.endpoint) < 0 && out.endpoints.length < MAX_RPCS) out.endpoints.push(g.endpoint);
  }
  return out;
}

// The JSON/stderr shape for a network verdict. `on: 0` means the daemon could
// not be watched at all (no page.cdp/events, or Network.enable failed) and the
// caller must fall back to the pre-P6 rules.
export function netSummary(net, acc) {
  const a = acc || {};
  const on = !!(net && net.on);
  return {
    net_on: on ? 1 : 0,
    ...(on ? {} : { net_off_reason: (net && net.reason) || 'unavailable' }),
    gen_posts: Number(a.gen) || 0,
    net_requests: Number(a.requests) || 0,
    ...(a.rpcs && a.rpcs.length ? { gen_rpcs: a.rpcs.join(',') } : {}),
    ...(a.unknown_rpcs && a.unknown_rpcs.length ? { gen_rpcs_unknown: a.unknown_rpcs.join(',') } : {}),
  };
}

// Could a prompt that left NO turn, NO text and NO generation POST still be
// alive? With the Network domain watched, no: `gen_posts === 0` is the proof
// the app threw the send away, whatever its stop button paints. Unwatched, the
// old rule stands — an unexplained stop button is left alone.
export function promptDropped({ netOn = false, genPosts = 0, grew = false, stopSeen = false, waitedMs = 0, dropMs = 20000 } = {}) {
  if (grew) return false;
  if (Number(waitedMs) < Math.max(0, Number(dropMs) || 0)) return false;
  if (netOn) return Number(genPosts) === 0;
  return !stopSeen;
}

// Could this rung still produce anything? A rung that has painted no
// model-response element (`turns`), no response (`responses`) and no characters
// after its stall window is dead for THIS mode — measured live 2026-12-05 on
// `4 Neon`: `turns: 0, responses: 0, chars: 0` for 107 s while ESY5D was on the
// wire, versus the app's own error card at ~3 s and a working `4 Hydrogen` turn
// at ~2 s. It is deliberately NOT a re-send rule: the request may still be open
// server-side, so nothing is sent again in the same conversation — the caller
// moves to the next rung (a new chat on another model). `gen_posts` therefore
// plays no part here, unlike promptDropped().
export function promptStalled({ turns = 0, responses = 0, chars = 0, waitedMs = 0, stallMs = 45000 } = {}) {
  if (Number(turns) > 0 || Number(responses) > 0 || Number(chars) > 0) return false;
  return Number(waitedMs) >= Math.max(0, Number(stallMs) || 0);
}

// The sentence the person gets when the fake stop state had to be cleared
// before a re-send (stderr, once per run).
export const STALE_STOP_NOTE =
  'ai-gw: 중지 버튼만 켜져 있고 생성 요청(POST)은 0건이었다 — 앱이 보낸 척한 상태를 정리하고 다시 보낸다';

export function netStatusDetail(net) {
  return { net_on: net && net.on ? 1 : 0, net_reason: (net && net.reason) || '' };
}

// Guard for callers that only have a detail object (reask): the network numbers
// are optional, and a missing field is "not measured", never "zero measured".
export function genPostsOf(detail) {
  const d = detail || {};
  const v = Number(d.gen_posts);
  return Number.isFinite(v) && v > 0 ? v : 0;
}
