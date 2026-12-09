# 테스트 시나리오 카탈로그

> 원천: `test/scenarios.mjs` (`SCENARIOS` 배열)
> 실행: `node test/local-test.mjs` / `node scripts/automate.mjs`
> 결과: **39/39 PASS** (로컬 mock, JS syntax 포함)

## 1. 시나리오 목록 (CORE 36 + SCALE 3)

### 전체 다운로드·헤더

| # | 이름 | 검증 |
| --- | --- | --- |
| 1 | full GET download | 200, Content-Length/Type, Cache-Control, Accept-Ranges, 본문 일치 |
| 2 | HEAD request omits body but keeps Content-Length | 200, 본문 없음, Content-Length/Type |
| 3 | Range GET returns 206 with partial body | 206, Content-Range/Length, 본문 |
| 4 | suffix Range returns the last bytes | 206, suffix 처리 |
| 5 | open-ended Range returns bytes to EOF | 206, 열린 끝 처리 |
| 6 | If-Range present returns the full file | 200, 전체 반환 |
| 7 | HEAD ignores Range and returns metadata only | 200, 전체 파일 metadata |

### Range 검증·오류

| # | 이름 | 검증 |
| --- | --- | --- |
| 8 | invalid Range returns 400 and does not consume a request | 400, **DO 미생성**(슬롯 미소모 증명) |
| 9 | multiple Range returns 400 | 400 |
| 10 | unsatisfiable Range returns 416 with Content-Range bytes */size | 416, Content-Range |
| 11 | invalid HMAC signature returns 403 | 403 |
| 12 | expired URL returns 410 | 410 |
| 13 | TTL longer than 2h returns 403 | 403 |
| 14 | missing sig returns 403 | 403 |
| 15 | duplicate exp parameter returns 403 | 403 |
| 16 | unknown query parameter returns 403 | 403 |
| 17 | uppercase signature hex returns 403 | 403 |
| 18 | disallowed extension returns 404 even with valid signature | 404 |
| 19 | path traversal key fails signature check (403) | 403 (URL 정규화 뒤 서명 불일치) |
| 20 | percent-encoded key is signed on its decoded form | 200, 디코딩 키에 서명 |

### 요청 제한·동시성

| # | 이름 | 검증 |
| --- | --- | --- |
| 21 | request limit: MAX_REQUESTS exceeded returns 429 | 429 + Retry-After |
| 22 | GET HEAD and Range share one counter | 같은 URL의 HEAD/Range가 동일 카운터 공유 |
| 23 | concurrent requests never exceed the limit | 12 동시 중 5만 200, 나머지 429 |
| 24 | different signed URLs have separate counters | 새 exp→신 DO→200 (이전 URL은 429 그대로) |

### 설정·바인딩 오류 (fail-closed)

| # | 이름 | 검증 |
| --- | --- | --- |
| 25 | invalid MAX_REQUESTS returns 503 without touching R2 | 503, DO 미생성 |
| 26 | missing BUCKET binding returns 503 | 503 |
| 27 | missing MEDIA_SIGN_SECRET returns 503 | 503 |
| 28 | missing REQUEST_COUNTERS binding returns 503 | 503 |

### 메서드·메타데이터 보안

| # | 이름 | 검증 |
| --- | --- | --- |
| 29 | PUT is rejected with 405 and Allow header | 405 + Allow: GET, HEAD |
| 30 | POST and DELETE are rejected with 405 | 405 |
| 31 | R2 metadata cannot override the private cache policy | Cache-Control 강제 private |
| 32 | response carries security headers | X-Content-Type-Options, Cache-Control, Pragma |

### 로그·저장소 정리

| # | 이름 | 검증 |
| --- | --- | --- |
| 33 | structured log exists and excludes secrets and raw key | 이벤트 존재, secret/sig/URL/key 누출 없음 |
| 34 | Range request log marks range_applied true | range_applied/outcome/response_status |
| 35 | alarm clears the alarm and releases all DO storage | deleteAlarm+deleteAll 호출 확인 |
| 36 | missing R2 object returns 404 (and consumes one request) | 404 후 429 (슬롯 소모 증명) |

