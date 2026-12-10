# ai-gw — 멀티-AI 웹 게이트웨이

여러 AI 웹 앱(Gemini · ChatGPT · Claude)에 **같은 계약**으로 질문하고, 답변을 **노트 볼트**(Obsidian식 MD)로 받는 게이트웨이입니다.
1호 어댑터는 **Gemini `4 Neon` · `높음`** 으로, 프롬프트를 보내기 **직전에** 모드를 읽어 확인하고 다르면 메뉴로 재설정한 뒤 다시 읽어 확인합니다. 확인되지 않으면 **보내지 않고** `F-MODEL`로 끝납니다. `--model 4-hydrogen`도 지원합니다(`4 Hydrogen`에도 사고 수준이 있고, 수준은 모델별이 아니라 **전역 설정**입니다 — pill은 수준이 `낮음`일 때만 표기를 생략하고, 게이트웨이는 그 생략을 `낮음`으로 읽습니다).
같은 질문은 노트에서 먼저 찾고, 없을 때만 브라우저를 깨웁니다(`--reuse` 기본).

```
/workspace/ai-gw
├── bin/ai-gw              실행 런처(셸) — node를 PATH 밖에서도 찾는다
├── bin/ai-gw-notes        노트 볼트 런처 (rebuild / search, 브라우저 없음)
├── bin/ai-gw.mjs          프로세스 엔트리
├── lib/
│   ├── contract.mjs       상태 코드 · 종료 코드 · 판정줄/JSON 출력
│   ├── notes.mjs          노트 형식(frontmatter·slug) · 목차(MOC) · manifest · 검색 · 재사용
│   ├── notes-cli.mjs      notes rebuild / notes search
│   ├── lock.mjs           프로필당 1회 실행 파일 락 (O_EXCL · PID 검증 · 고아 락 회수)
│   ├── cdp-bridge.mjs     pickle-ultra cdp-daemon.sock 프로토콜 클라이언트
│   ├── compat.mjs         데몬 사양 계약 검사 (daemon-contract.json ↔ 실제 데몬)
│   ├── daemon-contract.json  게이트웨이가 데몬에 요구하는 메서드/프로토콜 데이터
│   ├── gemini-mode.mjs    모드 버튼 라벨 파싱/비교 (순수 함수)
│   ├── dom2md.mjs         응답 DOM → 트리(페이지) → Markdown(노드)
│   └── cli.mjs            ask / providers / doctor
├── adapters/
│   ├── base.mjs           5단계 표준 인터페이스 + 공통 phase 실행기
│   ├── gemini.mjs         1호 완전 구현
│   ├── gemini-page.mjs    페이지 안에서 실행되는 함수들(자기완결)
│   ├── chatgpt.mjs        2호 스켈레톤 (F-UNSUPPORTED_YET + 셀렉터 계약 주석)
│   ├── claude.mjs         3호 스켈레톤
│   └── index.mjs          프로바이더 레지스트리
├── tests/                 Chrome 없이 전체 검증 (mock daemon + fake DOM)
├── tools/live-check.sh    실브라우저 왕복 1회 검증 스크립트
├── deploy/                CDP 데몬 systemd 유닛 예시
└── out/                   답변 볼트 기본 위치(AI_GW_OUT_DIR로 변경 가능)
    ├── notes/<날짜>/      완성된 답변 노트만
    ├── index/<YYYY-MM>.md 목차 노트(MOC) · notes.manifest.json
    └── failed/           실패·타임아웃 부분 답변 (노트·목차에 섞이지 않음)
```

## 빠른 사용

```bash
cd /workspace/ai-gw

./bin/ai-gw providers
./bin/ai-gw doctor                       # 데몬/소켓/락/어댑터 점검

./bin/ai-gw ask -p "질문"                 # out/notes/<날짜>/<시각>-gemini-<slug>.md 노트로 저장
./bin/ai-gw ask -f prompt.md -o answer.md --timeout 300   # -o 파일 = 본문만 그대로
./bin/ai-gw ask -p "질문" --json          # 기계용 JSON 한 덩어리
./bin/ai-gw ask -p "질문" --stdout        # 답변 본문은 stdout, 판정줄은 stderr
./bin/ai-gw ask --provider chatgpt -p x   # F-UNSUPPORTED_YET (스켈레톤)

# 볼트만 쓰는 명령 (데몬·브라우저를 건드리지 않는다)
./bin/ai-gw notes search "표로 정리" --tag gemini   # 지난 답변 찾기
./bin/ai-gw notes rebuild                            # 목차·manifest를 notes/에서 재생성

# 셀 호출이 끝나면 자식 프로세스(데몬·Chrome)가 희수되는 샌드박스에서는 래퍼 하나로:
./bin/ai-gw-live ask -p "질문" --json    # 데몬 warm → ask → stop 자동
./bin/ai-gw-live --keep-daemon ask -p "…" # 같은 셀 호출 안에서 여러 번 돌 때
```

주요 옵션: `--provider gemini|chatgpt|claude`, `--model 4-neon`(`4-hydrogen` 등), `--reasoning high|standard|low|auto`,
`-p/--prompt`, `-f/--prompt-file`(`-` = stdin), `-o/--out`,
`--no-reuse` / `--reuse` / `--max-age 24h`, `--json`, `--stdout`,
`--state-dir`(기본 `/workspace/pickle-ultra/.state`), `--timeout <초>`(기본 180),
`--keep-alive`, `--new-chat`, `--keep-chat`, `--lock-dir`, `--space`.

`--keep-chat`은 **이번 실행이 만든 Gemini 대화를 지우지 않는다**(기본은 삭제 — 아래
「실행한 대화는 지운다」). `--keep-alive`는 탭만 남기고, 대화 스레드는 기본대로 지웁니다.

`-o`의 두 가지 뜻: **`.md` 파일 경로**면 답변 본문만 그 파일에 그대로 쓰고(파이프용, frontmatter 없음),
**디렉터리**(끝 `/` 또는 실제 디렉터리)면 그 디렉터리를 볼트 루트로 보고 `notes/`·`index/`를 만듭니다.

## 판정과 종료 코드

| status | 뜻 | 다음에 할 일 | exit |
|---|---|---|---|
| `ok` | 답변 저장 완료 | — | 0 |
| `F-BADARG` | 인자/프롬프트 문제 | 호출 수정 | 2 |
| `F-BUSY` | 같은 프로필을 다른 실행이 점유 | 잠시 후 재시도 | 4 |
| `F-AUTH` | 로그인 필요/세션 만료 | 그 프로필로 브라우저 로그인 | 10 |
| `F-MODEL` | 요청한 모델·사고수준을 확정 못 함 | 모드 수동 확인 또는 셀렉터 갱신 | 11 |
| `F-TIMEOUT` | 시간 안에 완료 못 됨 | `--timeout` 상향 / 부분답변 확인 | 12 |
| `F-NET` | 데몬 없음·연결 끊김·Chrome 없음 | 데몬 기동 | 13 |
| `F-INCOMPAT` | 데몬은 up이나 사양이 계약(`lib/daemon-contract.json`)과 다름 | `detail.missing`의 호출을 양쪽 중 한쪽에서 맞춤 | 18 |
| `F-JS` | 페이지 스크립트/어댑터 실패 | detail 확인 | 14 |
| `F-EMPTY` | 응답은 있으나 본문이 빔 | 재시도 | 15 |
| `F-UNSUPPORTED_YET` | 스켈레톤 어댑터 | 2호 구현 | 16 |
| `F-INTERNAL` | 분류되지 않은 오류 | detail 확인 | 17 |

판정줄 예:

