// ai-gw · tests/notes.test.mjs — the answer vault: note format, index, search, reuse.
//
// Everything here is offline: a temp vault, notes written by the same writer the
// ask path uses, and the index/search/reuse readers pointed at it. What is being
// pinned down is the contract another reader (a person in Obsidian, an LLM
// quoting a past answer, a future embedding index) depends on.
import { join } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { runSuite } from './lib/assert.mjs';
import { tempDir, cleanup, readIf } from './lib/harness.mjs';
import {
  buildTags,
  failedPathFor,
  findReusableNote,
  formatSearch,
  isoLocal,
  normPrompt,
  parseNote,
  planNotePath,
  promptWords,
  rebuildIndex,
  readManifest,
  renderNote,
  searchNotes,
  slugify,
  writeNote,
  yamlScalar,
} from '../lib/notes.mjs';

const BODY = ['## 핵심 요약', '', '이 답변은 **테스트**용입니다.', '', '- 첫 항목', ''].join('\n');

function noteAt(root, { at, prompt = '질문', provider = 'gemini', model = '4-neon', reasoning = 'high', status = 'ok', body = BODY, chars = 42 } = {}) {
  return writeNote({ outRoot: root, at, provider, model, reasoning, ms: 1234, chars, status, prompt, body });
}

