// ai-gw · tests/chat-cleanup.test.mjs — the run deletes the conversation it made.
//
// The product rule (2026-12-02, from the operator): a test that asks ten
// questions must not leave ten rows in his chat list — the answer is a file on
// disk, so the chat is only a workspace. Default = delete after the run;
// `--keep-chat` = keep it for debugging.
//
// What each case locks:
//   * the chat the run created is gone from the list (row ⋯ → 삭제 → confirm),
//   * the answer file and exit code are untouched when the deletion fails,
//   * `--keep-chat` deletes nothing,
//   * a conversation the run merely CONTINUED is never deleted (the safety rule:
//     only ids this run watched appear), and a neighbour row in the same list is
//     never touched.
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { runSuite } from './lib/assert.mjs';
import { startMock, runCli, verdict, tempDir, cleanup, readIf } from './lib/harness.mjs';
import { chatIdOf, GeminiAdapter } from '../adapters/gemini.mjs';

const FAST = { AI_GW_CHAT_STEP_MS: '10', AI_GW_CHAT_DELETE_MS: '8000' };
const CARD = { t: 'p', c: [{ t: '#text', v: '죄송합니다. 문제가 발생했습니다. 요청을 다시 시도해 주세요.' }] };
const REAL = { t: 'p', c: [{ t: '#text', v: '커밋 실패' }] };

function chats(stateDir) {
  try { return JSON.parse(readIf(join(stateDir, '.mock-chats')) || '{}'); } catch { return {}; }
}

async function withMock(scenario, fn) {
  const dir = tempDir('ai-gw-chat-');
  const stateDir = join(dir, 'state');
  const lockDir = join(dir, 'locks');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const mock = await startMock({ stateDir, scenario });
  try {
    return await fn({ dir, stateDir, lockDir });
  } finally {
    mock.stop();
    cleanup(dir);
  }
}

