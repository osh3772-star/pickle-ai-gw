// ai-gw · lib/notes.mjs
//
// The answer vault: every finished answer becomes an Obsidian-style note, and
// the vault keeps its own table of contents. Two readers must be served by the
// same layout — a person opening the folder in Obsidian, and an LLM that wants
// to quote a past answer without waking a browser.
//
// So the rules borrowed from Obsidian are the ones that pay for themselves with
// no app installed:
//   * YAML frontmatter — metadata an index can be rebuilt from, in one place
//     that a Markdown body does not confuse.
//   * [[wikilinks]] — a note's file name is its identity inside a month's MOC.
//   * one MOC note per month — the table of contents is a note, not a database.
//
// Layout (outRoot = AI_GW_OUT_DIR, default <ai-gw>/out):
//
//   notes/<YYYY-MM-DD>/<HHMMSS>-<provider>-<slug>.md   finished answers only
//   index/<YYYY-MM>.md                                 the month's MOC
//   index/notes.manifest.json                          machine index (see below)
//   failed/<...>.partial.md                            runs that died
//
// Why `notes/` and `failed/` are different trees: a scan of the answer vault
// must never have to tell a finished answer from debris. `failed/` is written by
// the run's error path and is never read by the index or the search.
//
// Why the manifest instead of reading notes for every lookup: an embedding
// index that arrives later needs (id, path, date, text) and nothing else. It
// can read notes.manifest.json, open note.path, and keep its vectors in its own
// `embeddings/` files keyed by note.id — no note moves, no note is rewritten,
// and this file stays the one place the note list is enumerated. Everything in
// the manifest is derived from the notes themselves, so `ai-gw-notes rebuild`
// can always regenerate it.
//
// What "the same" means — one rule, used by reuse and by search (2026-12-01,
// external audit GW-02):
//   * The question is text. Whitespace is layout: runs of spaces, tabs and
//     newlines collapse to one space and the ends are trimmed. Case is meaning:
//     `SELECT * FROM t` and `select * from t` are different questions to a
//     person reading code, so they are different questions here too. Two asks
//     are the same only when they match exactly after that collapsing.
//   * Labels are not text. `provider`, `model`, `reasoning` and `tags` name a
//     picker item or a generated token — `4 Neon`, `4-neon` and `4  NEON` are
//     one model — so those keys stay case-folded and punctuation-free (normKey).
//   * File names stay lowercase (slugify): a vault is read on case-insensitive
//     filesystems, where `Hello.md` and `hello.md` would be one file.
//
// Every write of a file another reader may open — a note, the manifest, a month
// MOC — goes through writeFileAtomic (temp file + rename(2)): a reader sees the
// old bytes or the new ones, never half of either (audit GW-03).

import { readFileSync, mkdirSync, readdirSync, existsSync, openSync, readSync, closeSync, unlinkSync, writeSync, fsyncSync, renameSync } from 'node:fs';
import { join, basename, relative, sep, dirname } from 'node:path';

export const NOTE_SCHEMA = 'note/1';
// 2: the manifest's `prompt` keeps its case (whitespace-only normalisation).
// A v1 manifest stored lowercased prompts, which cannot be un-lowered, so a
// reader that meets one falls back to the notes themselves instead of comparing
// against text it knows is lossy.
export const MANIFEST_VERSION = 2;
export const DEFAULT_MAX_AGE_S = 24 * 60 * 60;
export const SLUG_MAX = 40;
export const PROMPT_SHORT = 60;

// ------------------------------------------------------------------- strings

// What "the same prompt" means for reuse and search: whitespace (including
// newlines) is layout and collapses to one space, Unicode is NFC so two spellings
// of the same Hangul syllable are one string — and case is kept, because a code
// question changes meaning with it. Every comparison of a question goes through
// this one function; nothing else lowercases prompt text.
export function normPrompt(s) {
  return String(s == null ? '' : s).normalize('NFC').replace(/\s+/g, ' ').trim();
}

// What "the same model" means: `4 Neon`, `4-neon` and `4  NEON` are the same
// model as far as a page's picker is concerned — a label, not a question, so it
// is case-folded and stripped of the punctuation the picker varies on.
export function normKey(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]+/g, '');
}

// ------------------------------------------------------------- atomic writes

let atomicSeq = 0;