```
status=ok provider=gemini model=4-neon reasoning=high ms=8456 mode="4 Neon · 높음" attempts=1 turns=1 chars=5321 out=/workspace/ai-gw/out/notes/2026-11-30/180012-gemini-질문-앞부분.md
status=ok provider=gemini model=4-neon reasoning=high ms=3 reused=notes/2026-11-30/180012-gemini-질문-앞부분.md out=/workspace/ai-gw/out/notes/2026-11-30/180012-gemini-질문-앞부분.md
status=F-MODEL provider=gemini model=4-neon reasoning=high ms=5210 reason=mode_not_applied
status=F-INCOMPAT reason=daemon_contract_mismatch missing=space.acquirePage fix="missing space.acquirePage — daemon offers space={constructor,finish,newPage,page} page=unverified; update pickle-ultra …"
```

`--json`은 같은 정보를 `{ok,status,provider,model,reasoning,ms,reason,out,reused,chars,turns,warnings,detail}`로 냅니다.
`reused`가 있으면 이 답변은 **브라우저를 건드리지 않았습니다**(`turns=0`, `attempts=0`).
`cleanup=` / `deleted=`는 그 실행이 만든 대화를 지웠는지 말합니다(성공하면 `cleanup=deleted deleted=1`).

## 답변 보관소 — 노트 볼트

답변은 평면 `out/*.md`가 아니라 **Obsidian식 노트**로 쌓입니다. 앱은 들이지 않고 규칙만 빌렸습니다:
frontmatter · 위키링크 · 달마다 목차 노트. 목적은 두 가지입니다 — 사람에게는 읽히는 노트,
LLM에게는 **꺼내 쓰기 쉬운 기억**.

```
out/
├── notes/2026-11-30/211501-gemini-lms-강의-자동-재생-스크립트에서-재생-속도-고정하는-법-예제로.md
├── index/2026-11.md            그 달 노트 목차(MOC)
├── index/notes.manifest.json   기계용 색인(아래)
└── failed/…partial.md          실패·타임아웃 부분 답변 — 노트·목차에 절대 들어가지 않는다
```

노트 한 장의 앞부분:

```markdown
---
id: 211501-gemini-lms-강의-자동-재생-스크립트에서-재생-속도-고정하는-법-예제로
type: note
date: 2026-11-30T21:15:01+09:00
provider: gemini
model: 4-neon
reasoning: high
ms: 8456
chars: 5321
status: ok
prompt: "LMS 강의 자동 재생 스크립트에서 재생 속도 고정하는 법: 예제로"
tags: [gemini, 4-neon, high, lms, 강의, 자동]
source: ai-gw
schema: note/1
---
```

- **파일명** `notes/<YYYY-MM-DD>/<HHMMSS>-<provider>-<slug>.md` — slug는 프롬프트 앞부분(소문자·공백→하이픈,
  한글 그대로, 40자 제한, 빈 프롬프트는 `note`). 같은 초·같은 질문이면 `-2`가 붙습니다(덮어쓰지 않는다).
- **frontmatter**는 한 줄 스칼라만 씁니다. 콜론·따옴표·줄바뀔이 있는 프롬프트는 JSON 문자열로 인용되어
  손실 없이 왕복합니다.
- **목차** `index/<YYYY-MM>.md` — 그 달 노트를 `- [[노트파일명]] — 프롬프트 앞 60자`로 나열합니다.
  순서는 날짜, 같은 초는 이름순. 다시 만들어도 **같은 바이트**가 나옵니다(idempotent).
- **manifest** `index/notes.manifest.json` — `{id, path, date, provider, model, reasoning, status, chars, tags, prompt, prompt_short}`.
  `prompt`는 재사용 비교용 정규화 문자열(**공백·줄바꿈만 합침, 대소문자 유지**), `prompt_short`는 사람이 보는 60자 요약입니다.
  파일 배치를 바꾸지 않고 뒤에 임베딩 인덱스를 얹을 수 있게 하려고, 경로는 볼트 기준 상대경로로 고정했습니다 —
  임베딩 계층은 `manifest.notes[].path`를 읽어 벡터를 자기 `embeddings/`에 두고 `id`로 잇기만 하면 됩니다.
  `version`은 2입니다(1은 프롬프트를 소문자로 저장했음). 1짜리 manifest를 만나면 재사용 판단은 manifest 대신
  노트 frontmatter를 읽습니다 — 소문자로 줄어든 문자열로는 "같은 질문"을 정직하게 비교할 수 없기 때문입니다.
  `notes rebuild`를 한 번 돌리면 2로 다시 쓴니다.
- **원자적 교체** — 노트·manifest·목차 MD는 모두 임시 파일에 쓰고 `fsync` 후 `rename(2)`으로 제자리에 바꿉니다.
  동시에 도는 `ask`·`notes search`·임베딩 인덱서·옵시디언은 언제나 "이전 바이트" 아니면 "새 바이트"를 보고,
  쓰다 만 JSON·목차를 만나지 않습니다. 읽는 사람이 무시하도록 임시 파일 이름은 점(`.`)으로 시작하고, 실패하면 남기지 않습니다.
- **재생성** `bin/ai-gw-notes rebuild` (또는 `ai-gw notes rebuild`) — `notes/`에서 목차·manifest를 언제든
  다시 만듭니다. 노트가 사라진 달의 MOC는 지우고, 우리 frontmatter가 없는 `.md`와 `failed/`는 건너뜁니다.
  판정줄은 `status=ok notes=N months=M removed=R`.
- **검색** `ai-gw notes search "<질의>" [--tag t]... [--limit N]` — 단어를 모두 만족(AND)하는 노트만,
  최신순. **질의도 대소문자를 구분합니다**(재사용과 같은 규칙: 공백만 무시). 본문 일치 줄을 먼저 보여주고,
  본문에 없을 때만 frontmatter 줄을 인용합니다. 출력은 판정줄 하나로 끝나는 조용한 텍스트라 그대로
  인용할 수 있습니다. `--tag`의 태그는 라벨이라 대소문자를 접어 비교합니다(`4-NEON` = `4-neon`).

```
$ ai-gw notes search "재생 속도" --tag 4-neon
notes/search q="재생 속도" terms=2 scanned=2 hits=1
path: notes/2026-11-30/211501-gemini-lms-강의-자동-재생-스크립트에서-재생-속도-고정하는-법-예제로.md
date: 2026-11-30T21:15:01+09:00 provider=gemini model=4-neon reasoning=high status=ok
prompt: LMS 강의 자동 재생 스크립트에서 재생 속도 고정하는 법: 예제로
line 22: - 확장 프로그램

status=ok hits=1 scanned=2
```

## 먼저 노트에서, 없을 때만 Gemini (`--reuse`)

콜드 스타트를 피하는 것이 목적입니다. `ask`는 락·소켓·브라우저를 건드리기 **전에** 볼트를 봅니다.
프롬프트(**공백·줄바꿈만 무시, 대소문자는 구분**)와 `provider`·`model`·`reasoning`이 모두 같고, `status: ok`인 노트가
유효기간 안에 있으면 **그 노트를 답으로 돌려주고 끝납니다**: `status=ok`, `reused=<노트 경로>`, `ms`는 조회
시간만, 데몬 기동·Gemini 호출 **0회**.

대소문자를 구분하는 이유: 코드 질문에서 `SELECT * FROM t`와 `select * from t`는 다른 질문이고, 다른 답을 받아야
합니다. 공백은 레이아웃이라 무시합니다(`  A\n b` = `A b`). 모델 이름(`4 Neon`·`4-NEON`)과 태그는 질문이 아니라
라벨이므로 그대로 접어서 비교합니다.

- 기본 유효기간 **24시간** — `--max-age 90m` / `24h` / `7d`로 조정, `0`이면 재사용 안 함.
- `--no-reuse`는 같은 질문이라도 브라우저에 다시 묻습니다(그 답은 새 노트로 남습니다).
- 재사용은 노트를 새로 만들지 않고 목차·manifest도 건드리지 않습니다(같은 답이 두 장 쌓이지 않는다).
- 오래된 노트는 재사용하지 않고 새로 물은 뒤 새 노트로 남깁니다(옛 노트는 그대로).
- `-o <파일>.md`에 재사용이 걸리면 그 파일에는 **본문만** 쓰고, 판정줄에는 `reused=`가 그대로 남습니다.

