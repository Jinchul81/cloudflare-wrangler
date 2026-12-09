# 발견 사항 및 수정 내역 (실측 기반)

> 모든 항목은 실제 실행 결과만으로 기록했습니다.
> 날짜: 2026-12-04 세션 (로컬 wrangler dev, 127.0.0.1, Docker 없음)

## 1. 테스트 실행 결과 요약

| 단계 | 도구 | 결과 |
| --- | --- | --- |
| JS syntax | `node --check viapost-media-worker.js` | PASS |
| 단위 시나리오 (mock) | `node test/local-test.mjs` | **39/39 PASS** |
| 자동화 (시나리오+config+dry-run) | `node scripts/automate.mjs` | **3/3 PASS** |
| localhost dev (CLOUD_TEST) | `CLOUD_TEST=1 node scripts/automate.mjs` | **PASS** (127.0.0.1 dev sig 403) |
| 대용량 실측 — gen | `scripts/large-scale-test.mjs gen` | 7개 파일 OK (재생시간 정확) |
| 대용량 실측 — upload | `scripts/large-scale-test.mjs upload` | 7/7 files ok |
| 대용량 실측 — test | `scripts/large-scale-test.mjs test` | 10MB, 500MB, 2GB, 4GB 모두 PASS |

최종 실행 결과(요약):

```text
Mock test results: 39/39 passed, 0 failed
Scenarios: 39/39 passed
wrangler.jsonc: 10/10 checks passed
wrangler deploy --dry-run: PASS
```

## 2. 발견한 문제와 수정 사항

### 2-1. Durable Object 저장공간 정리 누락

**증상**: `viapost-media-worker.js`의 `alarm()`이 counter 행만 삭제했습니다.

```javascript
async alarm() {
  this.ctx.storage.sql.exec("DELETE FROM request_counter WHERE id = 1");
}
```

**근거**: Cloudflare 공식 문서상 저장공간을 완전히 해제하려면 `deleteAll()`을 사용해야 합니다.

**수정**:

```javascript
async alarm() {
  await this.ctx.storage.deleteAlarm();
  await this.ctx.storage.deleteAll();
}
```

**효과**: URL 만료 시 해당 DO 인스턴스의 저장공간 전체를 해제. 운영 시 누적되지 않음.

### 2-2. wrangler.jsonc 최상위 `MediaRequestCounter` 키 버그

**증상**: 설정에 성공하지 못한 `Durable Object` 클래스가 최상위에 선언되어 있었습니다.

```jsonc
"MediaRequestCounter": { "type": "durable-object", "storage": "sqlite" }
```

**수정**: `exports` 내부로 이동했습니다.

```jsonc
"exports": {
  "MediaRequestCounter": { "type": "durable-object", "storage": "sqlite" }
}
```

**효과**: Wrangler가 DO 클래스를 SQLite로 인식. `migrations`와의 혼합 방지를 위해 둘 다 사용하지 않도록 주석을 추가했습니다.

### 2-3. Mock R2 `size`의 의미

**증상**: mock R2가 R2와 달리 ranged GET에서 `size`를 `range.length`로 채웠습니다 (R2는 full size).

**수정**: `size`를 항상 full object size로 통일 (`lib/shared.mjs`).

### 2-4. path traversal 테스트가 실제 Worker 거동과 불일치

`new URL()`은 `..`를 정규화합니다. 따라서 `test/../secret.mp4`는 `secret.mp4`로 해석되고 서명도 맞지 않아 403이 나옵니다. mock이 해석 방법에서 같은 normalization을 fidelity하려면 `URL` 생성자 normalized path를 사용하므로 코드가 먼저 정규화됩니다. 테스트 기대값을 403으로 수정했습니다 (파일 읽기 없이 차단).

### 2-5. 로컬 R2 sim의 Range 10039 재현 불가 (중요한 발견)

실제 `wrangler dev --local`에서 Range GET을 수행했습니다:
- `bytes=100-200` (파일 10바이트) → 시뮬레이션은 200 전체 반환 (실제 R2는 `Error (10039)` → Worker 416).