// Write a file so that no reader can ever see it half-written.
//
// writeFileSync opens with O_TRUNC: between that truncate and the last byte, a
// concurrent reader (a second ask looking for reuse, `notes search`, an
// embedding indexer, Obsidian with the folder open) sees a shorter or empty
// file — for the manifest that means JSON that does not parse, for a MOC a list
// that is missing its tail. The fix is the oldest one there is: write a sibling
// temp file, fsync it, then rename(2) it over the target. rename inside one
// directory is atomic, so the target always holds either the old bytes or the
// new bytes. A crash mid-write leaves only the temp file, which is removed here
// and ignored by every reader (its name starts with a dot).
export function writeFileAtomic(path, data, { mode = 0o600 } = {}) {
  const tmp = join(dirname(path), `.${basename(path)}.tmp-${process.pid}-${++atomicSeq}`);
  let fd = -1;
  try {
    fd = openSync(tmp, 'wx', mode);
    writeSync(fd, data);
    try { fsyncSync(fd); } catch {}
    closeSync(fd);
    fd = -1;
    renameSync(tmp, path);
    return path;
  } catch (e) {
    if (fd >= 0) { try { closeSync(fd); } catch {} }
    try { unlinkSync(tmp); } catch {}
    throw e;
  }
}

// One line, cut at n characters, with an ellipsis when cut. Newlines become
// spaces so a MOC entry stays one entry.
export function oneLine(s, n = PROMPT_SHORT) {
  const flat = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  if (chars.length <= n) return flat;
  return chars.slice(0, n).join('').trimEnd() + '…';
}

// File-name slug: lowercase, whitespace to '-', everything that is not a letter
// or digit dropped, capped at 40 characters. Korean keeps its letters (it is a
// letter, not punctuation) and loses only its spaces.
export function slugify(prompt, max = SLUG_MAX) {
  const core = slugCore(prompt, max);
  return core || 'note';
}

function slugCore(prompt, max = SLUG_MAX) {
  const flat = String(prompt == null ? '' : prompt).normalize('NFC').toLowerCase();
  const dashed = flat.replace(/\s+/g, '-').replace(/[^\p{L}\p{N}_-]+/gu, '').replace(/-+/g, '-');
  const trimmed = dashed.replace(/^-+|-+$/g, '');
  const chars = Array.from(trimmed).slice(0, max).join('').replace(/-+$/g, '');
  return chars;
}

function tagToken(s) {
  return slugCore(s, 24);
}

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'is', 'are', 'be', 'it', 'this', 'that',
  'for', 'with', 'on', 'at', 'as', 'by', 'from', 'me', 'my', 'you', 'your', 'please',
  'what', 'how', 'why', 'when', 'which', 'do', 'does', 'can', 'could', 'would', 'should',
  '해줘', '해주세요', '그리고', '그런데', '좀', '것', '수', '이', '그', '저', '좀',
]);

// A few words from the prompt, so a note is findable by what it was about even
// before full-text search is used. Deliberately small: tags are for grouping,
// not for re-stating the prompt.
export function promptWords(prompt, n = 3) {
  const out = [];
  const words = String(prompt == null ? '' : prompt).normalize('NFC').toLowerCase().split(/[^\p{L}\p{N}]+/u);
  for (const w of words) {
    if (w.length < 2 || STOPWORDS.has(w)) continue;
    const t = tagToken(w);
    if (!t || out.includes(t)) continue;
    out.push(t);
    if (out.length >= n) break;
  }
  return out;
}

export function buildTags({ provider, model, reasoning, prompt, extra = [] } = {}) {
  const out = [];
  const add = (s) => {
    const t = tagToken(s);
    if (t && !out.includes(t)) out.push(t);
  };
  add(provider);
  add(model);
  add(reasoning);
  for (const w of promptWords(prompt, 3)) add(w);
  for (const t of extra) add(t);
  return out.slice(0, 8);
}

// ------------------------------------------------------------------ yaml-ish
// A deliberately small YAML surface: flat `key: scalar`, inline `[a, b]` lists,
// double-quoted scalars via JSON. That is all this vault writes, so it is all
// the reader has to understand — and a prompt with a colon, a quote or a newline
// still round-trips exactly.
const BARE = /^[\p{L}\p{N}._:/+@-]+$/u;
const NOT_BARE = /^(?:true|false|null|yes|no|on|off|~|[-+]?\d+(?:\.\d+)?)$/i;

export function yamlScalar(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'boolean') return String(v);
  const s = String(v == null ? '' : v);
  if (s === '') return '""';
  if (BARE.test(s) && !NOT_BARE.test(s)) return s;
  return JSON.stringify(s);
}