## 데몬 사양 계약 (`F-INCOMPAT`)

`lib/daemon-contract.json`에는 게이트웨이가 데몬에 **실제로 쓰는 것만** 데이터로 들어 있습니다 — 프로토콜 id,
최소 Ultra 트리 날짜, 필요한 전역/`space`/`page` 메서드 이름. 데몬이 up이면 `doctor`와 `ask` 앞단이 이 계약을
확인합니다. 데몬이 `status`에 자기 `protocol`/`version`/`methods`를 광고하면 그 목록을 진실로 쓰고, 아니면
데몬 안에서 읽기 전용으로 물어봅니다(`typeof taskSpace`, space/page의 함수 이름). 페이지를 새로 열지 않으므로
Chrome을 띄우지 않고, 페이지가 없으면 `page` 표면만 `unverified`로 남겨 막지 않습니다. 버전을 안 알려주는
데몬도 메서드 유무만으로 판정합니다. 어긋나면 `F-INCOMPAT`(exit 18)로 끝나고 `missing=`·`fix=`에 무엇을
맞춰야 하는지 남습니다. 데몬이 없으면 지금처럼 `F-NET/daemon_down`입니다.

## 실행 순서 (왜 이 순서인가)

```
[볼트 재사용 조회 → 히트면 끝] → 락 → 데몬 연결 → checkAuth → (--new-chat)
   → ensureModelAndReasoning → submitPrompt(삽입 검증 → 전송 관찰)
   → waitForCompletion → extractMarkdown → 노트 저장 → 목차·manifest 갱신
   → 대화 정리 (기본: 이번 실행이 만든 대화 삭제 / --keep-chat 이면 생략) → 탭 반납
```

- **락**: 브라우저 하나에 실행 하나. 두 게이트웨이가 동시에 렌더러를 요구하면 이 컨테이너의
  `RLIMIT_NPROC=256`에서 `pthread_create: EAGAIN`으로 데몬이 죽습니다. 그래서 대기하지 않고 즉시 `F-BUSY`.
  락은 **브라우저 상태 디렉터리 밖**(`<ai-gw>/.run/locks/<state-dir 해시>.lock`)에 만들어 `.state`를 건드리지 않습니다.
- **모드 고정**: 두 곳에서 읽습니다 (`lib/gemini-mode.mjs` + `adapters/gemini.mjs`).
  ① 알약(`bard-mode-switcher button`)의 텍스트/`aria-label` — 요청과 다르면 이걸로 끝.
  ② 2026-11 UI처럼 알약이 **모델 이름만** 보여주고(버전 없음, `Neon`) 사고수준을 `사고 수준`
  하위 메뉴로 옮긴 경우, 메뉴를 열어 `selected` 표시가 붙은 **모델 행**(`심층 분석 / 4 Neon`)과
  **사고수준 행**(`높음 / 매우 철저함`)을 읽습니다. 버전을 알약에서 못 읽는다고 `F-MODEL`로
  끊지 않고, 메뉴가 실제로 표시하는 값을 근거로 삼습니다.
  ③ 21차(2026-12-02) — 메뉴조차 `selected`를 안 그리는 UI(실측: 알약 `Neon
  보통`, 메뉴에 표시 없음)에서는
  **이번 실행이 직접 누른 행**이 버전의 근거가 됩니다: 누른 행이 요청한 버전(`4 Neon`)을 담고 있고
  알약이 같은 모델 이름(+사고 수준)을 보이면 통과하며, `warnings=model_version_from_click`으로
  어디서 온 버전인지 남깁니다. 클릭 없이 알약만 보고 통과하지는 않습니다(예전 엄격함 그대로).
  다르면 `4 Neon` → `사고 수준 → 높음`을 골라 클릭하고 **다시 읽어** 확인합니다.
  `2.5 Pro 자동` 같은 상태로 보내는 사고를 원천 차단하는 지점입니다.
  ④ 26차(2026-12-10) — **되읽기는 클릭 직후의 한 번 읽기가 아니라 pill이 그 전환을 칠할 때까지의
  대기입니다.** 실측(45차): `4 Neon`을 눌렀고 전환도 적용됐는데 되읽기가 직전 상태 `Hydrogen`을
  읽어 `F-MODEL mode_not_applied`로 끝났고, 다음 실행의 첫 화면은 `Neon`이었습니다(메뉴 rows도
  marked가 없어 `row_missing`). 지금은 클릭 뒤 한 문서 안에서(`waitInPage`와 같은 이유로) pill이
  요청한 모델 — pill이 칠하는 수준이면 그 수준까지 — 을 보여줄 때까지, 또는 새 paint가
  `AI_GW_PILL_SETTLE_MS`(600ms) 동안 그대로 있을 때까지 폴링한 뒤 읽습니다(`waitPillFor`).
  첫 시도는 `AI_GW_PILL_MS`(4s)까지 기다리고, 두 번째 이후 시도는 이미 앱이 얼마나 느린지 아는
  상태이므로 `AI_GW_PILL_RETRY_MS`(2.5s)만 기다립니다. 알약이 아예 늦게 그려지는 페이지(실측
  2026-12-10: `switchers=0`·편집기는 정상, 바로 다음 실행은 성공)에서는 앱 URL 재조회 뒤 한 번
  읽고 끝내지 않고 최대 `AI_GW_PILL_LATE_MS`(8s) 동안 기다립니다.
- **클릭은 한 스크립트 안에서**: 행 찾기 → 표시 → 클릭을 서로 다른 phase 로 나누면 그 사이
  (100~300ms)에 Angular 가 메뉴를 다시 그려 표시가 붙은 노드가 사라집니다(`element_not_found`).
  그래서 `pickRow()` 가 한 phase 안에서 찾고·표시하고·누릅니다.
- **페이지 안에서 기다리기**: `acquirePage` 는 매번 그 탭의 로딩을 멈춥니다(`Page.stopLoading`).
  노드에서 폴링하면 그때마다 앱의 지연 청크·데이터 요청이 끊겨 셸만 그려진 채 멈춥니다.
  그래서 대기(앱 준비·메뉴·사고수준·완료)는 **페이지 안 루프**로 돌립니다(`waitInPage`).
- **삽입 검증**: 긴 Markdown은 1,800자 청크로 `Input.insertText`, 삽입 후 편집기 내용과 프롬프트를
  비교(공백 정규화, 97~103%, 끝 30자 일치). 줄바꿈이 유실되면 `Shift+Enter` 줄 단위로 재시도하고,
  그래도 불일치면 **전송하지 않고** `F-JS/prompt_insert_mismatch`.
- **전송 관찰**: 클릭/Enter 후 턴 수 증가·편집기 비움·중지버튼 중 하나가 보여야 성공.
  아무 일도 없으면 `F-JS/send_not_observed` — 재전송(중복 질문)은 하지 않습니다.
- **완료 판정**: 중지 버튼 소멸 **그리고** 본문 길이가 `AI_GW_STABLE_MS`(기본 1.5s) 동안 불변,
  3회 이상 표본. 시간 초과면 `F-TIMEOUT` + `out/failed/*.partial.md` 보존(노트로는 안 들어간다).
- **추출**: 복사 버튼/클립보드 대신 DOM을 JSON 트리로 직렬화하고 노드에서 Markdown으로 변환합니다
  (제목·문단·중첩목록·코드펜스·표·인용·링크·강조). 페이지 쪽은 태그/속성/텍스트만 옮기고,
  실제 변환 규칙은 브라우저 없이 테스트됩니다.

## 실행한 대화는 지운다 (기본) — `--keep-chat`