await runSuite('notes', async (t) => {
  // ------------------------------------------------------------- slug rules
  t.eq(slugify('  Hello, World!  '), 'hello-world', 'slug: lowercase, whitespace to hyphen, punctuation dropped');
  t.eq(slugify('한글 질문입니다'), '한글-질문입니다', 'slug: Korean letters kept, spaces become hyphens');
  t.eq(slugify('   ...   '), 'note', 'slug: nothing usable falls back to note');
  t.eq(slugify(''), 'note', 'slug: empty prompt falls back to note');
  t.eq(Array.from(slugify('가나다라마바사아자차카타파하'.repeat(8))).length, 40, 'slug: capped at 40 characters');
  t.ok(slugify('a '.repeat(30) + '끝').length <= 40, 'slug: cap holds after trailing hyphen trim');
  t.notContains(slugify('a'.repeat(39) + '  b'), ' ', 'slug: no spaces survive');
  t.eq(slugify('Hello\tWorld\nAgain'), 'hello-world-again', 'slug: tabs and newlines are whitespace too');
  t.eq(slugify('C++ / Node.js'), 'c-nodejs', 'slug: symbols inside words are dropped, not hyphenated');
  t.eq(slugify('a'.repeat(50)), 'a'.repeat(40), 'slug: long word truncated');

  // ------------------------------------------------------------ frontmatter
  const nasty = '질문: "따옴표"와 \'홑따옴표\' 그리고\n둘째 줄\t탭';
  const meta = {
    id: 'x', type: 'note', date: isoLocal(new Date(2026, 10, 30, 21, 15, 1)),
    provider: 'gemini', model: '4 Neon', reasoning: 'high', ms: 10, chars: 20,
    status: 'ok', prompt: nasty, tags: ['gemini', '4-neon', '질문'], source: 'ai-gw', schema: 'note/1',
  };
  const rendered = renderNote(meta, BODY);
  t.eq(rendered.split('\n')[0], '---', 'frontmatter: opens with ---');
  t.eq(rendered.split('\n').filter((l) => l === '---').length, 2, 'frontmatter: exactly two fences');
  const back = parseNote(rendered);
  t.eq(back.meta.prompt, nasty, 'frontmatter: prompt survives colon/quote/newline exactly');
  t.eq(back.body, BODY, 'frontmatter: body round-trips');
  t.eq(back.meta.model, '4 Neon', 'frontmatter: quoted model round-trips');
  t.eq(back.meta.ms, 10, 'frontmatter: number stays a number');
  t.eq(back.meta.tags, ['gemini', '4-neon', '질문'], 'frontmatter: inline tag list round-trips');
  t.eq(back.meta.date, '2026-11-30T21:15:01+09:00', 'frontmatter: ISO date with offset');
  t.contains(rendered, 'prompt: "', 'frontmatter: a prompt with a colon is quoted');
  t.eq(yamlScalar('plain'), 'plain', 'yaml: bare word stays bare');
  t.eq(yamlScalar('two words'), '"two words"', 'yaml: spaces force quotes');
  t.eq(yamlScalar('a: b'), '"a: b"', 'yaml: colon forces quotes');
  t.eq(yamlScalar('say "hi"'), '"say \\"hi\\""', 'yaml: inner quotes are escaped');
  t.eq(yamlScalar('line1\nline2'), '"line1\\nline2"', 'yaml: newline becomes an escape');
  t.eq(yamlScalar(''), '""', 'yaml: empty string is explicit');
  t.eq(yamlScalar('true'), '"true"', 'yaml: a word that reads as a boolean is quoted');
  t.eq(parseNote('no frontmatter here').hasFrontmatter, false, 'parse: plain text is not a note');
  t.eq(parseNote('---\nid: a\n').hasFrontmatter, false, 'parse: an unclosed fence is not a note');

  // ------------------------------------------------------------------ tags
  const tags = buildTags({ provider: 'gemini', model: '4 Neon', reasoning: 'high', prompt: '파싱 결과를 표로 정리해줘' });
  t.eq(tags.slice(0, 3), ['gemini', '4-neon', 'high'], 'tags: provider, model, reasoning first');
  t.ok(tags.includes('파싱'), 'tags: a prompt word is picked up', JSON.stringify(tags));
  t.ok(tags.indexOf('gemini') === tags.lastIndexOf('gemini'), 'tags: no duplicates');
  t.ok(buildTags({ provider: 'gemini', prompt: 'a b c d e f g h i j' }).length <= 8, 'tags: capped');
  t.eq(promptWords('그리고 좀 해줘', 3), [], 'tags: stopwords are skipped');

  // ------------------------------------------------------------- note files
  const dir = tempDir('ai-gw-notes-');
  try {
    const at = new Date(2026, 10, 30, 21, 15, 1);
    const n = noteAt(dir, { at, prompt: '  Hello, World!  ' });
    t.eq(n.rel, 'notes/2026-11-30/211501-gemini-hello-world.md', 'note: <date>/<HHMMSS>-<provider>-<slug>.md');
    t.ok(existsSync(n.path), 'note: file written');
    t.contains(readIf(n.path), 'date: 2026-11-30T21:15:01+09:00', 'note: frontmatter date is the run time');
    t.contains(readIf(n.path), 'source: ai-gw', 'note: source recorded');
    t.contains(readIf(n.path), 'status: ok', 'note: status recorded');
    t.eq(parseNote(readIf(n.path)).body, BODY, 'note: body is the answer, untouched');

    // Same second, same prompt → a second note, not an overwrite.
    const twin = noteAt(dir, { at, prompt: '  Hello, World!  ' });
    t.eq(twin.rel, 'notes/2026-11-30/211501-gemini-hello-world-2.md', 'note: collision gets a suffix');
    t.ne(twin.path, n.path, 'note: collision does not overwrite');
    t.eq(planNotePath({ outRoot: dir, at, provider: 'gemini', prompt: 'Hello, World!' }).includes('hello-world-3.md'), true, 'note: the next free name is planned');

    // ------------------------------------------------------------- index
    const at2 = new Date(2026, 10, 30, 22, 0, 0);
    const at3 = new Date(2026, 11, 1, 9, 30, 0);
    noteAt(dir, { at: at2, prompt: '다른 질문: 표로 정리', model: '2.5 Pro', body: '## 요약\n\n표로 정리한 본문\n' });
    noteAt(dir, { at: at3, prompt: '12월 첫 노트' });

    const i1 = rebuildIndex({ outRoot: dir });
    t.eq(i1.count, 4, 'index: every note counted');
    t.eq(i1.months, ['2026-11', '2026-12'], 'index: one bucket per month');
    t.ok(existsSync(join(dir, 'index', '2026-11.md')), 'index: November MOC written');
    t.ok(existsSync(join(dir, 'index', '2026-12.md')), 'index: December MOC written');

    const moc = readIf(join(dir, 'index', '2026-11.md'));
    t.eq(moc.split('\n').filter((l) => l.startsWith('- [[')).length, 3, 'index: one line per November note');
    t.contains(moc, '[[211501-gemini-hello-world]] — Hello, World!', 'index: wikilink plus prompt summary');
    t.eq(moc.indexOf('[[' + '211501-gemini-hello-world]]') < moc.indexOf('[[' + '211501-gemini-hello-world-2]]'), true, 'index: same-second notes ordered by name');
    t.contains(moc, 'notes: 3', 'index: MOC counts its own notes');
    t.contains(moc, 'type: moc', 'index: the MOC is a note too');

    const manifest = readManifest(dir);
    t.eq(manifest.count, 4, 'manifest: count');
    t.eq(manifest.version, 1, 'manifest: versioned');
    const first = manifest.notes[0];
    t.eq(Object.keys(first).sort(), ['chars', 'date', 'id', 'model', 'path', 'prompt', 'prompt_short', 'provider', 'reasoning', 'status', 'tags'].sort(), 'manifest: entry has the fields a later index needs');
    t.eq(first.id, '211501-gemini-hello-world', 'manifest: id is the file name');
    t.eq(first.path, 'notes/2026-11-30/211501-gemini-hello-world.md', 'manifest: path is relative to the vault');
    t.eq(first.prompt, 'hello, world!', 'manifest: prompt is the normalised question');
    t.eq(first.prompt_short, 'Hello, World!', 'manifest: short prompt keeps its case');
    t.ok(manifest.notes.every((x) => typeof x.date === 'string' && x.date.length >= 10), 'manifest: every entry dated');

    // idempotent: same notes → same bytes.
    const before = readFileSync(join(dir, 'index', 'notes.manifest.json'), 'utf8');
    const mocBefore = readIf(join(dir, 'index', '2026-11.md'));
    const i2 = rebuildIndex({ outRoot: dir });
    t.eq(i2.count, 4, 'rebuild: same count');
    t.eq(readFileSync(join(dir, 'index', 'notes.manifest.json'), 'utf8'), before, 'rebuild: manifest bytes identical');
    t.eq(readIf(join(dir, 'index', '2026-11.md')), mocBefore, 'rebuild: MOC bytes identical');
    t.eq(i2.removed.length, 0, 'rebuild: nothing to remove');

    // A file that is not one of our notes is left alone and never indexed.
    const notesDay = join(dir, 'notes', '2026-11-30');
    writeFileSync(join(notesDay, 'scratch.md'), '# 손으로 쓴 메모\n');
    mkdirSync(join(dir, 'notes', 'failed'), { recursive: true });
    writeFileSync(join(dir, 'notes', 'failed', 'dead.md'), '---\ndate: 2026-11-30T00:00:00+09:00\n---\n죽은 실행\n');
    const i3 = rebuildIndex({ outRoot: dir });
    t.eq(i3.count, 4, 'index: stray md and failed/ are not notes');
    t.contains(readIf(join(notesDay, 'scratch.md')), '손으로 쓴 메모', 'index: the stray file is untouched');

    // A month whose notes disappear loses its MOC.
    cleanup(join(dir, 'notes', '2026-12-01'));
    const i4 = rebuildIndex({ outRoot: dir });
    t.eq(i4.count, 3, 'reindex: deleted note is gone from the count');
    t.eq(i4.removed, ['2026-12.md'], 'reindex: stale month MOC removed');
    t.ok(!existsSync(join(dir, 'index', '2026-12.md')), 'reindex: stale MOC file gone');

    // ------------------------------------------------------------ search
    const hit = searchNotes({ outRoot: dir, query: 'Hello' });
    t.eq(searchNotes({ outRoot: dir, query: 'Hello' }).total, 2, 'search: case-insensitive, both twins found');
    t.eq(hit.scanned, 3, 'search: scanned every note');
    t.eq(hit.hits[0].rel.includes('hello-world'), true, 'search: hit carries the path');
    t.ok(hit.hits[0].matched.length >= 1 && hit.hits[0].matched[0].line > 0, 'search: snippet has a line number');
    t.contains(hit.hits[0].matched[0].text, 'hello', 'search: snippet is the matching line');

    t.eq(searchNotes({ outRoot: dir, query: '없는단어' }).total, 0, 'search: miss is zero hits, not an error');
    const pref = searchNotes({ outRoot: dir, query: '표로' });
    t.eq(pref.total, 1, 'search: prompt hit also matches');
    t.eq(pref.hits[0].matched[0].text, '표로 정리한 본문', 'search: a body line is quoted before a frontmatter line');
    t.eq(searchNotes({ outRoot: dir, query: 'schema' }).hits[0].matched[0].text, 'schema: note/1', 'search: frontmatter is still searched when the body has nothing');
    t.eq(searchNotes({ outRoot: dir, query: '표로 정리' }).total, 1, 'search: Korean query works');
    t.eq(searchNotes({ outRoot: dir, query: '표로 없는단어' }).total, 0, 'search: every term must match (AND)');
    t.eq(searchNotes({ outRoot: dir, query: '표로 정리', tags: ['25-pro'] }).total, 1, 'search: tag filter narrows');
    t.eq(searchNotes({ outRoot: dir, query: '표로 정리', tags: ['4-neon'] }).total, 0, 'search: tag filter excludes');
    t.eq(searchNotes({ outRoot: dir, query: 'Hello', limit: 1 }).hits.length, 1, 'search: limit caps the output');
    t.eq(searchNotes({ outRoot: dir, query: 'Hello', limit: 1 }).total, 2, 'search: limit does not lie about the total');
    t.eq(searchNotes({ outRoot: dir, query: '   ' }).error, 'empty_query', 'search: blank query is an error');

    const text = formatSearch(hit);
    t.contains(text, 'notes/search q=Hello', 'search text: query echoed');
    t.contains(text, 'path: notes/2026-11-30/211501-gemini-hello-world.md', 'search text: relative path');
    t.contains(text, 'provider=gemini model=4-neon reasoning=high status=ok', 'search text: frontmatter summary');
    t.contains(text, '\nstatus=ok hits=2', 'search text: one verdict line at the end');
    t.eq(text.split('\n').filter((l) => l.startsWith('status=')).length, 1, 'search text: exactly one verdict line');

    // ------------------------------------------------------------- reuse
    const q = 'Hello, World!';
    const base = { outRoot: dir, provider: 'gemini', model: '4-neon', reasoning: 'high', prompt: q, now: new Date(2026, 10, 30, 23, 0, 0) };
    const r1 = findReusableNote(base);
    t.ok(!!r1, 'reuse: an identical question hits');
    t.eq(r1.rel, 'notes/2026-11-30/211501-gemini-hello-world-2.md', 'reuse: newest twin wins');
    t.eq(r1.body, BODY, 'reuse: the note body is returned');
    t.eq(r1.meta.chars, 42, 'reuse: metadata travels with it');
    t.ok(findReusableNote({ ...base, prompt: '  hello,\n  WORLD!  ' }), 'reuse: whitespace and case do not matter');
    t.eq(findReusableNote({ ...base, prompt: 'Hello World' }), null, 'reuse: a different question misses');
    t.eq(findReusableNote({ ...base, model: '2.5-pro' }), null, 'reuse: another model misses');
    t.eq(findReusableNote({ ...base, model: '4 NEON' }).rel, r1.rel, 'reuse: model spelling is normalised');
    t.eq(findReusableNote({ ...base, reasoning: 'low' }), null, 'reuse: another reasoning level misses');
    t.eq(findReusableNote({ ...base, provider: 'chatgpt' }), null, 'reuse: another provider misses');
    t.eq(findReusableNote({ ...base, now: new Date(2026, 11, 2, 0, 0, 0) }), null, 'reuse: older than 24h misses');
    t.ok(findReusableNote({ ...base, now: new Date(2026, 11, 2, 0, 0, 0), maxAgeMs: 7 * 86400 * 1000 }), 'reuse: a longer window reaches it');
    t.eq(findReusableNote({ ...base, now: new Date(2026, 11, 2, 0, 0, 0), maxAgeMs: 0 }), null, 'reuse: maxAge 0 disables it');

    // A failed note never answers a question.
    noteAt(dir, { at: new Date(2026, 10, 30, 22, 30, 0), prompt: '실패한 질문', status: 'F-TIMEOUT' });
    rebuildIndex({ outRoot: dir });
    t.eq(findReusableNote({ outRoot: dir, provider: 'gemini', model: '4-neon', reasoning: 'high', prompt: '실패한 질문', now: new Date(2026, 10, 30, 23, 0, 0) }), null, 'reuse: a non-ok note is not an answer');

    // No manifest (deleted or never built) still finds the note: the lookup
    // falls back to the notes, it does not report a false miss.
    cleanup(join(dir, 'index'));
    const r2 = findReusableNote(base);
    t.ok(!!r2, 'reuse: works without a manifest');
    t.eq(r2.rel, r1.rel, 'reuse: same note without the manifest');

    t.eq(normPrompt('  A\n\tb '), 'a b', 'norm: whitespace collapsed and lowercased');

    // ------------------------------------------------------- failed/ layout
    const vaultNote = join(dir, 'notes', '2026-11-30', '211501-gemini-hello-world.md');
    t.eq(failedPathFor(vaultNote, { suffix: '.partial', outRoot: dir }), join(dir, 'failed', '211501-gemini-hello-world.partial.md'), 'failed: a note\'s debris goes to the vault failed/');
    t.eq(failedPathFor('/tmp/other/answer.md', { suffix: '.partial', outRoot: dir }), join('/tmp/other', 'failed', 'answer.partial.md'), 'failed: an explicit file keeps its debris beside it');
    t.eq(readdirSync(join(dir, 'notes', '2026-11-30')).includes('failed'), false, 'failed: never inside notes/');
  } finally {
    cleanup(dir);
  }
});