function yamlList(values) {
  return '[' + values.map(yamlScalar).join(', ') + ']';
}

function parseYamlValue(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (s === '') return '';
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    return inner === '' ? [] : splitList(inner).map(parseYamlValue);
  }
  if (s.startsWith('"')) {
    try { return JSON.parse(s); } catch { return s; }
  }
  if (/^-?\d+$/.test(s)) return Number(s);
  if (s === 'true') return true;
  if (s === 'false') return false;
  return s;
}

function splitList(s) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      cur += c;
      if (c === '\\') { cur += s[++i] ?? ''; continue; }
      if (c === '"') quoted = false;
    } else if (c === '"') {
      quoted = true;
      cur += c;
    } else if (c === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += c;
    }
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter((x) => x !== '');
}

const FRONT_ORDER = ['id', 'type', 'month', 'notes', 'date', 'provider', 'model', 'reasoning', 'ms', 'chars', 'status', 'prompt', 'tags', 'source', 'schema'];

export function renderFrontmatter(meta) {
  const keys = [
    ...FRONT_ORDER.filter((k) => meta[k] !== undefined),
    ...Object.keys(meta).filter((k) => !FRONT_ORDER.includes(k) && meta[k] !== undefined),
  ];
  const lines = ['---'];
  for (const k of keys) {
    const v = meta[k];
    if (Array.isArray(v)) lines.push(`${k}: ${yamlList(v)}`);
    else lines.push(`${k}: ${yamlScalar(v)}`);
  }
  lines.push('---');
  return lines.join('\n');
}

export function renderNote(meta, body) {
  const text = String(body == null ? '' : body);
  return renderFrontmatter(meta) + '\n\n' + (text.endsWith('\n') ? text : text + '\n');
}

export function parseNote(text) {
  const s = String(text == null ? '' : text);
  if (!s.startsWith('---')) return { meta: {}, body: s, hasFrontmatter: false };
  const lines = s.split('\n');
  if (lines[0].replace(/\r$/, '') !== '---') return { meta: {}, body: s, hasFrontmatter: false };
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].replace(/\r$/, '') === '---') { end = i; break; }
  }
  if (end < 0) return { meta: {}, body: s, hasFrontmatter: false };
  const meta = {};
  for (let i = 1; i < end; i++) {
    const line = lines[i].replace(/\r$/, '');
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    if (!key) continue;
    meta[key] = parseYamlValue(line.slice(idx + 1));
  }
  const body = lines.slice(end + 1).join('\n').replace(/^\n+/, '');
  return { meta, body, hasFrontmatter: true };
}

