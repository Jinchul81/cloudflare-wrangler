# Viapost Media Worker — 최종 문서 개요

> **성격**: 샌드박스 로컬 검증이 완료된 최종 상태의 문서.
> **보안 전제**: 이 프로젝트의 모든 테스트/자동화는 로컬(`127.0.0.1`, in-memory mock)만 사용합니다.
> **원격 계정·R2·Durable Object·그 외 어떤 서비스에도 접근하지 않습니다.** (문서화된 전제이며 전체 스크립트의 기본 실행 모드는 로컬 전용입니다.)

## 1. 프로젝트 목적

비공개 R2 버킷에 저장된 Viapost 미디어 파일을 SNS 플랫폼 등 외부 Fetch 클라이언트에게 안전하게 제공하기 위한 Worker입니다.
백엔드가 HMAC 서명한 단기 유효 URL을 발급하고, Worker가 서명·유효기간·요청 횟수를 검증한 뒤 R2에서 스트리밍합니다.

## 2. 오브젝트·메커니즘 구성요소

| 구성요소 | 설명 |
| --- | --- |
| **R2 비공개 버킷** | 원본 파일 저장소. Worker를 통해서만, 서명 검증 후 읽기. R2 public URL은 절대 활성화하지 않음. |
| **Durable Object (SQLite)** | 서명 URL당 1개 카운터. `idFromName("media-url-v1:" + sig)`로 키잉. `transactionSync`로 원자적 증가/판정. |
| **MAX_REQUESTS** | 카운터 한도 (기본 1000, staging에서는 5). 초과 시 429 + `Retry-After`. |
| **HMAC 비밀키** | `MEDIA_SIGN_SECRET` (Worker secret). 백엔드 서명과 동일한 값. 파일 경로로 커밋 금지. |

## 3. 요청 처리 흐름 (의사 흐름도)

```text
GET/HEAD만 허용
  ├─ (405) PUT/POST/DELETE 거부
  ↓
BUCKET / MEDIA_SIGN_SECRET / REQUEST_COUNTERS 바인딩 검증
  └─ (503) 누락 시 fail-closed
  ↓
MAX_REQUESTS 파싱 (양의 정수만; 그 외 503)
  ↓
오브젝트 키 파싱/확장자 allowlist
  └─ (404) 불허 확장자/경로 이상
  ↓
HMAC 서명 검증 (exp, sig) — ES256와 별개
  ├─ (410) 만료
  ├─ (403) TTL > 2h+60s, 잘못된 서명, 형식 오류, query 오염
  ↓
Range 검증 (단일 byte range만, multi → 400)
  ├─ (400) malformed → 슬롯 미소모
  ↓
카운터 슬롯 예약 (DO에서 원자적으로 consume)
  ├─ (503) DO 오류
  ├─ (429) 한도 초과 (Retry-After: 남은 exp까지)
  ↓
R2에서 head()/get() (Range 적용됨)
  ├─ (404) 없음
  ├─ (416) 만족 불가능한 Range (실 R2 Error (10039))
  ↓
200 / 206 응답 (Range/metadata 반영)
  └─ 구조화 로그 1회 기록 (request_count, outcome)
```

**중요한 의미 단순화:**
- 400(형식 이상)과 403/410(인증 실패)은 **슬롯을 먹지 않습니다**. 그 이후(401 이후 실패)는 **먹습니다**.
- HEAD도 1슬롯을 먹습니다. (코드 주석 634-638행의 의도대로, 의도된 동작)
- 카운터가 1 URL의 signature로 키잉되기 때문에, HEAD용으로 별도 서명을 만들면 **카운터가 분리**됩니다 (실측으로 확인).

## 4. 프로젝트 구조