**규칙(2026-12-02, 운영자 요구 그대로)**: 답변은 파일(`.md`/JSON)로 남으므로 그 실행이 만든
Gemini **대화 스레드는 대화 목록에 남을 이유가 없습니다**. 테스트를 열 번 돌리면 목록에 열 줄이
쌓이던 것을, `ask` 한 번이 **자기 대화를 지우고 끝나는 것**을 기본값으로 했습니다.

```bash
./bin/ai-gw ask -p "질문" -o answer.md          # 끝나면 그 대화 삭제 (기본)
./bin/ai-gw ask -p "질문" --keep-chat           # 디버깅: 대화를 남긴다
```

**어떻게 지우나** — 앱의 UI 그대로: 사이드바의 그 대화 행 → 행의 `⋯`(`aria-label*="옵션 더보기"`)
→ 메뉴의 `삭제` → 확인 다이얼로그의 `삭제`. 그 뒤 사이드바에서 그 행이 사라졌는지 다시 읽어
확인합니다(`href="/app/<id>"` 재조회). 셀렉터는 `adapters/gemini.mjs`의 `GEMINI_CFG.chat*`에
순서 목록으로 두었고, 2026-12 UI 실측으로 갱신합니다.

2026-12-02 실측(실제 계정)으로 확정한 것:

- 행의 `⋯`는 **데몬 좌표 클릭으로는 열리지 않습니다** — ACK만 돌아오고 오버레이가 비어 있습니다
  (Material 아이콘 버튼 + hover 행). 같은 버튼을 페이지 안에서 `element.click()` 하면 열립니다
  (오버레이 0 → 6,608바이트). 그래서 이 세 단계는 `pageDismissConsent`와 같은 페이지 안 클릭을
  쓰고, 클릭 결과가 아니라 **다음 상태(메뉴/다이얼로그/행 소멸)로 검증**합니다.
- 행 메뉴는 `button.mat-mdc-menu-item[role="menuitem"]`이고 항목은
  `대화 공유 / 고정 / 이름 변경 / 읽지않은 상태로 표시 / 노트북에 추가 / 삭제`,
  확인 다이얼로그 버튼은 `취소 / 삭제`입니다. 항목을 못 찾으면 오버레이와 그 안의 짧은 라벨을
  `detail.cleanup.failed[].seen.menu_sample`에 남깁니다 — 셀렉터가 바뀐 날 한 번의 실행으로 진단됩니다.

**안전장치 — 자기가 만든 대화만 지웁니다.**

- 실행 시작 시 탭이 서 있는 대화 id를 `start`로 기록하고, 이후 새로 나타난 id만 `created`에 넣습니다
  (새 채팅, 앱 오류 카드 뒤 `새 대화` 재시도, 모델 폴백까지 — 한 실행이 만든 대화는 전부).
- 삭제는 `created`의 id로만 합니다. **제목으로 추측해 지우지 않습니다** — 행은 `href=/app/<id>`로
  찾고, `⋯` 버튼도 그 행의 컨테이너 안에서만 고릅니다(옆 행 버튼은 선택 불가).
- 이전 실행이 남긴 대화에 **이어 쓴** 경우는 지우지 않습니다: `cleanup=skipped_existing`,
  `warnings=cleanup_skipped_existing_chat`. 지우면 앞선 질문까지 함께 사라지기 때문입니다.
- **정리에 실패해도 결과는 안 깨집니다**: 답변 파일·exit code 그대로, `warnings=cleanup_failed`와
  stderr 한 줄(`ai-gw: 대화 정리에 실패했다 …`)만 남습니다. 성공은 조용합니다(`--quiet` 사용자 배려).

**판정·JSON 필드**

| 필드 | 값 |
|---|---|
| `cleanup=` | `deleted` · `kept`(`--keep-chat`) · `skipped_existing`(이어 쓴 대화) · `skipped_none`(만든 대화 없음) · `partial`(일부만 삭제) · `failed` |
| `deleted=` | 지운 대화 수 |
| `detail.cleanup` | `{state, start, created, deleted:[id], failed:[{id,reason,why,seen}]}` |
| `warnings=` | `cleanup_failed`, `cleanup_skipped_existing_chat` |

환경 변수: `AI_GW_CHAT_STEP_MS`(메뉴·다이얼로그 사이 대기, 기본 700), `AI_GW_CHAT_DELETE_MS`
(정리 전체 예산·행 소멸 확인 상한, 기본 20000). 둘 다 테스트에서 줄여 씁니다.

## 긴 프롬프트는 나눠 보낸다 (프롬프트 분할 가이드)

**측정(17차, 2026-12-01)**: 700자짜리 기술 질문을 그대로 보내면 `F-TIMEOUT response_timeout`이
2회 연속 나왔고(`turns>0` — 모델은 받아서 생각하고 있었다), 같은 질문을 200자 안팎으로 쪼개
보내면 54초에 답이 왔습니다. 16차에도 같은 방향의 표본이 있습니다(긴 기술 프롬프트 3/3 앱 오류,
짧게 쪼개면 통과). **반례도 있습니다(18차, 같은 날)**: 짧은 인사·"ready" 같은 프롬프트는 25~33초에
답이 왔지만(`mode="4 Neon · 높음"`), 120자짜리 기술 질문 하나는 완료 상한을 112초 → 210초 →
264초로 올려도 6회 모두 `response_timeout`이었습니다(한국어·영어 둘 다). 길이만의 문제는 아니고
`4 Neon · 높음`의 깊은 추론이 이 상한을 넘기는 경우가 있습니다 — 그래도 **문장을 줄이고 질문을
하나로 좁히는 것이 가장 싼 시도**입니다. 앱이 긴 프롬프트를 **버리는** 경우(`turns=0 responses=0 chars=0`,
중지 버튼이 안 나타나거나, 나타나도 그대로 아무 턴이 없는 경우)도 있어서, 그때만 한 번 더 보내는
규칙이 `lib/reask.mjs`에 있습니다(아래 참조).

그래서 호출자는 이렇게 합니다:

- **첫 줄에 질문 하나.** 배경·코드·수치를 한 덩어리로 밀어 넣기 전에 "무엇을 답해 달라"를 먼저
  씁니다. 200~400자가 편안하고, 넘으면 **주제 단위로 나눠 순차 `ask`** 한 뒤 답을 합쳐 판단합니다.
- **질문마다 새 실행**(`--new-chat`). 한 대화에 긴 문맥을 쌓을수록 매 턴이 느려지고, 느린 턴이
  `response_timeout`과 구별되지 않습니다.
- **한도는 이렇게 읽습니다.** 완료 대기 예산은 `--timeout`(기본 180초)에서 준비·추출 몫을 뺀 나머지이고,
  상한은 `AI_GW_COMPLETION_MS` 또는 **`--timeout − 60초`** 중 큰 값입니다(루프는 8초 일찍 멈춥니다).
  20차 정정(2026-12-02): 기본 120초가 `--timeout 300`에도 그대로 적용돼 **112초에 끊기는 것을 실측**했습니다
  (`waited_ms=112715`). 이제 `--timeout 200`이면 실효 132초(`waited_ms=132322` 실측)입니다.
  긴 답을 기대하면 `--timeout 300`처럼 늘리되, **같은 프롬프트를 반복해 늘리는 것으로는 해결되지
  않습니다** — 17차에서 2회 연속 같은 자리에서 멈췄습니다.
- **줄의 `reask=1`은 다릅니다.** 그건 앱이 프롬프트를 버렸다고 **측정된** 경우이고, 실행당 한 번 다시
  보냅니다. 2026-12-01 실측으로 **중지 버튼 하나만으로는 재전송을 막지도, 정당화하지도 않습니다** —
  앱은 보내기를 누른 순간 생성 요청과 무관하게 중지 버튼부터 그리고, 16,000자를 넣은 실행에서 요청
  0건인 채 120초 내내 켜져 있었습니다. 그래서 판정은 (i) **생성 요청(POST) 0건**인 채 20초 동안
  턴·응답이 늘지 않으면 `dropped`로 조기 종료, (ii) POST가 1건이라도 나갔으면 `turns=0`이어도
  "아직 생각 중"이므로 재전송하지 않음(중복 질문 방지)입니다.