// --------------------------------------------------------------------- time

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function ymd(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function hhmmss(d) {
  return `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

// Local time with its offset, so a note says when it was made in the zone the
// person was in — an ISO string without an offset is an invitation to misread.
export function isoLocal(d = new Date()) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${ymd(d)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

export function monthOf(meta, rel) {
  const d = String((meta && meta.date) || '');
  if (/^\d{4}-\d{2}/.test(d)) return d.slice(0, 7);
  const m = String(rel || '').match(/(\d{4}-\d{2})-\d{2}\//);
  if (m) return m[1];
  return 'undated';
}

// ------------------------------------------------------------------- vault

function toRel(outRoot, path) {
  return relative(outRoot, path).split(sep).join('/');
}

export function noteDir(outRoot, date = new Date()) {
  return join(outRoot, 'notes', ymd(date));
}

export function makeNoteStem({ at = new Date(), provider, prompt }) {
  return `${hhmmss(at)}-${provider}-${slugify(prompt)}`;
}

// The note path for this run. Uniqueness is settled here, before the browser is
// touched, so a second ask in the same second still gets its own note.
export function planNotePath({ outRoot, at = new Date(), provider, prompt }) {
  const dir = noteDir(outRoot, at);
  const stem = makeNoteStem({ at, provider, prompt });
  let name = stem + '.md';
  for (let n = 2; existsSync(join(dir, name)); n++) name = `${stem}-${n}.md`;
  return join(dir, name);
}

export function writeNote({
  outRoot,
  at = new Date(),
  provider,
  model,
  reasoning,
  ms = 0,
  chars = 0,
  status = 'ok',
  prompt,
  tags,
  source = 'ai-gw',
  body,
  path,
}) {
  const target = path || planNotePath({ outRoot, at, provider, prompt });
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const id = basename(target).replace(/\.md$/, '');
  const meta = {
    id,
    type: 'note',
    date: isoLocal(at),
    provider: String(provider || ''),
    model: String(model || ''),
    reasoning: String(reasoning || ''),
    ms: Number(ms) || 0,
    chars: Number(chars) || 0,
    status: String(status || 'ok'),
    prompt: oneLine(prompt, 4000),
    tags: Array.isArray(tags) ? tags : buildTags({ provider, model, reasoning, prompt }),
    source,
    schema: NOTE_SCHEMA,
  };
  writeFileAtomic(target, renderNote(meta, body), { mode: 0o600 });
  return { path: target, rel: toRel(outRoot, target), id, meta };
}

// Frontmatter only: a month MOC rebuild over a large vault must not read every
// answer body. The head read is 8 KB, which is far more than this writer emits;
// a note whose frontmatter somehow runs past it falls back to a full read.
export function readNoteHead(path, bytes = 8192) {
  let text = '';
  try {
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(bytes);
      const n = readSync(fd, buf, 0, bytes, 0);
      text = buf.subarray(0, n).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return { meta: {}, body: '', hasFrontmatter: false };
  }
  const parsed = parseNote(text);
  if (!parsed.hasFrontmatter && Buffer.byteLength(text, 'utf8') >= bytes - 4) {
    try { return parseNote(readFileSync(path, 'utf8')); } catch { return parsed; }
  }
  return parsed;
}

export function readNote(path) {
  const text = readFileSync(path, 'utf8');
  const parsed = parseNote(text);
  return { ...parsed, path, text };
}

// Every note, oldest first. A file without our frontmatter is not a note: it is
// left exactly where it is and skipped, which is what keeps a stray hand-written
// .md from breaking the index.
export function listNotes(outRoot) {
  const root = join(outRoot, 'notes');
  const out = [];
  if (!existsSync(root)) return out;
  const walk = (dir) => {
    let ents = [];
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (ent.name.startsWith('.')) continue;
      const p = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === 'failed') continue;
        walk(p);
        continue;
      }
      if (!ent.name.endsWith('.md')) continue;
      const head = readNoteHead(p);
      if (!head.hasFrontmatter || !head.meta || !head.meta.date) continue;
      out.push({ path: p, rel: toRel(outRoot, p), meta: head.meta });
    }
  };
  walk(root);
  out.sort((a, b) => {
    const da = String(a.meta.date || '');
    const db = String(b.meta.date || '');
    if (da !== db) return da < db ? -1 : 1;
    // Two notes in the same second are told apart by name without its extension,
    // so `x` comes before `x-2` (plain byte order on the full name would not).
    const ia = basename(a.rel).replace(/\.md$/, '');
    const ib = basename(b.rel).replace(/\.md$/, '');
    return ia < ib ? -1 : ia > ib ? 1 : 0;
  });
  return out;
}

// -------------------------------------------------------------------- index

export function manifestEntry(note) {
  const m = note.meta;
  return {
    id: basename(note.rel).replace(/\.md$/, ''),
    path: note.rel,
    date: String(m.date || ''),
    provider: String(m.provider || ''),
    model: String(m.model || ''),
    reasoning: String(m.reasoning || ''),
    status: String(m.status || ''),
    chars: Number(m.chars) || 0,
    tags: Array.isArray(m.tags) ? m.tags.map(String) : [],
    prompt: normPrompt(m.prompt),
    prompt_short: oneLine(m.prompt, PROMPT_SHORT),
  };
}

export function renderMoc(month, entries) {
  const meta = { type: 'moc', month, notes: entries.length, source: 'ai-gw' };
  const title = month === 'undated' ? '날짜 없는 노트' : `${month} 노트`;
  const lines = [renderFrontmatter(meta), '', `# ${title}`, ''];
  if (!entries.length) {
    lines.push('(아직 노트가 없습니다.)');
  } else {
    for (const e of entries) {
      lines.push(`- [[${e.id}]] — ${e.prompt_short}`);
    }
  }
  return lines.join('\n') + '\n';
}

// Idempotent by construction: everything is derived from the notes on disk, in
// a fixed order, with nothing time-dependent written out. Rebuild twice and the
// second run writes the same bytes back.
export function rebuildIndex({ outRoot } = {}) {
  if (!outRoot) throw new Error('rebuildIndex: outRoot required');
  const notes = listNotes(outRoot);
  const indexDir = join(outRoot, 'index');
  mkdirSync(indexDir, { recursive: true, mode: 0o700 });

  const entries = notes.map(manifestEntry);
  const months = new Map();
  for (const e of entries) {
    const month = String(e.date).slice(0, 7) || 'undated';
    if (!months.has(month)) months.set(month, []);
    months.get(month).push(e);
  }

  const manifest = {
    version: MANIFEST_VERSION,
    source: 'ai-gw',
    count: entries.length,
    notes: entries,
  };
  const manifestPath = join(indexDir, 'notes.manifest.json');
  writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });

  const mocPaths = [];
  for (const [month, list] of [...months.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const p = join(indexDir, `${month}.md`);
    writeFileAtomic(p, renderMoc(month, list), { mode: 0o600 });
    mocPaths.push(p);
  }

  // A month whose notes are all gone keeps no MOC: a stale table of contents is
  // worse than none, because it reads as evidence.
  const removed = [];
  const keep = new Set([...months.keys()].map((m) => `${m}.md`));
  let existing = [];
  try { existing = readdirSync(indexDir); } catch { existing = []; }
  for (const name of existing) {
    if (!/^\d{4}-\d{2}\.md$/.test(name)) continue;
    if (keep.has(name)) continue;
    try { unlinkSync(join(indexDir, name)); removed.push(name); } catch {}
  }

  return { count: entries.length, months: [...months.keys()], manifestPath, mocPaths, removed };
}

