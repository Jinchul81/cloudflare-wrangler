# 프로덕션 배포 체크리스트 (샌드박스 종료 이후)

> 범위: 샌드박스 로컬 테스트(`docs/01-test-scenarios.md`, `docs/02-manual-test-guide.md`)가 완료된 이후
> 실제 Cloudflare 계정에 배포하기 전까지 반드시 마쳐야 할 절차.
> **전제**: 샌드박스 로컬에서 39/39 시나리오 + 4개 스케일 실측(10MB~4GB)이 PASS한 상태입니다.
> 본 체크리스트의 아래 단계는 실제 계정에만 수행합니다.

## 0. 완료 조건 (이 체크리스트를 시작하기 전에 이미 달성된 항목)

- [x] `node test/local-test.mjs` 39/39 PASS + JS syntax OK
- [x] `node scripts/automate.mjs` 3/3 (시나리오 + wrangler.jsonc 10항목 + dry-run) PASS
- [x] `scripts/large-scale-test.mjs` 전체 실행 PASS (10MB/500MB/2GB/4GB)
- [x] 실 wrangler dev(127.0.0.1)에서 429 발생 및 `request_count` 로그를 직접 캡처
- [x] 구조화 로그에서 URL/exp/sig/secret 원문 노출 없음 확인

아래부터는 **실제 Cloudflare 계정**에서만 수행하는 단계입니다.

## 1. 사전 준비 — 버킷·Worker 분리

| 항목 | staging | production |
| --- | --- | --- |
| Worker 이름 | `viapost-media-staging` | `viapost-media` (별도) |
| R2 버킷 | `viapost-media-test` | `userinfo` (제약: R2 public 차단 유지) |
| Durable Object namespace | staging 전용 | production 전용 |
| `MEDIA_SIGN_SECRET` | staging용 테스트 비밀 | 운영 Worker secret에 등록 (파일로 남기지 않음) |
| `MAX_REQUESTS` | 5~10 | 1000 (시작값) |

- [ ] Worker와 DO가 **한 번도 배포된 적이 없는 새로운 Worker**인지 확인합니다.
  - 만약 기존 DO namespace가 `migrations`로 이미 생성되어 있다면, `exports` 방식(`durable_objects.exports`)과 **혼합할 수 없습니다**. 마이그레이션 문서의 절차를 따릅니다.
- [ ] **R2 public 차단**을 확인합니다.
  - r2.dev public URL 없음
  - Custom Domain 경로가 버킷이 아닌 Worker로 라우팅하는지 확인
- [ ] `.dev.vars`가 Git에 커밋되지 않았는지 확인합니다 (`.gitignore`에 포함됨).

## 2. Worker 코드와 설정 배포

### 2-1 wrangler.jsonc (production 전용 설정)

프로젝트 실제 Worker 설정은 staging과 분리하여 별도 파일 또는 별도 프로필로 유지합니다.

```jsonc
{
  "name": "viapost-media",
  "main": "./viapost-media-worker.js",
  "compatibility_date": "2026-12-04",
  "r2_buckets": [{ "binding": "BUCKET", "bucket_name": "userinfo" }],
  "durable_objects": {
    "bindings": [{ "name": "REQUEST_COUNTERS", "class_name": "MediaRequestCounter" }],
    "exports": { "MediaRequestCounter": { "type": "durable-object", "storage": "sqlite" } }
  },
  "vars": { "MAX_REQUESTS": "1000" },
  "observability": {
    "enabled": true,
    "head_sampling_rate": 1,
    "logs": { "invocation_logs": false }
  }
}
```

주의: `exports`와 `migrations`를 같은 설정에 동시 존재시키지 않습니다.

### 2-2 비밀 등록

```bash
# 운영 Secret을 Worker secret에 등록 (파일로 남기지 않음)
npx wrangler secret put MEDIA_SIGN_SECRET
# → 프롬프트에서 운영 비밀 입력
```

- [ ] 등록 후 Workers 대시보드에서 해당 secret이 표시되는지 확인합니다.
- [ ] 백엔드 `MEDIA_PUBLISH_URL_TTL_SECONDS`와 Worker의 `MAX_URL_TTL_SECONDS`를 일치시킵니다.

### 2-3 배포 (드라이런 → 실제)

```bash
# 1) 설정 검증 (로컬만)
npx wrangler deploy --dry-run

# 2) 실제 배포는 여기서만 수행
npx wrangler deploy
```

명백히 다음만 확인합니다: Worker 이름, `main`, `BUCKET`/`REQUEST_COUNTERS` 바인딩, `MediaRequestCounter`가 SQLite로 등록되었는지.

## 3. 스테이징 우선 배포 및 검증 (순서대로)

앞 단계에서 스테이징(별도 Worker, 테스트 버킷)에서 검증이 끝난 후에 프로덕션으로 갑니다.

```text
1. 로컬 시나리오 (완료됨)
   ↓
2. Wrangler 로컬 (완료됨)
   ↓
3. Staging 실제 배포 및 테스트 (여기)
   ↓
4. 백엔드 연동 테스트 (HMAC 계약 확인)
   ↓
5. 실제 SNS 플랫폼 Fetch 테스트 (로그 분석)
   ↓
6. 프로덕션 배포
```