```text
viapost-media-worker.js   Worker 본체 (904 lines) - fetch + DO
wrangler.jsonc            Wrangler staging 설정
lib/shared.mjs            공용 코어 (서명/mock/로더/assertion)
test/scenarios.mjs        시나리오 목록 (단일 진실 원천)
test/local-test.mjs       러너 1
scripts/automate.mjs      러너 2 (config 검증 + dry-run + localhost dev)
scripts/large-scale-test.mjs  대용량 실측 (ffmpeg gen → 로컬 R2 upload → wrangler dev)
README.md                 요약+보안 경계
docs/00-overview.md       ← 이 문서
docs/01-test-scenarios.md 시나리오 카탈로그
docs/02-manual-test-guide.md 수동 메뉴얼
docs/03-production-checklist.md 프로덕션 체크리스트
docs/04-findings.md 발견/수정 사항
```

`lib/shared.mjs`와 `test/scenarios.mjs`가 두 러너(local-test/automate)에 공유됩니다. 새 시나리오는 `test/scenarios.mjs`에만 추가하면 두 러너에 자동 반영됩니다. mock R2(`MockR2Bucket`)는 R2 Workers API의 single-range GET과 `(10039)` 에러를 재현합니다.

## 5. 디자인 의사결정 (ADR)

| ID | 결정 | 근거 |
| --- | --- | --- |
| ADR-01 | Durable Objects 사용 (KV 아님) | 파이프라이닝 multi-Range 환경에서 KV는 eventually consistent라 카운터를 잃습니다. DO는 단일 조정점. |
| ADR-02 | DO 인스턴스는 signed URL 단위 | URL 발급마다 예산이 리셋. 동일 파일 재다운로드도 신 URL이 필요. |
| ADR-03 | R2 GET 전에 DO에서 슬롯 예약 | 한도 초과 시 R2 읽기를 막는다. (결과: 404/416/5xx도 슬롯 소모 — 의도된 트레이드오프.) |
| ADR-04 | `exports`로 DO 클래스 선언 | 신규 Worker 권장 방식. `migrations`와 혼합 금지. (과거의 `MediaRequestCounter` 최상위 키 버그를 수정.) |
| ADR-05 | Cache-Control 강제 `private, no-store` | R2 메타데이터가 Worker 응답을 public cache로 만들 수 없게. |
| ADR-06 | 구조화 로그에서 URL/exp/sig 원문 제외 | Workers Logs에서 URL이 잘릴 수 있고, 비밀 노출 방지. 대신 `signed_url_id`/`object_key_hash` HMAC만. |

## 6. 키 계약 (Backend HMAC)

```text
signature = lowercase_hex(HMAC_SHA256(UTF8(MEDIA_SIGN_SECRET), UTF8(`${key}.${exp}`)))
key = 디코딩된 기본 R2 키 (Unicode 정규화 금지)
exp = Unix seconds
```

- TTL **2시간 초과(7200s + 60s skew)** → 403
- `exp`가 과거 → 410
- query에 `exp`/`sig` 외 다른 parameter 포함 → 403
- 서명은 소문자 hex 64자만 허용 (대문자 → 403)

## 7. 로컬 실행 가이드 (요점)

자세한 절차는 `docs/02-manual-test-guide.md`, 자동화는 `docs/01-test-scenarios.md`를 참고합니다.

```bash
# 1) 로컬 단위 시나리오
node test/local-test.mjs          # 39 scenarios + syntax check

# 2) 자동화 (시나리오 + config 검증 + dry-run + localhost dev)
node scripts/automate.mjs
CLOUD_TEST=1 node scripts/automate.mjs  # localhost dev 점검까지

# 3) 대용량 실측
node scripts/large-scale-test.mjs          # gen+upload+test (localhost 전용)
```

## 8. 로컬에서 알 수 없는 것 — 프로덕션에서 확인 필요

- **실제 R2의 Range 10039 동작**: 로컬 `wrangler dev`는 범위 밖 Range에 전체 파일(200)을 반환. 실제 R2는 Error `(10039)` → Worker 416. 로컬 sim은 이 동작을 재현 못함.
- **실제 Durable Object 동시성**: 로컬 mock DO는 JS 단일 스레드라 동시성 race가 재현되지 않음.
- **Workers Logs 샘플링**: 고트래픽에선 샘플링될 수 있음 (정확한 과금 원장 근거로 채택 금지).
- **실제 Cloudflare 계정 배포**: 아직 수행하지 않음.