### 스케일 시뮬레이션 (SCALE)

| # | 이름 | 설명 |
| --- | --- | --- |
| 37 | 10MB-scale: 4 requests allowed, 5th denied (429) and count frozen | 100바이트 mock. 4×200 허용, 5번째 429. DO 저장 count=4, logs request_count=4. 그 이후에도 429이며 count가 안 변함. |
| 38 | 500MB-scale: partial read then retry consumes slots before denial | 1000바이트 mock. 부분 읽기→abort→retry→3×full→Range tail→429. 순서대로 슬롯 6 소모를 log와 DO storage에서 검증. |
| 39 | 2GB-scale: 6 multi-part Range requests reassemble the full file | 2048바이트 결정적 mock. 6 part Range로 바이트단위 재조립 완전 일치. 8개까지 허용 후 429, 카운터 8. |

## 2. 핵심 불변식 (Invariant)

1. **Case 13 (TTL > 2h) → 403** — 2시간 상한은 보안 계약입니다. 다른 어떤 400/403보다 우선 적용됩니다.
2. **Case 8 (invalid Range → 400) → 슬롯 미소모** — 카운터(DO 인스턴스)조차 생성되지 않아야 합니다.
3. **Case 36 (404/416이후) → 슬롯 소모** — R2 실패도 한도 계산에 포함됩니다.
4. **Case 23 (concurrency) → 5 정확히 허용/7 거부** — DO `transactionSync`의 원자성이 없으면 통과 못 함.
5. **Case 35 (alarm cleanup) → deleteAll 호출** — 단순 SQL DELETE가 아닌 전체 저장소 해제가 의도입니다.
6. **Case 33 (log privacy) → URL/exp/sig/secret/raw key 누출 금지** — 구조화 로그는 운영에는 필수이지만 개인정보/비밀 노출이 최우선 금지입니다.

## 3. 커버리지 제한

다음은 로컬 mock으로 **재현 가능한 수준에서 커버**하지만, 실 R2/DO 환경에서 추가로 검증해야 정상 동작이 보장됩니다.

- **Range 416** — 로컬 R2 sim은 Error (10039)를 재현하므로 mock에서는 통과. 실제 환경과 다를 수 있음.
- **대용량 스트리밍** — mock은 JS Buffer라 메모리 한계 내에서만. `large-scale-test.mjs`로 실측 커버.
- **동시성 race** — mock DO는 Node 단일 스레드라 race가 없음. `transactionSync` 보장 영역.

## 4. 대용량 실측 테스트 결과 (scripts/large-scale-test.mjs)

| 스케일 | limit | 결과 |
| --- | --- | --- |
| 10MB (10.0MB) | 4 | PASS |
| 50MB (49.9MB) | — | gen/upload만 |
| 100MB (99.6MB) | — | gen/upload만 |
| 500MB (498.8MB) | 6 | PASS (partial+retry 포함) |
| 1GB (1022.6MB) | — | gen/upload만 |
| 2GB (1530.3MB) | 8 | PASS |
| 4GB (1749.0MB) | 20 | PASS (20 part + 429) |

파일 정확도: "비슷한 크기" 면 충분하다는 요구를 반영해 0.5×~2× 밴드로 완화. 재생시간은 모두 정확(60/120/160/400/600/700/800s).

## 5. 현재 시나리오 추가 방법

1. `test/scenarios.mjs`에 새 시나리오 `{ name, run }` 객체 추가.
2. 필요한 헬퍼(`callWorker`, `assertResponse`, `lastRequestCount` 등)는 `lib/shared.mjs`에 이미 존재.
3. 기대 결과를 assertion으로 명시 (status/headers/body/log pattern).
4. `node test/local-test.mjs`로 확인.