### 3-1 staging 실제 배포

- [ ] `viapost-media-staging` Worker를 별도 배포하고, `viapost-media-test` 버킷에 테스트 파일 1 개 업로드.
- [ ] 같은 서명 방법(`HMAC_SHA256(secret, "${key}.${exp}")`)으로 URL 생성, `media.viapost.net` 또는 workers.dev 도메인으로 접근합니다.

### 3-2 필수로 직접 확인할 항목

**a) 실제 R2 Range → 416**
  - 성공 범위 GET: 206 / Content-Range 확인
  -EOF > 범위 GET: 실제 `(10039)` Error → Worker가 **416 + `Content-Range: bytes */N`** 로 변환하는지 확인합니다.
  - 로컬 sim은 이 경로가 `200`으로 빠지므로 staging에서 반드시 직접 검증합니다.

**b) Durable Object 동시성 (실 R2·DO 환경)**
  - 동일 URL로 Range 10개를 동시에 보내도 한도 초과가 발생하지 않는지 확인합니다 (DO `transactionSync` 단위 보장).
  - 카운터가 서버 측 DO에서 몇 개 쌓였는지 로컬 로그로 확인합니다.

**c) Alarm 정리**
  - 만료 후 DO 인스턴스의 저장공간이 `deleteAll()`으로 해제되는지 확인합니다.
  - Cloudflare 대시보드의 DO 스토리지를 확인하고 로그에서 `viapost_media_request` 이후 `$alarm` 관련 로그가 있는지 확인합니다.

**d) Metadata 전달**
  - R2의 `Content-Type`, `Content-Disposition`, `Content-Encoding`, `Cache-Control`, ETag가 실제 응답에 반영되는지 확인합니다.
  - 특히 R2(또는 객체)에 `Cache-Control: public`으로 만든 값이 Worker에서 `private, no-store`로 덮이는지 확인합니다.

**e) 로그**
```bash
npx wrangler tail
```
  또는 Dashboard의 Workers Logs에서 `viapost_media_request` 이벤트의 일관성을 확인합니다.
  - 핵심 필드: `request_count`, `response_status`, `outcome`, `object_size`, 분리된 `signed_url_id`.

## 4. 백엔드 HMAC 호환성 (반드시 확인)

- [ ] 백엔드 `buildSignedPublicUrl()` 구현이 Worker 코드 283-339행의 검증과 동일한지 비교합니다.
  - `signature = lowercase_hex(HMAC_SHA256(UTF8(secret), UTF8("${key}.${exp}")))`
  - key는 decoded R2 키, exp는 Unix seconds, UTF-8 인코딩, 유니코드 정규화 없음
  - 오름차순/내림차순 말고 숫자만. TTL: 백엔드 `MEDIA_PUBLISH_URL_TTL_SECONDS` ≤ 7200 + 60 skew
- [ ] URL에서 `exp`와 `sig` 외에 다른 query param이 포함되지 않는지 (포함 시 403)

## 5. SNS 플랫폼별 다운로드 패턴 확인

- [ ] 실제 SNS 플랫폼으로 게시하고 로그에서 패턴을 관찰한다:
  - HEAD vs 전체 GET
  - RangeGET ratio (얼마나 나눠 요청하는지)
  - retry 비율
  - 한도·상태별 분포 (429, 404, 416)

## 6. 임계값 튜닝 후 Production 배포

| 항목 | staging | production |
| --- | --- | --- |
| `MAX_REQUESTS` | 5~10 | 1000 (관측 후 조정) |
| TTL | 3600 | 7200 |

- [ ] 프로덕션 Worker명을 `viapost-media`로 분리 배포하고 Secret을 별도로 설정합니다.
- [ ] production이 staging에서 실제 배포·확인한 시나리오가 동일하게 PASS하는지 마지막으로 확인합니다.

## 7. 롤백

문제가 발생하면 가장 최근 배포를 되돌립니다.

```bash
npx wrangler rollback   # 또는 배포 히스토리에서 이전 버전 복원
```

위험 완화 전략:

- Web/Backend와 Worker의 URL 변경/서명 규칙 변경은 동시에 반영합니다.
- 미디어 서명은 Worker가 아직 이 URL로 카운터(DO)를 만든 적이 없습니다. 변경 시 재발급하면 신 카운터가 발급됩니다.

## 8. 중단 조건

- **Range 416이 실제 환경에서 416이 아니라 200으로 응답** → Worker의 `(10039)` 에러 식별 코드에서 원인을 찾습니다(R2 API 스펙 변경/로컬 sim과 실제 차이).
- **DO 카운터의 동시성 문제** (한도 사용률이 불안정) → DO SDK의 `transactionSync` 동등 확인.
- **로그에서 비밀 노출** (URL/exp/sig 원문) → `invocation_logs: false` 설정과 `boundedHeader` 160자 검사를 다시 확인합니다.
- **R2 public 노출** → 즉시 r2.dev/custom domain을 제거하고 R2 버킷 접근을 Worker 경유로만 운영합니다.