export function readManifest(outRoot) {
  try {
    const raw = readFileSync(join(outRoot, 'index', 'notes.manifest.json'), 'utf8');
    const m = JSON.parse(raw);
    if (!m || !Array.isArray(m.notes)) return null;
    return m;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- reuse

// "Have I answered exactly this before?" — asked before any browser is touched,
// because the point of the vault is that a cold start costs nothing when the
// answer already exists.
//
// A note qualifies only if the question, provider, model and reasoning all
// match, the note is an `ok` answer, and it is inside the age window. Among
// qualifying notes the newest wins: the same question asked again after the
// model changed its mind should give the newer answer, not the first one.
export function findReusableNote({ outRoot, provider, model, reasoning, prompt, maxAgeMs = DEFAULT_MAX_AGE_S * 1000, now = new Date() } = {}) {
  const want = {
    p: normPrompt(prompt),
    provider: normKey(provider),
    model: normKey(model),
    reasoning: normKey(reasoning),
  };
  if (!want.p) return null;

  let candidates = [];
  const manifest = readManifest(outRoot);
  // A manifest written by an older writer is not trusted for this comparison:
  // v1 stored `prompt` lowercased, so matching against it would answer a
  // question the vault was never asked in that form. Reading the notes instead
  // costs one head-read per note and is always right; the next rebuild upgrades
  // the manifest.
  const manifestUsable = !!(manifest && Number(manifest.version) >= MANIFEST_VERSION);
  if (manifestUsable) {
    candidates = manifest.notes
      .filter((n) => normKey(n.provider) === want.provider)
      .filter((n) => normKey(n.model) === want.model)
      .filter((n) => normKey(n.reasoning) === want.reasoning)
      .filter((n) => !n.status || n.status === 'ok')
      .filter((n) => normPrompt(n.prompt) === want.p)
      .map((n) => ({ path: join(outRoot, ...String(n.path).split('/')), rel: n.path, date: n.date, id: n.id }));
  } else {
    // No usable manifest (a vault written by hand, an index that was deleted, or
    // one from before MANIFEST_VERSION 2): fall back to the notes themselves
    // rather than reporting a miss.
    candidates = listNotes(outRoot)
      .filter((n) => normKey(n.meta.provider) === want.provider)
      .filter((n) => normKey(n.meta.model) === want.model)
      .filter((n) => normKey(n.meta.reasoning) === want.reasoning)
      .filter((n) => String(n.meta.status || 'ok') === 'ok')
      .filter((n) => normPrompt(n.meta.prompt) === want.p)
      .map((n) => ({ path: n.path, rel: n.rel, date: n.meta.date, id: basename(n.rel).replace(/\.md$/, '') }));
  }

  const maxAge = Number(maxAgeMs);
  if (maxAge <= 0) return null;
  const nowMs = now.getTime();
  candidates.sort((a, b) => {
    const da = String(a.date);
    const db = String(b.date);
    if (da !== db) return da < db ? 1 : -1;
    // Same second: the higher id (the `-2` twin) is the later write.
    return String(a.id) < String(b.id) ? 1 : String(a.id) > String(b.id) ? -1 : 0;
  });
  for (const c of candidates) {
    const t = Date.parse(c.date);
    if (!Number.isFinite(t)) continue;
    const age = nowMs - t;
    if (age > maxAge) continue;
    let note = null;
    try { note = readNote(c.path); } catch { continue; }
    if (!note.hasFrontmatter) continue;
    return { ...c, meta: note.meta, body: note.body, ageMs: Math.max(0, age) };
  }
  return null;
}

// ------------------------------------------------------------------- search

// Index of the closing `---` line, or -1 when there is no frontmatter.
function closingFence(lines) {
  if (!lines.length || lines[0].replace(/\r$/, '') !== '---') return -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].replace(/\r$/, '') === '---') return i;
  }
  return -1;
}