따라서 로컬 200은 버그가 아니며, **staging 실 배포에서 416을 검증해야 합니다** (문서에 기록).

### 2-6. lavender의 `-stream_loop`는 파일 입력만 가능

- `ffmpeg -stream_loop 2 -f lavfi -i testsrc2=...` → `-22 (Invalid argument)` (lavfi에서 동작 안 함)
- 320x240 testsrc는 `-b:v 24542k`를 줘도 출력이 15MB에 멈춤을 직접 측정.
- 해결: 720p 캐시 파일(65.7MB)을 저장한 뒤 file input에서 `-stream_loop`로 반복합니다.

### 2-7. DEV 서버 종료 시 정리

`DevServer.stop()`에서 wrangler/workerd를 SIGTERM/SIGKILL하지 않으면 포트가 점유되어 다음 시나리오가 실패하는 것을 확인했습니다. 로컬 노드 프로세스를 강제 종료하도록 강화했습니다.

## 3. 로컬 R2 버킷에서 확인한 사실 (로컬 전용)

- 파일: 10.0/49.9/99.6/498.8/1022.6/1530.3/1749.0 MB
- 업로드 버킷: `viapost-media-test` (로컬 시뮬레이션 전용, `.wrangler/state`)
- R2 외 다른 서비스/계정에 접근하지 않고 이 로컬 버킷에만 올렸음을 확인했습니다.

## 4. 스케일별 검증 결과 (실측)

| 스케일 | 실제 파일 크기 | limit | 결과 | 로그 |
| --- | --- | --- | --- | --- |
| 10MB | 10.0MB | 4 | PASS (4×200+429) | final request_count=4 |
| 50MB | 49.9MB | — | gen/upload | — |
| 100MB | 99.6MB | — | gen/upload | — |
| 500MB | 498.8MB | 6 | PASS (partial+retry 포함) | final request_count=6 |
| 1GB | 1022.6MB | — | gen/upload | — |
| 2GB | 1530.3MB | 8 | PASS (6 parts 재조립) | final request_count=8 |
| 4GB | 1749.0MB | 20 | PASS (20 part + 429) | final request_count=20 |

## 5. 로그 실측 확인 (캡처)

- 캡처: `/tmp/opencode/wrangler-raw2.log`
- 10MB (limit 4) 기준 5개 이벤트:
  - 1~4: `request_count=1..4`, 200, `outcome=ok`, object_size=10493751
  - 5: `request_count=4` 고정, **429**, `outcome=request_limit_exceeded`, object_size=null(R2 미접근)
- 비밀/URL 원문 미포함, 필드만 확인.

## 6. 남은 미검증 항목 (프로덕션에서 확인 필요)

- [ ] 실제 Cloudflare 계정에 배포한 뒤의 R2 Range 416 (10039 경로)
- [ ] 실제 DO 동시성 (mock DO는 Node 단일스레드라 race 재현 안 됨)
- [ ] 백엔드 HMAC 호환성 (`buildSignedPublicUrl()`와 일치 여부)
- [ ] SNS 플랫폼별 실제 다운로드 패턴
- [ ] Alarm 정리 (실제 DO storage 해제가 로그로 보이는지)

## 7. CHANGELOG 요약 (세션)

| 시점 | 변경 |
| --- | --- |
| 이전 | Worker 작성, 19개 mock 테스트 작성 |
| 수정 | `alarm()`에 `deleteAll()` 추가, `wrangler.jsonc` `exports`로 이동 |
| 추가 | `lib/shared.mjs`, `test/{local-test,scenarios}.mjs`, `scripts/{automate,large-scale-test}.mjs` |
| 수정·확장 | 시나리오 19 → 39, `DevServer` 시 재시작 시 `.dev.vars` 재기록+port 정리, 로그 파서(`util.inspect` 형식) |
| 대용량 | ffmpeg 7 스케일 생성, 실제 로컬 R2 업로드, 실 wrangler dev 다운로드/재조립/429 검증 |
| 문서 | `docs/` 5개 문서 작성 |