await runSuite('chat-cleanup', async (t) => {
  // --- unit: the id the whole safety rule is built on -----------------------
  t.eq(chatIdOf('https://gemini.google.com/app/abc123'), 'abc123', 'id: a conversation URL');
  t.eq(chatIdOf('https://gemini.google.com/app/abc123?hl=ko'), 'abc123', 'id: a query string is ignored');
  t.eq(chatIdOf('https://gemini.google.com/app'), '', 'id: a blank new chat has none');
  t.eq(chatIdOf('https://gemini.google.com/app/'), '', 'id: a trailing slash is still blank');
  t.eq(chatIdOf(''), '', 'id: empty');
  t.eq(chatIdOf(null), '', 'id: null');

  // --- 1. the default: the chat the run made is gone -----------------------
  await withMock({}, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '--no-reuse', '-p', '수소 한 번', '-o', out, '--timeout', '20'], {
      stateDir, lockDir, env: FAST,
    });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'default: exit 0');
    t.eq(v.status, 'ok', 'default: status ok');
    t.eq(v.cleanup, 'deleted', 'default: the verdict says the chat was deleted');
    t.eq(v.deleted, '1', 'default: one chat deleted');
    t.contains(readIf(out), '이 답변은 **테스트**용입니다.', 'default: the answer file holds the body');
    const c = chats(stateDir);
    t.eq(c.ids, [], 'default: the sidebar has no rows left');
    t.eq(c.deletions, ['c1'], 'default: the row that was deleted is the one the run made');
    t.eq(c.current, '', 'default: the page is back on a blank chat');
    t.notContains(r.stderr, '대화 정리에 실패', 'default: success is silent on stderr');
    t.notContains(v.warnings || '', 'cleanup_failed', 'default: no cleanup warning');
  });

  // --- 2. --keep-chat: nothing is deleted ----------------------------------
  await withMock({}, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '--no-reuse', '--keep-chat', '-p', '수소 낮음?', '-o', out, '--timeout', '20'], {
      stateDir, lockDir, env: FAST,
    });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'keep-chat: exit 0');
    t.eq(v.cleanup, 'kept', 'keep-chat: the verdict says it was kept');
    t.eq(v.deleted, undefined, 'keep-chat: nothing was deleted');
    const c = chats(stateDir);
    t.eq(c.ids, ['c1'], 'keep-chat: the conversation is still in the list');
    t.eq(c.deletions, [], 'keep-chat: no delete was sent');
  });

  // --- 3. a deletion that does not land never costs the answer -------------
  await withMock({ deleteFails: true }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '--no-reuse', '-p', '커밋 실패', '-o', out, '--timeout', '20'], {
      stateDir, lockDir, env: FAST,
    });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'fail: the run still exits 0');
    t.eq(v.status, 'ok', 'fail: status ok');
    t.eq(v.cleanup, 'failed', 'fail: cleanup=failed');
    t.contains(v.warnings || '', 'cleanup_failed', 'fail: the warning names it');
    t.contains(r.stderr, '대화 정리에 실패', 'fail: one line on stderr says so');
    t.contains(readIf(out), '이 답변은 **테스트**용입니다.', 'fail: the answer file is intact');
    t.eq(chats(stateDir).ids, ['c1'], 'fail: the stale row is reported, not hidden');
  });

  // --- 3b. the menu moved: the delete item is missing ----------------------
  await withMock({ deleteEmptyMenu: true }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '--no-reuse', '-p', '메뉴 모양 변경', '-o', out, '--timeout', '20'], {
      stateDir, lockDir, env: FAST,
    });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'no-item: exit 0');
    t.eq(v.cleanup, 'failed', 'no-item: cleanup=failed');
    t.contains(readIf(out), '이 답변은 **테스트**용입니다.', 'no-item: the answer file is intact');
    t.eq(chats(stateDir).ids, ['c1'], 'no-item: the chat is still there');
  });

  // --- 4. safety: a conversation the run merely continued is NOT deleted ---
  await withMock({
    startUrl: 'https://gemini.google.com/app/keep1',
    startId: 'keep1',
    conversations: [{ id: 'keep1', title: '사용자 대화' }],
  }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '--no-reuse', '-p', '이어서 묻기', '-o', out, '--timeout', '20'], {
      stateDir, lockDir, env: FAST,
    });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'existing: exit 0');
    t.eq(v.cleanup, 'skipped_existing', 'existing: cleanup says it skipped an existing chat');
    t.contains(v.warnings || '', 'cleanup_skipped_existing_chat', 'existing: the warning names why');
    const c = chats(stateDir);
    t.eq(c.ids, ['keep1'], 'existing: the user-named conversation survives');
    t.eq(c.deletions, [], 'existing: no delete was sent');
  });

  // --- 5. safety: a neighbour row in the same list is never touched --------
  await withMock({
    conversations: [{ id: 'keep1', title: '사용자 대화' }],
  }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '--no-reuse', '-p', '통합 테스트 픽스처', '-o', out, '--timeout', '20'], {
      stateDir, lockDir, env: FAST,
    });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'neighbour: exit 0');
    t.eq(v.cleanup, 'deleted', 'neighbour: the run-made chat was deleted');
    const c = chats(stateDir);
    t.eq(c.ids, ['keep1'], 'neighbour: the other row is still there');
    t.eq(c.deletions, ['c1'], 'neighbour: only the run-made row was deleted');
  });

  // --- 6. one run, two chats (error card → new chat): both are cleaned -----
  await withMock({ answers: [CARD, REAL] }, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '--no-reuse', '-p', '오류 카드 뒤 재시도', '-o', out, '--timeout', '90'], {
      stateDir, lockDir, env: FAST,
    });
    const v = verdict(r.stdout);
    t.eq(r.code, 0, 'two-chats: exit 0');
    t.eq(v.status, 'ok', 'two-chats: status ok');
    t.eq(v.cleanup, 'deleted', 'two-chats: cleanup=deleted');
    t.eq(v.deleted, '2', 'two-chats: both conversations the run made were deleted');
    const c = chats(stateDir);
    t.eq(c.deletions, ['c1', 'c2'], 'two-chats: the card chat and the answered chat');
    t.eq(c.ids, [], 'two-chats: nothing left behind');
    t.contains(readIf(out) || '', '커밋 실패', 'two-chats: the answer is still the real one');
  });

  // --- 7. --json carries the same facts -----------------------------------
  await withMock({}, async ({ dir, stateDir, lockDir }) => {
    const out = join(dir, 'answer.md');
    const r = await runCli(['ask', '--no-reuse', '--json', '-p', 'json 모양', '-o', out, '--timeout', '20'], {
      stateDir, lockDir, env: FAST,
    });
    let j = null;
    try { j = JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
    t.eq(j && j.cleanup, 'deleted', 'json: cleanup=deleted');
    t.eq(j && j.deleted, 1, 'json: deleted is a number');
    t.eq(j && j.ok, true, 'json: ok is still true');
  });

  // --- 8. the id that only appeared when the run ended (live 2026-12-02) ---
  // A run that ends F-TIMEOUT while the app is still generating sits on `/app`
  // when the send is tracked and gets `/app/<id>` a moment later. The cleanup
  // reads the tab once more before deciding, so that chat is still deleted.
  {
    const make = (start, url) => {
      const ctx = {
        space: 'test',
        pageLabel: 'test',
        deadline: Date.now() + 5000,
        timeoutMs: 5000,
        model: '4-neon',
        reasoning: 'high',
        log: () => {},
        bridge: {
          run: async () => ({ code: 0, stderr: '', ms: 1, stdout: '@@AI-GW@@{"ok":true,"url":"' + url + '"}\n' }),
        },
      };
      const a = new GeminiAdapter(ctx);
      a.chats = { started: true, start, created: [] };
      a.deleteChat = async (id) => ({ id, verified: true, ms: 1 });
      return a;
    };
    const late = make('', 'https://gemini.google.com/app/c9');
    const lateOut = await late.cleanupChats({});
    t.eq(lateOut.state, 'deleted', 'late-id: an id first seen at cleanup time is deleted');
    t.eq((lateOut.deleted[0] || {}).id, 'c9', 'late-id: the deleted id is the one the tab showed');

    const kept = make('keep1', 'https://gemini.google.com/app/keep1');
    const keptOut = await kept.cleanupChats({});
    t.eq(keptOut.state, 'skipped_existing', 'late-id: the chat the run started on is still not deleted');
    t.eq(keptOut.deleted, [], 'late-id: nothing to delete');

    const keepFlag = make('', 'https://gemini.google.com/app/c9');
    keepFlag.deleteChat = async () => { throw new Error('must not be called'); };
    const flagOut = await keepFlag.cleanupChats({ keep: true });
    t.eq(flagOut.state, 'kept', 'late-id: --keep-chat still deletes nothing');
  }
});
