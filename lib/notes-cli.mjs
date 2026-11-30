// ai-gw · lib/notes-cli.mjs
//
// `ai-gw notes …` and the standalone `bin/ai-gw-notes` launcher: the vault's
// two verbs and nothing else.
//
//   rebuild            notes/ 에서 목차·manifest를 다시 만든다 (언제든, 몇 번이든)
//   search "<질의>"    노트를 훑어 경로·frontmatter·일치 줄을 낸다
//
// Why a separate launcher: a scheduler or an agent that only wants to consult
// the vault should not have to know about ask/daemon/lock. `ai-gw-notes rebuild`
// after a crash, `ai-gw-notes search "지난주 파싱" --tag gemini` before a cold
// start. It opens no socket and starts no browser.

import { resolve, join, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rebuildIndex, searchNotes, formatSearch, oneLine } from './notes.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function defaultVaultRoot() {
  return resolve(process.env.AI_GW_OUT_DIR || join(ROOT, 'out'));
}

export const NOTES_USAGE = `ai-gw-notes — the answer vault (no browser, no daemon)

usage:
  ai-gw notes rebuild [--out <vault>] [--json]
  ai-gw notes search "<질의>" [--tag <tag>]... [--limit N] [--out <vault>] [--json]
  ai-gw-notes rebuild | search …        (same verbs, standalone launcher)

rebuild   out/index/<YYYY-MM>.md 와 out/index/notes.manifest.json 을 notes/ 에서
          다시 만든다. 같은 입력이면 같은 바이트가 나온다(idempotent).
search    노트 전문을 훑어 path·frontmatter·일치 줄을 낸다. 모든 단어가 들어간
          노트만 히트(AND), 최신순. --tag 는 반복할 수 있고 모두 만족해야 한다.

vault 기본값: $AI_GW_OUT_DIR 또는 <ai-gw>/out
`;

export function parseNotesArgs(argv) {
  const args = Array.isArray(argv) ? argv.slice() : [];
  const o = { positionals: [], tags: [], limit: 20, outRoot: '', json: false, help: false };
  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (!raw.startsWith('-')) { o.positionals.push(raw); continue; }
    const eq = raw.indexOf('=');
    const name = (eq >= 0 ? raw.slice(0, eq) : raw).replace(/^-+/, '');
    const inline = eq >= 0 ? raw.slice(eq + 1) : undefined;
    const take = () => (inline !== undefined ? inline : args[++i]);
    if (name === 'json') o.json = true;
    else if (name === 'h' || name === 'help') o.help = true;
    else if (name === 'tag') { const v = take(); if (v) o.tags.push(...String(v).split(',').map((s) => s.trim()).filter(Boolean)); }
    else if (name === 'limit') { const v = Number(take()); if (Number.isFinite(v) && v > 0) o.limit = Math.floor(v); }
    else if (name === 'out') { const v = take(); if (v) o.outRoot = v; }
    else return { error: 'unknown_flag', flag: '--' + name, opt: o };
  }
  return { error: '', opt: o };
}

function vaultOf(raw) {
  if (!raw) return defaultVaultRoot();
  return isAbsolute(raw) ? resolve(raw) : resolve(process.cwd(), raw);
}

// argv: positionals from the main CLI (flags already parsed) or raw argv from
// the standalone launcher. base carries what the main CLI already parsed.
export function runNotesCli(argv, base = {}) {
  const parsed = parseNotesArgs(argv);
  if (parsed.error) {
    process.stderr.write(`ai-gw-notes: ${parsed.error} ${parsed.flag || ''}\n`);
    return 2;
  }
  const o = parsed.opt;
  const vault = vaultOf(o.outRoot || base.outRoot || '');
  const tags = [...(base.tags || []), ...o.tags];
  const limit = base.limit || o.limit;
  const json = base.json || o.json;
  const [cmd, ...rest] = o.positionals;

  if (o.help || !cmd || cmd === 'help') {
    if (!cmd && !o.help && !base.json) process.stderr.write(NOTES_USAGE);
    else process.stdout.write(NOTES_USAGE);
    return !cmd && !o.help ? 2 : 0;
  }

  if (cmd === 'rebuild') {
    const r = rebuildIndex({ outRoot: vault });
    if (json) {
      process.stdout.write(JSON.stringify({
        ok: true, status: 'ok', vault, notes: r.count, months: r.months,
        manifest: r.manifestPath, removed: r.removed,
      }) + '\n');
    } else {
      process.stdout.write(`notes/rebuild vault=${vault} notes=${r.count} months=${r.months.length} manifest=${r.manifestPath}\n`);
      process.stdout.write(`status=ok notes=${r.count} months=${r.months.length} removed=${r.removed.length}\n`);
    }
    return 0;
  }

  if (cmd === 'search') {
    const query = rest.join(' ');
    const r = searchNotes({ outRoot: vault, query, tags, limit });
    if (r.error) {
      process.stderr.write('ai-gw-notes: search needs a query\n');
      if (json) process.stdout.write(JSON.stringify({ ok: false, status: 'F-BADARG', reason: r.error }) + '\n');
      return 2;
    }
    if (json) {
      process.stdout.write(JSON.stringify({
        ok: true,
        status: 'ok',
        query,
        tags,
        scanned: r.scanned,
        hits: r.total,
        notes: r.hits.map((h) => ({
          id: h.meta.id || '',
          path: h.rel,
          date: h.meta.date,
          provider: h.meta.provider,
          model: h.meta.model,
          reasoning: h.meta.reasoning,
          status: h.meta.status,
          tags: h.meta.tags || [],
          prompt: oneLine(h.meta.prompt, 160),
          matched: h.matched,
        })),
      }) + '\n');
    } else {
      process.stdout.write(formatSearch(r) + '\n');
    }
    return 0;
  }

  process.stderr.write(`ai-gw-notes: unknown command ${cmd}\n` + NOTES_USAGE);
  return 2;
}