- **P6 (19차, 2026-12-01): 판정 근거를 화면에서 네트워크로 옮겼습니다.** 어댑터가 이미 몰고 있는 탭의
  CDP `Network` 도메인을 켜고(데몬 페이지 객체의 기존 `cdp()`/`events()`를 그대로 씁니다 —
  `pickle-ultra` 수정 없음, 페이지 주입 없음, 탭이 닫히면 사라짐) `POST …/batchexecute?rpcids=ESY5D`를
  셉니다. 분류·판정 규칙은 `lib/netpost.mjs`(순수 함수, 단위 테스트), JSON에는 `gen_posts`·`net_on`으로
  드러납니다. 앱이 보낸 척한 상태(중지 버튼만 켜짐)를 만나면 앱의 **중지 버튼으로 그 상태를 정리하고**
  같은 탭에서 한 번 다시 보내며 `warnings=stale_stop_cleared`가 붙습니다.
- **네트워크를 못 읽는 데몬은 P1~P5 그대로.** `page.cdp`/`events`가 없는 데몬(또는 `Network.enable`이
  실패한 경우)은 `detail.net_on=0`으로 보고하고, 중지 버튼이 보이면 예전처럼 그대로 기다립니다.
  이때 앱이 보낸 척하는 상태를 만나면 여전히 `F-BUSY`로 끝나므로, 그 자리는 사람이 중지 버튼을
  한 번 눌러 주는 것이 가장 빠릅니다.
- **노트 재사용**(`--reuse`)이 같은 질문의 반복 비용을 줄입니다: 한 번 답을 받아 두면 다음은 볼트에서
  바로 나옵니다.

### 앱 오류 카드 · 빈 생성에 대한 복구 (20차, 2026-12-02)

Gemini가 답 대신 **자기 오류 카드**를 답변 자리에 그리는 일이 있습니다(모바일 앱·웹 모두, 앱 UI 스크린샷으로
확인). 이 저장소가 실측한 카드 세 모양은 모두 `answerSanity()`가 `F-EMPTY reason=app_error_text`로 거부합니다:

```
죄송합니다. 문제가 발생했습니다. 요청을 다시 시도해 주세요.
오류가 발생한 것 같습니다. 다른 작업을 도와드릴까요?
요청을 처리하는 데 어려움이 있습니다. 대신 다른 것을 도와드릴까요?   ← 20차에 추가(그전엔 노트로 저장됨)
요청하신 작업을 처리하는 중에 오류가 발생했습니다. 다시 시도해 주시겠어요?  ← 21차에 추가(19·20차엔 통과됨)
```

21차 정정(2026-12-02 09:38~09:42 실측): 네 번째 모양은 문장 첫머리가 `요청하신 작업을 처리하는 중에`라
`^` 앵커가 빗나가 **43자짜리 카드가 status=ok · recovered=1로 노트에 두 번 저장**됐습니다(Q3·Q5).
이제 `answerSanity()`는 두 조건을 봅니다 — (a) 짧은 본문이 실패 문장으로 **시작**하면 카드,
(b) 짧은 본문이 실패 문구를 **포함하고** 재시도/도움 제안(`다시 시도해 주시겠어요?`, `도와드릴까요` 등)으로
끝나면 카드. 길이 상한(≤160자)은 그대로라, 오류 문구를 설명하는 진짜 답은 걸리지 않습니다.

**어디서 오는가(측정).** 게이트웨이 쪽 요청 모양의 문제가 아닙니다 — 같은 탭의 생성 POST는 200으로 답하고
`wrb.fr` 프레임(`[[null,null,null,null,true]]`)을 돌려주는데 **본문이 없습니다**(CDP `Network.getResponseBody`로
직접 확인). 탭을 새로 열어도(`--space`), 대화를 새로 열어도(`--new-chat`) 같은 결과였고, 같은 질문·같은 탭에서
`낮음`은 19.7초에 답한 반면 `보통`/`높음`은 100초 넘게 0자였습니다(2026-12-02 08:08~08:13). 즉 **서버 쪽
생성(특히 사고 수준이 있는 모드)이 간헐적으로 빈 응답을 돌려주는 것**이고, 앱이 그 자리에 카드를 그립니다
(같은 조건이 08:32에는 28.5초에 정상 응답 — 영구 고장이 아니라 구간성).

**그래서 하는 일(상한 있음, 실행당 최대 세 번의 추가 턴):**

| 실패 모양 | 복구 | 줄에 남는 것 |
|---|---|---|
| 카드(`app_error_text`) | 새 대화에서 같은 모드로 한 번 더 | `recovered=1 tries=2` / 실패 시 `recovered=0` |
| 카드가 또 나옴 | `낮음`으로 한 번 더 | `fallback=low` (+ 성공 시 `recovered=1 tries=3`) |
| `낮음`도 카드/빈 생성 | **`4 Hydrogen`으로 모델을 바꿔 한 번 더** | `fallback=hydrogen model=4-hydrogen` (+ 성공 시 `recovered=1 tries=4`) |
| 타임아웃 + `turns=0 chars=0 stop_visible=false` (중지 버튼조차 없는 빈 생성) | 곧바로 `낮음`으로 한 번, 그것도 안 되면 `4 Hydrogen` | `fallback=low` → `fallback=hydrogen` (실패 시 `recovered=0`) |

- **`4 Hydrogen` 사다리(21차, 2026-12-02 실측).** 같은 세션·같은 탭에서 `4 Neon`은 보통/새 대화/낮음
  어느 것으로도 답을 주지 않았고(2분+, 카드 3연속), 그 사이 사람이 모드만 `일상생활 지원 · 4 Hydrogen`으로
  바꾸자 `지구에서 가장 큰 바다는 태평양입니다.`가 정상으로 왔습니다(스크린샷 `evidence/hydrogen.png`).
  이 사다리는 모델만 바꾸고 사고 수준은 `낮음`으로 **함께 고정**합니다 — 수준은 전역 설정이라 그대로 두면
  방금 아무것도 내지 않은 수준을 들고 가게 되고, 실측에서 답한 것도 `낮음` 상태의 Hydrogen이었습니다.
  그래서 Hydrogen으로 답한 노트·줄은 `model=4-hydrogen reasoning=low`로 적히고, `detail.asked_model`이
  원래 요청을 보존합니다. 사다리가 다 실패하면 줄은 **요청한 모델**을 그대로 적고
  `fallback=hydrogen`·`detail.fallbacks=low,hydrogen`으로 시도한 경로를 남깁니다.
- **모드 판독 규칙(22차, 2026-12-02 실측).** 2026-12 UI의 pill은 수준이 `낮음`일 때만 표기를 생략합니다
  (`Neon`, `Hydrogen`). 보통/높음은 `Neon 높음`, `Hydrogen 높음`처럼 붙습니다. 이 생략을 "수준 없음"으로
  읽던 것이 21차의 오판이었고(`reasoning_unknown` → `F-MODEL`), 지금은 생략을 `낮음`으로 읽되
  메뉴의 `사고 수준` 선택값으로 한 번 확인합니다(`reasoning_from_menu`, 확인 못 하면 pill 해석 유지).
  `4 Hydrogen`도 `4 Neon`과 똑같이 `낮음/보통/높음` 3종을 가집니다(21차의 "사고 수준 행이 없다"는 서술은 반대였음).
- `4 카본`은 이 계정(Pro)에서 **자물쇠**로 선택할 수 없습니다. 이름은 읽되(모델 행으로 인식) 모델 사다리·문서에서
  의존하지 않습니다. 잠긴 행은 눌러도 선택되지 않으므로 `--model 4-carbon`은 `F-MODEL`로 끝납니다.