export function searchNotes({ outRoot, query, tags = [], limit = 20, perNote = 3, snippet = 160 } = {}) {  // Terms are the query's own words, case and all: the same rule as reuse
  // (normPrompt). Whitespace separates, so a run of spaces is one boundary.
  const terms = normPrompt(query).split(' ').filter(Boolean);
  if (!terms.length) return { error: 'empty_query', terms, scanned: 0, hits: [], total: 0 };
  // Tags are labels, not text: `--tag 4-NEON` and `4-neon` are the same tag.
  const wantTags = tags.map((t) => String(t).toLowerCase()).filter(Boolean);

  const notes = listNotes(outRoot);
  const hits = [];
  let scanned = 0;
  for (const n of notes) {
    scanned++;
    const noteTags = (Array.isArray(n.meta.tags) ? n.meta.tags : []).map((t) => String(t).toLowerCase());
    if (wantTags.some((t) => !noteTags.includes(t))) continue;
    let text = '';
    try { text = readFileSync(n.path, 'utf8'); } catch { continue; }
    if (terms.some((t) => !text.includes(t))) continue; // every term must be there
    const lines = text.split('\n');
    const fence = closingFence(lines);
    const bodyStart = fence >= 0 ? fence + 1 : 0;
    const matched = [];
    // Body lines first: a snippet of the answer is what a person (or a model
    // quoting it) wants, and a frontmatter hit on `model:` is little use twice.
    // Frontmatter is still scanned when the body has nothing to show.
    for (const range of [[bodyStart, lines.length], [0, bodyStart]]) {
      for (let i = range[0]; i < range[1] && matched.length < perNote; i++) {
        if (!terms.some((t) => lines[i].includes(t))) continue;
        matched.push({ line: i + 1, text: oneLine(lines[i], snippet) });
      }
      if (matched.length >= perNote) break;
    }
    hits.push({ ...n, matched });
  }

  // Newest first: a person searching past answers usually wants the last word.
  hits.sort((a, b) => (String(a.meta.date) < String(b.meta.date) ? 1 : String(a.meta.date) > String(b.meta.date) ? -1 : 0));
  return {
    query: String(query),
    terms,
    scanned,
    total: hits.length,
    shown: Math.min(hits.length, limit),
    hits: hits.slice(0, Math.max(1, limit)),
  };
}

// Quiet text, made for a model to read and quote: no boxes, no colour, one
// block per hit, and the paths are relative to the vault so they stay stable.
export function formatSearch(result) {
  if (result.error) return `notes/search error=${result.error}`;
  const head = `notes/search q=${yamlScalar(result.query || result.terms.join(' '))} terms=${result.terms.length} scanned=${result.scanned} hits=${result.total}`;
  const out = [head];
  for (const h of result.hits) {
    const m = h.meta;
    out.push(`path: ${h.rel}`);
    out.push(`date: ${m.date} provider=${m.provider} model=${m.model} reasoning=${m.reasoning} status=${m.status}`);
    out.push(`prompt: ${oneLine(m.prompt, 160)}`);
    for (const x of h.matched) out.push(`line ${x.line}: ${x.text}`);
    out.push('');
  }
  out.push(`status=ok hits=${result.total} scanned=${result.scanned}`);
  return out.join('\n');
}

// -------------------------------------------------------------- out helpers

// Text from a run that died never lands next to finished answers. Inside the
// vault that means <root>/failed/, not notes/<date>/failed/, so `notes/` holds
// only notes and one wildcard in a shell never mixes the two.
export function failedPathFor(outPath, { suffix = '', outRoot } = {}) {
  const name = basename(outPath).replace(/\.md$/, '') + suffix + '.md';
  if (outRoot) {
    const notesRoot = join(outRoot, 'notes') + sep;
    if (outPath.startsWith(notesRoot)) return join(outRoot, 'failed', name);
  }
  return join(outPath, '..', 'failed', name);
}