- `4 Hydrogen`이 메뉴에 없는 UI에서는 이 사다리가 `row_missing`으로 조용히 건너뛰어집니다(15·20차 동작 그대로).
- 중지 버튼이 **켜져 있는** 느린 답변은 예전 규칙 그대로 기다립니다(재전송 없음).
- **사다리는 예산을 나눠 쓴다(25차, 2026-12-05 실측).** 위 표의 사다리는 그 자체로는 마지막 칸에 닿지
  못했습니다: `--timeout 180`에서 `4 Neon`의 세 턴(카드 → 새 대화 카드 → 낮음)이 178초를 다 썼고,
  마지막 `4 Hydrogen` 전환은 `fallbackModel`의 "남은 시간 30초 이상" 검사에 걸려 **아예 시작되지 않았습니다**
  (`fallback_low_failed`, `exit 12`). 실측 두 가지로 고쳤습니다 —
  (a) 턴마다 남은 예산을 남은 칸 수로 나눠 상한을 준다(`lib/budget.mjs planRungCap`; 마지막 칸은
  답을 파일로 쓰는 꼬리 8초만 남기고 전부 받는다), (b) **아무것도 안 그리는 턴은 기다리지 않는다**:
  모델 응답 요소·본문·글자가 하나도 안 나온 채 창(기본 45초, 긴 프롬프트는 글자당 10ms씩 최대 110초,
  `stallWindowMs`)이 지나면 그 칸은 죽은 것으로 보고 다음 칸으로 넘어갑니다(`stalled:1`).
  실측 대조: 같은 계정·같은 탭에서 `4 Neon`은 카드(약 3초) 또는 `turns:0 responses:0 chars:0`으로
  107초 무응답이었고, `4 Hydrogen`은 12초에 답했습니다. 그래서 상한은 `detail.rung_caps`로 남고,
  마지막 칸이 왜 안 돌았는지는 `fallback_hydrogen_unavailable:<why>`(no_time / switch_failed)로 남깁니다.
  중지 버튼이 켜진 채 조용한 턴은 여전히 느린 답변으로 보고 기다립니다(모델을 바꾸면 다음 칸이
  `F-BUSY`로 막히기 때문 — `slowNoTurn` 통합 케이스가 이 선을 지킵니다).
- **모델 전환은 되는데 사고 수준 행이 안 먹는 상태(25차, 2026-12-05 실측).** 스톨 뒤 마지막 칸에서
  앱이 `일상생활 지원 4 Hydrogen` 행은 받아 pill이 `Hydrogen 높음`이 됐지만, `낮음` 행 클릭은 3회 모두
  무시됐습니다(`F-MODEL mode_not_applied`, reasons `reasoning_level`). 같은 전환이 **런 시작**에서는
  통했습니다(`--model 4-hydrogen --reasoning low` → mode_raw `일상생활 지원 4 Hydrogen 낮음 …`, 12초에 답).
  즉 앱 UI가 그 세션 상태에 갇힌 것이라, 이제 전환이 `mode_not_applied`면 **페이지를 한 번 새로 불러와
  같은 전환을 다시** 합니다(`fallbackModel`, 1회). 그래도 수준이 안 먹으면 그 사실을 숨기지 않고
  (`warnings=reasoning_not_applied`, stderr 한 줄, `reasoning=`에는 **실제 화면의 수준**) 그대로 시도합니다 —
  실측으로 Hydrogen은 `낮음`에서는 답하고 `높음`에서는 답하지 않았으므로(2026-12-05 14:1x),
  이 경로는 "실패를 줄이는" 것이지 "답을 보장하는" 것은 아닙니다. 모델이 안 바뀌었으면 예전처럼 실패이고
  이유를 `hydrogen_error`/`hydrogen_detail`(wanted·seen·reasons·log)로 남깁니다.
- **25차 실브라우저 왕복(2026-12-05, 같은 명령 `tools/live-check.sh --start-daemon --timeout 180`).**
  같은 계정에서도 라운드마다 결과가 달랐습니다 — `4 Neon · 높음`이 24.9/27.6초에 그냥 답한 라운드 2회,
  카드 → 새 대화 카드 → 낮음 실패 → **`4 Hydrogen · 낮음`이 7~13초에 답한** 라운드 4회(모두 exit 0,
  `tries=4 recovered=1 fallback=hydrogen`, `rung_caps` 예: 35960/31399/81484ms), 그리고 수정 전
  exit 12로 끝나던 라운드들. 즉 `4 Neon`의 실패는 **구간성**이고, 게이트웨이는 이제 어느 쪽이 와도
  exit 0으로 끝납니다. 남은 실패 모양은 위의 "수준 행이 안 먹는" 경우 하나이며, 그때도 이유가 JSON에 남습니다.
- `AI_GW_NO_RECOVER=1` = 한 턴만, `AI_GW_NO_FALLBACK=1` = 새 대화 재시도까지만(낮춤·Hydrogen 전환 없음).
- 낮춰서 받은 답은 `reasoning=low`(실제로 답한 모드)로 노트·줄에 적히고 `fallback=low`가 이유를 말합니다.
  품질이 중요한 호출자는 `AI_GW_NO_FALLBACK=1`로 끄고 `--reasoning low`를 직접 쓰면 됩니다.


## 운영 (프로덕션)

**ai-gw는 Chrome과 데몬의 수명주기를 관리하지 않습니다.** 브라우저는 감독 하에 하나만 떠 있어야 하고,
게이트웨이는 그 소켓에 붙기만 합니다. 데몬이 없으면 `F-NET/daemon_down`으로 즉시 끝납니다
(게이트웨이가 몰래 Chrome을 띄워 스레드 한도를 넘기는 일을 막기 위한 의도적 경계).

```bash
# 감독자(systemd/pm2 등)가 띄우는 쪽 — 예: pickle-ultra 기본 프로필
export PICKLE_ULTRA_STATE_DIR=/workspace/pickle-ultra/.state
node /workspace/pickle-ultra/bin/cdp-daemon.mjs            # 또는 cdp-client.mjs --status (자동 기동)
```

로그인은 그 프로필에서 **사람이 한 번** 합니다(`gemini.google.com/app`). 세션이 만료되면
게이트웨이는 `F-AUTH`를 돌려주고, 호출자는 로그인 후 다시 부르면 됩니다.

동시성: 프로필당 1실행(락). 여러 워커가 필요하면 **프로필을 나누고** `--state-dir`를 각각 주세요
(락 키가 state-dir 해시라 서로 막지 않습니다). 같은 프로필에 병렬로 붙이면 탭은 공유되지만
모델/대화가 섞이므로 권장하지 않습니다.

### 락 파일 규약 (상시 데몬 유지 스크립트와 맞물리는 부분)

`pickle-ultra-browser`의 `examples/keepalive/daemon-keepalive.sh`는 하루 한 번 데몬을 재시작하는데,
그 재시작이 **답변 생성 중인 실행을 끊지 않도록** `daemon-busy.mjs`로 두 가지를 먼저 확인합니다.
그중 하나가 이 게이트웨이의 락 파일이므로, 형식이 바뀌면 양쪽이 같이 바뀌어야 합니다.

| 항목 | 값 |
|---|---|
| 디렉터리 | `AI_GW_LOCK_DIR` (기본 `<ai-gw>/.run/locks`) — keepalive에는 `--ai-gw-lock-dir`로 같은 값을 넘긴다 |
| 파일명 | `<sha256(state-dir) 앞 16자>.lock` — 프로필 하나에 하나 |
| 내용 | `{pid, host, started_at, expires_at, state_dir, command}` JSON. `expires_at`은 ms epoch |
| 살아 있는 실행의 뜻 | `pid` 프로세스가 살아 있고(`kill -0`), `host`가 같은 기계이고, `expires_at`이 지나지 않음 |
| 만료 | `expires_at`(기본 15분)이 지나면 게이트웨이 자신이 회수한다. dying 실행의 락이 남아도 그 뒤 재시작은 막지 않는다 |
| 빈 파일 | 락을 만든 호출이 같은 순간에 쓰므로, 3초(`MALFORMED_GRACE_MS`) 안의 빈 파일만 "쓰는 중"으로 본다 |

즉 답변 하나를 만드는 동안에는 락 파일이 있고, 끝나면 지워집니다 — keepalive의 유예 판단이
이 파일 하나에 걸립니다. keepalive 없이 단독으로 돌려도 동작은 같습니다(락은 원래 동시 실행을 막는 장치).

### 환경 변수

| 변수 | 기본 | 설명 |
|---|---|---|
| `AI_GW_STATE_DIR` | `/workspace/pickle-ultra/.state` | 브라우저 상태 디렉터리 |
| `AI_GW_LOCK_DIR` | `<ai-gw>/.run/locks` | 락 디렉터리 |
| `AI_GW_NODE` | — | node 실행 파일 강제 지정 |
| `AI_GW_OUT_DIR` | `<ai-gw>/out` | 답변 볼트 루트(`-o` 없을 때). `notes/`·`index/`·`failed/`가 그 아래 생긴다 |
| `AI_GW_POLL_MS` | 700 | 완료 폴링 간격 |
| `AI_GW_STABLE_MS` | 1500 | 본문 안정 판정 시간 |
| `AI_GW_COMPLETION_MS` | 120000 | 답변 대기 상한(페이지 루프와 브리지 호출이 같은 값을 나눠 쓴다). 긴 답변이면 올린다 |
| `AI_GW_APP_SETTLE_MS` | 1000 | 앱 로드 후 대기 |
| `AI_GW_APP_WAIT_MS` | 20000 | 앱 셸(입력창/모드버튼/로그인 신호) 대기 상한 |
| `AI_GW_MENU_MS` | 2500 | 모드 메뉴 열림 대기 |
| `AI_GW_SEND_MS` | 10000 | 전송 관찰 창 |
| `AI_GW_DROP_MS` | 20000 | 전송 후 이만큼 아무 변화가 없으면 `dropped`(생성 요청 0건이면 중지 버튼과 무관) |
| `AI_GW_STALL_MS` | 0(자동) | 아무것도 안 그리는 턴의 창. 0이면 프롬프트 길이로 자동(기본 45초, 글자당 10ms, 최대 110초) |
| `AI_GW_MODE_ATTEMPTS` | 3 | 모드 재설정 시도 횟수 |
| `AI_GW_PILL_MS` | 4000 | 모드 되읽기 전, pill이 전환을 칠할 때까지 기다리는 상한(첫 시도) |
| `AI_GW_PILL_RETRY_MS` | 2500 | 같은 대기(두 번째 이후 시도) |
| `AI_GW_PILL_SETTLE_MS` | 600 | 새로 칠해진 pill이 이만큼 그대로 있어야 믿는다 |
| `AI_GW_PILL_LATE_MS` | 8000 | pill이 통째로 늦게 그려질 때(재조회 뒤) 기다리는 상한 |
| `AI_GW_CHUNK` | 1800 | 프롬프트 삽입 청크 크기 |
| `AI_GW_STRICT_VERSION` | 1 | `Neon`처럼 버전 없는 라벨을 불신 |
| `AI_GW_CHAT_STEP_MS` | 700 | 대화 정리: 행 메뉴 → 삭제 → 확인 사이 대기 |
| `AI_GW_CHAT_DELETE_MS` | 20000 | 대화 정리 전체 예산(행 소멸 확인 상한 포함) |

## 테스트

```bash
bash tests/run-tests.sh            # 전체 (Chrome·네트워크·pickle-ultra 수정 없음)
bash tests/run-tests.sh --list     # 스위트 목록
bash tests/run-tests.sh --only <이름,이름>  (mode, dom2md, serialize, extract, lock, contract, args, bridge, integration, notes, compat, consent, reask, netpost, chat-cleanup)
```

구성:

- `tests/fake-dom.mjs` — 필요한 만큼의 DOM과 CSS 셀렉터 엔진(`[attr*=v]`, descendant, `>` 등)
- `tests/mock-daemon.mjs` — **진짜 cdp-daemon 프로토콜**(유닉스 소켓, NDJSON, `taskSpace/acquirePage`)로
  어댑터가 만든 스크립트를 그대로 실행. 시나리오 파일로 `auth`, 초기 모드, `modeStuck`, `reasoningStuck`,
  `stopForever`, `sendNoop`, 스트리밍 시간, `pillLagMs`(pill이 전환을 한 박자 늦게 칠하는 45차 실측 모양)를
  바꿉니다.
- `mode` — 라벨 파싱/비교/옵션 매칭 (높음·자동·2.5 Pro·버전 없는 라벨 경계)
- `chat-cleanup` — 실행이 만든 대화의 삭제: 기본 삭제(`cleanup=deleted`), `--keep-chat`, 삭제 실패에도
  결과 파일·exit code 유지(`cleanup_failed`), 이어 쓴 대화는 안 지움(`skipped_existing`),
  옆 행 불침범, 오류 카드 복구로 두 개가 생긴 경우 둘 다 삭제
- `dom2md` — Markdown 변환 규칙 (중첩목록·코드펜스·표·인용·강조·개행)
- `serialize` — 실제 직렬화 함수 소스를 fake DOM에 실행해 왕복 확인, UI 버튼 제외 확인
- `lock` — 경합/죽은 PID/만료 TTL/반쯤 쓰인 락/프로필 격리
- `bridge` — 소켓 프로토콜, 페이지 예외 표면화, 타임아웃 `outcome=unknown`, 데몬 없음 `F-NET`
- `integration` — 실제 CLI 프로세스로 시나리오: 정상/모드 재설정/모드 고착/모드 버튼 없음/
  pill 지연(되읽기가 기다려야 하는 45차 모양)/로그인 필요/세션 없음/응답 타임아웃+부분파일(`failed/`)/
  전송 안 됨/긴 프롬프트/`--json`/`--stdout`/
  `--keep-alive`/스켈레톤/데몬 없음/락 경합/인자 오류/providers/doctor/노트 볼트 생성·목차·manifest·재사용
- `notes` — 노트 형식: slug 규칙, frontmatter 왕복(콜론·따옴표·줄바꿈, 숫자·불리언 인용), 목차 재생성
  idempotent, manifest 내용, 검색(히트·미스·AND·태그·본문 우선), 재사용 히트/미스(모델·나이·status),
  `failed/` 분리
- `compat` — 데몬 사양 계약: 정상/`space.acquirePage` 누락/프로토콜·버전 불일치/status가 광고한 메서드 목록/
  페이지 표면 미확인/데몬 없음이 `F-INCOMPAT`이 아니라 `F-NET`인지

## 새 프로바이더 추가 (ChatGPT · Claude)

1. `adapters/base.mjs`의 5단계를 구현합니다: `checkAuth`, `ensureModelAndReasoning`, `submitPrompt`,
   `waitForCompletion`, `extractMarkdown`.
2. 페이지 안에서 실행되는 함수는 `adapters/gemini-page.mjs`처럼 **자기완결 함수**로 두고
   `Function.prototype.toString()`으로 스크립트에 심습니다(클로저 참조 금지).
3. 모드 비교는 `lib/gemini-mode.mjs`를 그대로 재사용합니다(모델/사고수준 어휘는 프로바이더 중립적).
4. 응답 추출은 `lib/dom2md.mjs`의 `serializeResponse` + `treeToMarkdown`을 그대로 씁니다
   (셀렉터만 프로바이더별).
5. `adapters/index.mjs`에 등록하고 `state: 'implemented'`로 바꿉니다. 그 전까지는 스켈레톤이
   `F-UNSUPPORTED_YET`을 돌려주므로, 미완성 어댑터가 정상 동작으로 오인되지 않습니다.
6. 스켈레톤의 예상 셀렉터·계약은 `adapters/chatgpt.mjs`, `adapters/claude.mjs` 머리 주석에 정리해 두었습니다.

## 11차 빌드 루프 종료 후 실브라우저 왕복 1회 검증

스크립트 한 번으로도 됩니다(데몬이 없으면 `--start-daemon`을 줘야 Chrome이 뜹니다):

```bash
/workspace/ai-gw/tools/live-check.sh                 # 이미 떠 있는 데몬 사용
/workspace/ai-gw/tools/live-check.sh --start-daemon  # 데몬이 없을 때 (Chrome 기동)
```

빌드 루프가 아직 `running`이면 이 스크립트는 같은 프로필 보호를 위해 exit 3으로 멈춥니다.
아래는 같은 절차를 손으로 할 때입니다.

Chrome을 새로 띄우지 않고, **이미 로그인된 프로필의 데몬**에 붙여 확인합니다.

```bash
cd /workspace/ai-gw
export AI_GW_STATE_DIR=/workspace/pickle-ultra/.state

# 0) 11차 루프가 끝났는지 확인 (실행 중이면 건너뛴다)
cat /workspace/handoffs/🔨-pickle-ultra-무한-빌드-루프-11차/meta.json | grep '"state"'

# 1) 데몬이 없으면 감독자가 한 번 띄운다 (이때만 Chrome이 뜬다)
ls -l "$AI_GW_STATE_DIR/cdp-daemon.sock" || \
  PICKLE_ULTRA_STATE_DIR="$AI_GW_STATE_DIR" node /workspace/pickle-ultra/bin/cdp-client.mjs --status

# 2) 사전 점검 — 데몬 up, chrome up, daemon-contract ok, 어댑터 implemented
./bin/ai-gw doctor

# 3) 모드 고정 + 왕복 1회 (답변은 out/ 에 .md로 저장)
./bin/ai-gw ask --timeout 300 -p '한 문장으로 자기소개만 해줘. 다른 말은 붙이지 마.' -o /tmp/ai-gw-live.md

# 4) 확인 포인트
grep -E '^status=|^mode=' <(./bin/ai-gw ask --timeout 300 -p 'ok' --json)
head -20 /tmp/ai-gw-live.md
```

기대 결과: `status=ok`, `mode="4 Neon 높음"`, `attempts`는 0 또는 1, `out` 파일에 Markdown 본문.
`F-MODEL`이면 `bard-mode-switcher` 셀렉터/라벨이 바뀐 것이므로
`./bin/ai-gw ask ... --json`의 `detail`(`seen`, `seen_source`, `options`, `blocker`)을 보고
`GEMINI_CFG`를 갱신합니다.
`detail.blocker` 가 채워져 있으면 **셀렉터 문제가 아니라 그 요소가 모드 알약을 가리고 있는 것**입니다
(2026-11-29 실측: `section.gem-banner-container < gem-banner < condensed-tos-disclaimer` — Gemini 약관/공지
배너). 2026-11-30부터 게이트웨이가 이 배너를 **스스로 처리**합니다: 모드를 읽기 전에 배너 안의
`확인`/`동의` 버튼(`GEMINI_CFG.consent.accept`)을 정확히 한 번 누르고, 그 결과를 `detail.consent`
(`found`, `clicked`, `label`, `selector`, `buttons`)로 남깁니다. 배너에 확인 버튼이 없고
`취소`/`닫기`/`설정`만 있으면 **누르지 않고** `reason=no_accept`로 보고합니다(거부·설정 버튼을
대신 누르는 것은 주어진 결정이 아닙니다). 문구가 바뀌어 확인 버튼을 못 찾으면 `buttons`가 본
목록을 그대로 보여 주므로 `GEMINI_CFG.consent` 한 줄만 고치면 됩니다.
`F-AUTH`면 그 프로필에서 `gemini.google.com/app` 로그인 후 재시도합니다.

### 프로필 경로 (반드시 `PICKLE_ULTRA_PROFILE`)

`cdp-daemon.mjs` 는 `PICKLE_ULTRA_PROFILE` 이 없으면 **자기 디렉터리 기준 `<tree>/bin/profile`** 을
씁니다. pickle-ultra 의 `bin/pu-config.sh` 는 `<state-dir>/profile` 을 쓰므로, 이 값을 주지 않으면
게이트웨이가 **로그인 안 된 새 프로필**로 Chrome 을 띄워 알약 없는(또는 `자동 모드`) 화면을 보고
`F-MODEL/mode_button_missing` 으로 끝납니다. `tools/live-check.sh` 는 이제 이 값을 직접 넘깁니다.
손으로 띄울 때도 같이 주세요:

```bash
PICKLE_ULTRA_STATE_DIR=/workspace/pickle-ultra/.state \
PICKLE_ULTRA_PROFILE=/workspace/pickle-ultra/.state/profile \
  node /workspace/pickle-ultra/bin/cdp-daemon.mjs
```

### 이 컨테이너에서의 실측 (2026-11-29)

- `RLIMIT_NPROC=256` 에서 Chrome 이 스레드 고갈(`pthread_create: EAGAIN`, `.state/cdp-chrome.log` 에 6천 건대)에
  걸리면 앱이 **껍데기만** 그려집니다 — 사이드바는 있는데 모델 알약이 없거나(`switchers=0`) 대화 본문이
  렌더되지 않습니다. `PU_RENDERER_LIMIT=1`(pickle-ultra 옵트인)로 렌더러를 1개로 줄이면 증상이 줄어듭니다.
- 그래도 앱 상태에 따라 `mode_button_missing` 이 간헐적으로 납니다. `detail.blocker`/`switchers`/`viewport`
  가 원인을 말해 줍니다.

## 보안 · 격리

- 게이트웨이는 **비밀값을 읽지 않습니다**: 비밀번호/쿠키/토큰을 조회·저장·출력하지 않고,
  브라우저 프로필은 pickle-ultra가 관리합니다.
- **pickle-ultra 트리는 읽기 전용 참조**입니다(소켓 규약 확인용). 산출물·락·로그를 그 안에 쓰지 않습니다.
- 자식 프로세스로 Chrome을 띄우지 않습니다(격리 규칙 + 스레드 한도).
- 실행 중 만든 파일은 `out/notes/*.md`·`out/index/*`(0600), 락(0600), 실패한 실행의 `out/failed/*.partial.md`(0600)뿐입니다.
  개인정보·자격증명은 노트에 쓰지 않습니다(게이트웨이는 비밀값을 읽지 않는다).

## Ultra 쪽 후속

- `pickle-ultra`의 `cdp-daemon`이 `status` 응답에 자기 `protocol`·`version`과 지원 메서드 목록
  (`methods: {globals, space, page}`)을 실어 주면 이 계약 검사가 추측 없이 status만으로 판정합니다.
  (지금은 데몬 안에서 읽기 전용 프로브로 확인합니다. Ultra 저장소는 이 작업에서 건드리지 않았습니다.)
- 2026-11-30 라이브 확인: 경량 빌드(`/workspace/pickle-ultra`)의 `cdp-daemon` `UBSpace`에 `acquirePage(label)`
  (`page(label)` 별칭)를 추가해 계약(`space.acquirePage`)을 데몬 쪽에서 만족시켰습니다(백업
  `bin/cdp-daemon.mjs.bak-20261130-shim`). 그 뒤 `ai-gw doctor` `checks=10 fail=0 warn=1`(daemon-contract ok)와
  `ai-gw ask` `status=ok model=4-neon reasoning=high` 2회를 실제 프로필로 확인했습니다.
  남은 항목은 위의 `status.methods` 광고입니다.
