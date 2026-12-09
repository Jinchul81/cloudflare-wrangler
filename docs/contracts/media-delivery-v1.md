# Media Delivery Protocol v1 — Shared Contract

> **단일 진실(single source of truth).** Backend(`viapost`)와 Cloudflare Worker(`cloudflare-wrangler`)가 모두 이 계약을 구현한다. 계약 변경 시 이 문서가 먼저, 그 다음 양쪽 구현 문서와 코드. 충돌 시 먼저 실제 코드와 이 계약을 확인하고, 계약이 틀렸다면 이 문서를 먼저 고쳐야 한다.

```text
MEDIA_DELIVERY_CONTRACT_VERSION = 1
```

| Repository | 구현 문서 |
|---|---|
| `viapost` (Backend) | `docs/prompts/media/implement_media_delivery_backend.md` |
| `cloudflare-wrangler` (Worker) | `docs/prompts/media/implement_media_delivery_infrastructure.md` |

---

## 1. 핵심 원칙

**Media Delivery는 기존 Viapost Media Storage·Publishing 구조를 대체하지 않는 추가 계층이다.**

- 기존 `media_files`/`media_derivative_artifacts`/`PublishMediaResolver`/R2 단일 버킷(`r2BucketName`)/Tenant·OAuth·Publishing Workflow를 재설계하지 않는다.
- Delivery는 **외부 플랫폼이 Viapost URL을 직접 가져가는 경로(PULL_FROM_URL)에만** 적용한다. YouTube는 기존 `youtube-upload.service.ts` → `r2.getObjectStream` → `resumableUploadStream` 스트리밍을 그대로 유지한다 (Provider Grant 없음).
- 실제 코드와 이 문서가 충돌하면 문서를 임의로 따라 기존 코드를 바꾸지 않는다. 먼저 충돌을 확인하고 계약을 고친다.

## 2. R2 Object Key 계약 (단일 정의)

`objectRef`라는 이름은 사용하지 않는다. 세 가지를 분리한다.

| 필드 | 의미 | 소유자 |
|---|---|---|
| `mediaFileId` | Viapost Media DB 파일 ID | Backend |
| `r2ObjectKey` | 실제 R2 버킷 Object Key (= DB `storageKey`, 예 `user/{tenantId}/{userId}/{mediaId}.{ext}`) | Backend |
| `deliveryFileName` | 외부 URL에 표시하는 파일명 (R2 Key와 무관) | Backend |

- Backend는 기존 DB에서 `storageKey`를 가져와 `r2ObjectKey`로 전달한다. `PublishMediaResolver`가 최종 variant(원본/derivative)를 선택한 뒤 그 variant의 `storageKey`를 사용한다. Gateway가 썸네일/원본/derivative를 판단하지 않는다.
- 현재 R2는 **단일 버킷**이다. 따라서 `storageBinding` 식별자는 전달하지 않는다. 단일 버킷 가정이 깨지면 이 계약에 binding을 추가한 뒤 새 버전을 번호 매긴다 (이전 버전과 혼동 금지).
- Worker는 `r2ObjectKey`를 생성·변환하지 않는다. Backend가 지정한 정확한 값만 `MEDIA_BUCKET.get(r2ObjectKey)`로 읽는다.
- URL의 `deliveryFileName`을 R2 Key로 조합하지 않는다.

## 3. URL 계약

### 3.1 신규 계약 (Gateway 발급)

```text
https://media.viapost.net/{SIGNED_BASE64URL}/{deliveryFileName}
```

- 라우팅 페이로드: `{deliveryVersion}/{shardId}/{groupId}/{uuid}`
- Version→Shard 매핑(불변): v1=1, v2=32, v3=64, v4=256, v5=1024. Shard ID는 0부터.
- Backend는 UUIDv4 Idempotency Key만 생성한다. Version·Shard·Group 선택은 Gateway.
- 토큰 바이너리: `formatVersion(1B) || signingKeyId(1B) || routingPayload || HMAC-SHA256(32B)`, 전체 Base64URL(no-padding). HMAC 입력: domain separator + format version + key ID + routing payload + 정규화된 UTF-8 filename. 상수 시간 비교.
- **버전 혼동 금지:** `formatVersion`(토큰 바이너리 형식)과 `deliveryVersion`(Shard 매핑 1~5)과 `signingKeyId`(서명 키 식별자)는 독립 값이다.

### 3.2 Legacy URL (즉시 제거)

기존 형식: `{r2PublicBaseUrl}/{key}?exp={exp}&sig={hex}` (`key`=encodeURI(storageKey) 경로, `sig`=HMAC-SHA256(`MEDIA_SIGN_SECRET`).update(`${key}.${exp}`) hex).

- **신규 Gateway 배포 시점에 Legacy 검증을 즉시 중단한다.** (사용자 결정 — 전환 직후 진행 중 TikTok PULL_FROM_URL 게시 최대 2h URL은 실패할 수 있으며, 신규 grant만 빠르게 정상화한다.)
- `MEDIA_SIGN_SECRET`을 신규 Gateway의 Grant signing key로 재사용하지 않는다.
- Legacy URL 발급 call site(preview 1800s / publish 3600s / TikTok 사진 7200s)는 Gateway `PROVIDER_FETCH`/`DASHBOARD_PREVIEW` grant 발급으로 전환한다. 전환이 완료되면 `presignGetPublic`의 S3-presign fallback과 `buildSignedPublicUrl`은 제거 대상이다.
- Legacy와 신규는 동일 도메인(`media.viapost.net`)을 공유한다. 전환 시점에는 이미 발급된 Legacy URL만 영향을 받으며, 별도 마이그레이션 없이 신규 형식만 발급되도록 Backend call site를 전환한다.

## 4. Hostname / Audience

- Hostname은 소스 코드 상수가 아니라 환경별 설정이다.

```typescript
interface MediaEnvironment {
  MEDIA_PUBLIC_HOSTNAME: string;
  MEDIA_ALLOWED_HOSTNAMES: string[];
}
```

  - Production: `media.viapost.net` / `["media.viapost.net"]`
  - Staging: `media-staging.viapost.net` / `["media-staging.viapost.net"]`
- Gateway는 허용 목록에 없는 hostname에 `404`, `https:` 아닌 protocol에 `400`을 반환한다. Host 헤더만 보지 말고 Custom Domain/Worker 요청 URL 기준으로 검증한다.
- 토큰 HMAC 입력에 `audience = MEDIA_PUBLIC_HOSTNAME`을 포함해 Production 발급 URL의 타 host 재사용을 막는다.
- `docs/ops/media-worker.md`의 hostname 검증 규칙을 유지한다.

## 5. 인증 (HMAC) — 환경변수 컨벤션

기존 `MEDIA_SIGN_SECRET`은 Legacy 전용이며 신규와 분리한다. 신규 Backend→Gateway 인증:

```env
# Backend
DELIVERY_GATEWAY_URL=https://media.viapost.net
DELIVERY_GATEWAY_KEY_ID=viapost-prod-2026-01
DELIVERY_GATEWAY_HMAC_SECRET=...
```

```text
# Gateway (Wrangler Secret, plaintext vars 금지 — 세 keyring 모두 같은 형태)
BACKEND_HMAC_KEYRING      = { "viapost-prod-2026-01": "..." }
GRANT_URL_SIGNING_KEYRING = { "1": "..." }
GRANT_LOOKUP_KEYRING      = { "1": "..." }
```

- 세 keyring은 하나의 rotation 모델을 따른다: 키 교체 시 새 키를 추가해 발급·검증에 동시 사용하고, 그 키가 만든 기존 Grant가 만료된 뒤에야 이전 키를 제거한다.
- **Lookup rotation read/write 규칙**: 신규 fingerprint는 Active Key 하나만 사용(중복 인덱스 금지). 기존 fingerprint 조회는 현재 Key + 보존 중인 이전 Key를 모두 시도해 매칭한다. 기존 Grant는 재생성·재색인하지 않는다. 이전 Key 제거는 해당 Key로 생성된 fingerprint가 더 이상 조회되지 않을 때만 허용한다.
- `DELIVERY_GATEWAY_KEY_ID`는 비밀값이 아닌 키 식별 문자열이다.
- `BACKEND_HMAC_SECRET` / `GRANT_LOOKUP_KEY`라는 구 명칭은 사용하지 않는다. 통일 명칭은 위와 같다.
- 기존 서명 알고리즘·기존 URL 규칙을 변경하지 않는다 (Legacy 제거 전까지).

## 6. Backend → Gateway API

### 6.1 Grant 발급

`POST /_internal/v1/grants` — 요청 본문은 정확히 다음 형태. `fileSizeBytes`는 10진수 문자열(bigint).

```json
{
  "idempotencyKey": "550e8400-e29b-41d4-a716-446655440000",
  "mediaFileId": "media-123",
  "r2ObjectKey": "objects/7d/8c/random-id",
  "deliveryFileName": "video.mp4",
  "fileSizeBytes": "104857600",
  "contentType": "video/mp4",
  "etag": "\"immutable-etag\"",
  "expiresAt": "2026-12-07T10:00:00Z",
  "accessMode": "PROVIDER_FETCH",
  "methods": ["GET", "HEAD"],
  "deliveryId": "delivery-123",
  "generation": 1,
  "tenantId": "tenant-123",
  "policyVersion": 12,
  "policySnapshot": {}
}
```

- 응답: `success`, `grantId`, `generation`, `deliveryVersion`, `shardId`, `groupId`, `url`.
- `workspaceId` 필드는 사용하지 않는다 (Tenant만 존재).

### 6.2 Policy 동기화

`PUT /_internal/v1/tenants/{tenantId}/media-policy` — Backend가 resolved effective policy를 전송한다. `dailyTransferLimitBytes`는 10진수 문자열(bigint).

### 6.2.1 Policy 동기화 페이로드와 Revision 규칙 (B 구조)

Backend는 정책 변경을 트랜잭션(policy update + outbox INSERT)으로 수행한다. 페이로드는 §9.5의 튜플과 해시를 담는다:

```json
{
  "tenantId": "tenant-123",
  "platformPolicyRevision": 2,
  "tenantPolicyVersion": 5,
  "effectivePolicyHash": "sha256:<64-hex>",
  "effectivePolicy": {
    "providerTransferMode": "PULL_FROM_URL",
    "providerGrantTtlSeconds": 7200,
    "dailyTransferLimitBytes": "107374182400",
    "maxConcurrentStreamsPerUser": 1000,
    "sessionRefillPerSecond": 10,
    "sessionBurstCapacity": 120,
    "bearerMaxUniqueIps": 5,
    "ipv6PrefixLength": "64",
    "bearerByteMultiplier": 10,
    "providerByteBudget": null,
    "providerGenerationLimit": 3,
    "quotaTimezone": "UTC",
    "quotaAllocationMode": "DIRECT"
  },
  "effectiveAt": "2026-12-07T10:00:00Z"
}
```

**수신 규칙 (Worker/Gateway가 적용, Backend는 공개만):**

| Worker 적용 튜플](A, B) | 수신 튜플(C, D) + Hash | 결정 |
|---|---|---|
| 없음(null) | 임의 | `APPLY` |
| (1, 1) | (1, 2) | `APPLY` |
| (1, 2) | (2, 2) | `APPLY` |
| (2, 2) | (2, 2) + 같은 Hash | `DUPLICATE_OK` (멱등 재시도) |
| (2, 2) | (2, 2) + 다른 Hash | `CONFLICT` (자동 성공 금지, 수동 검토) |
| (2, 2) | (1, 3) | `STALE` (구 이벤트, 적용 안 함) |

- **정식 fixture:** `apps/backend/test/fixtures/media-policy-revision-vectors.json` — Backend와 Worker 양쪽 테스트에서 동일한 JSON을 읽어 실행한다. Worker 구현 시 이 파일을 미러링해서 사용한다

- **Revision은 정수이며 감소하지 않는다.** 튜플 비교는 `(platformPolicyRevision, tenantPolicyVersion)` 순서.
- **Hash 대상은 Effective Policy 전체**이며, `tenantId`는 포함하지 않는다.
- **Canonical JSON:** 객체 키 정렬(사전식), 배열 순서 보존, 문자열은 그대로, 큰 수(byte 값)는 **10진수 문자열**로 직렬화한다. 해시는 `sha256:` prefix + lowercase hex.
- **수명:** Worker가 저장한 정책은 Durable Object 또는 실제 Worker의 영속 저장 구조에서 복구 가능해야 한다(재기동 시 적용된 튜플+Hash가 조회 가능).
- **Backend는 `SENT`를 Gateway 수락 시에만 쓴다.** Gateway가 없거나 5xx인 경우 이벤트는 PENDING(+backoff)로 유지되어 Gateway 배포 후 재전송된다. `CONFLICT`는 자동 성공 처리 금지.

### 6.3 그 외 내부 API

`GET /_internal/v1/deliveries/{deliveryId}/grants/active`, `POST /_internal/v1/grants/{grantId}/revoke`, `POST /_internal/v1/grants/{grantId}/extend`, `POST /_session/exchange`. 공개: `GET|HEAD /{token}/{filename}`, `GET /healthz`.

### 6.4 HMAC Canonical Request

```text
viapost-media-gateway-request-v1
{keyId}
{unixTimestampSeconds}
{HTTPMethod}
{normalizedPath}
{idempotencyKey}
{sha256OfExactRawBody}
```

HMAC-SHA256 → lowercase hex. 헤더: `X-Viapost-Key-Id`, `X-Viapost-Timestamp`, `X-Viapost-Signature`, `Idempotency-Key`. 정확한 직렬화 바이트를 그대로 전송하고, 재시도 시 동일 Idempotency Key·바디를 유지한다. 5xx/네트워크만 백오프(지터) 재시도, validation 오류는 재시도 금지.

## 7. Grant·질의·인덱스

- Grant lookup: `HMAC-SHA256(GRANT_LOOKUP_KEYRING[keyId], "viapost-grant-index-v1" || UUID)` — raw UUID를 주 식별자로 저장하지 않는다. Fingerprint는 BLOB.
- IP: `CF-Connecting-IP`만 신뢰. IPv4 정규화, IPv6는 configurable prefix(기본 /64)로 정규화, `CLIENT_IP_FINGERPRINT_KEYRING` HMAC만 저장. Gateway entry에서 지문을 잡아 내부로 전달 (Reader Service Binding에서는 추론 금지).

### 7.1 WafBridge — 신뢰 경계 (Public Delivery 적용 전 확정)

WafBridge는 WAF 정책 구현체가 아니라 **Gateway entrypoint의 요청 컨텍스트 어댑터**로만 정의된다. Client IP·fingerprint 결정, Grant 검증, Access Policy 검사는 모두 Gateway entry에서만 수행하며, 검증된 컨텍스트(`X-Gateway-Grant-Fingerprint`, `X-Gateway-Grant-Uuid`, `X-Gateway-Client-Ip`)만이 Reader Service Binding으로 전달된다. Arbitrary `X-Forwarded-For`는 Client IP로 신뢰하지 않는다. Reader는 직접 공개 접근을 허용하지 않으며, Grant 컨텍스트가 없는 호출은 403을 반환한다. WafBridge 모듈은 이 어댑터 책임 범위만 가지며, WAF 규칙 자체는 Cloudflare Edge에서 관리한다.
- **Reader 배포 경계 (P0)**: Reader는 Public Route/Public Custom Domain을 갖지 않는다. `workers_dev=false`로 Preview URL 직접 접근을 차단하고, Gateway→Reader Service Binding만으로 접근한다. Gateway는 클라이언트가 보낸 `X-Gateway-*` 헤더를 그대로 전달하지 않고 검증한 값으로 덮어쓴다. 이 배포 설정은 실 Cloudflare 배포 시에도 검증해야 한다.
- Grant 상태: `ACTIVE | EXPIRED | EXHAUSTED | BLOCKED | REVOKED | COMPLETED | SUPERSEDED`. Block 사유: `IP_LIMIT | BYTE_LIMIT | SUSPICIOUS_ACTIVITY | MANUAL_REVIEW`. 영구 block은 자동 해제 금지.

- `providerByteBudget`는 Provider 카운터 전용 독립 제한이다 (Overall `dailyTransferLimitBytes`와 별개의 카운터). JSON 직렬화 시 `undefined`는 필드 자체를 누락하는 것으로 인코딩한다. Backend가 Gateway로 전달할 때:
  - `undefined` — 기존 Daily Limit(`dailyTransferLimitBytes`)으로 fallback (레거시 호출자 호환)
  - `null` — Provider Budget 무제한 (사용량 기록은 유지)
  - 문자열 숫자 — 명시적인 Provider Budget (10진수 문자열)
  세 상태는 JSON에서 구분 가능해야 하며, `null`과 누락(undefined)은 서로 바꿔서는 안 된다.

### 7.2 Retained Delivery Version (Dispatcher 운영 규칙)

Grant Group의 `deliveryVersion`은 Version이 교체되어도 만료 전까지 유지된다. Dispatcher(`drainPendingIntents`)는 현재 Active Version뿐이 아니라 **명시된 Retained Version 목록(`RETAINED_DELIVERY_VERSIONS`)의 모든 Version**을 순회한다(lookback window `active-N..active`는 안전 보장 불가: 예컨대 v5가 Active이고 lookback=3이면 v1이 누락된다). Version을 Retained 목록에서 제외하려면 운영자가 (a) 해당 Version Grant 모두 만료되고 (b) 미완료 Settlement Intent가 없음을 확인한 뒤에만 허용한다. Dispatcher는 Grant·Tenant 예약을 삭제하지 않는다.



- `DASHBOARD_PREVIEW`: 세션 요구, user/tenant/grant 소유권 검증. Bearer 5-IP·fileSize×10 제한 없음. 세션 rate·user concurrency 적용.
- `PROVIDER_FETCH`: 브라우저 쿠키 없음. Publishing target/delivery job에 연결, 재시도 시 동일 grant 재사용. IP 제한 기본 비활성. Provider transfer budget·generation limit 적용.
- `BEARER_DIRECT`: 서명 URL만. 기본 max unique IP 5, 누적 bytes = fileSize × multiplier(기본 10). 초과 시 영구 BLOCKED.

## 9. Policy — 저장 구조와 상속

### 9.1 저장 (Backend 단일 진실)

| Entity | 역할 |
|---|---|
| `PlatformConfigEntity` | 플랫폼 전역 기본값 (현재 `platform` PK + `uploadLeadTimeMinutes`. media default는 이 행에 typed 컬럼을 추가하는 대신 §9.3 전용 테이블을 쓴다) |
| 전용 `tenant_media_policies` (신규 typed 테이블) | tenant별 media policy. typed 컬럼 + `policyVersion`. `AppConfigEntity`/`ServiceStateEntity`의 범용 KV(JSONB)에 media policy를 넣지 않는다 |
| `ServiceStateEntity` (tenant KV) | Worker 동기화 상태 기록용 `media-delivery` 행: `desiredPolicyVersion`, `appliedPolicyVersion`, `syncStatus`, `lastSyncedAt` (policy 원본이 아님) |

### 9.1.1 B 구조 — Override-only 저장 (단일 정의)

`tenant_media_policies`에 저장되는 것은 **Tenant의 명시적 override만**이다. 플랫폼 기본값은 코드 상수 `PLATFORM_MEDIA_POLICY_DEFAULTS` + `PLATFORM_POLICY_REVISION`으로, 별도의 Tenant 행을 만들지 않는다.

- **필드 상태 규칙:**
  - `override_fields`에 **없음** → 플랫폼 기본값 상속
  - `override_fields`에 있고 값이 있음 → Tenant 값 적용
  - `override_fields`에 있고 값이 `NULL` → 명시적 무제한 (허용 필드만: `dailyTransferLimitBytes`, `providerByteBudget` — §9.5 null 정책)
  - `resetFields`에 있음 → `override_fields`에서 제거(상속 복귀)
- **`override_fields` 비어 있어도 행이 있으면 `persisted=true`이고 `policyVersion`이 유지된다.** 전역 재초기화되지 않는다.
- **행 없음 → `tenantPolicyVersion=0`, `source=DEFAULT`, `persisted=false`**
- `platformPolicyRevision`은 tenant 테이블에 저장하지 않는다.** 코드 상수만으로, 전역 기준 정의다.
- **행 삭제는 하지 않는다.** 전체 reset 시 행을 남기고(version 유지), `override_fields`만 비운다.
- **`source`**는 DB에 저장하지 않고 `override_fields` 길이 기반 식별: 0개 `DEFAULT`, 그 외 `TENANT_OVERRIDE`
- **platform 기본값 변경은 코드+Revision bump로만** 이루어진다(동시성 변경 필요 시 `enqueuePlatformRevisionSync()` CLI `npm run media-policy:sync-platform`로 전역 fan-out한다).
- **마이그레이션 보존 의미:** A snapshot Row가 13개 필드를 모두 `override_fields`로 보존된 Tenant는 Platform 기본값이 바뀌어도 기존 13개 설정을 계속 유지한다. 그렇듯 override_fields를 초기화한 Tenant만 새 기본값을 상속한다. 전체 Tenant에 새 기본값을 강제 적용하려면 별도 reset 마이그레이션/Admin 작업이 필요하다 — 부수적인 Fan-out만으로는 충분하지 않다.

### 9.2 상속 (초기 구조)

```text
Platform Default (PlatformConfig / 전용 테이블의 platform 기본값)
   └── Tenant Media Policy (tenant_media_policies)
       └── Worker (동기화)
```

초기에는 Plan/User override를 만들지 않는다. 기존 Entity에서 관리된다는 사실이 확인된 경우에만 추가한다. 새 Plan/Workspace Entity를 임의로 만들지 않는다.

- `workspaceId`/`WorkspaceMediaPolicy`/`WorkspaceQuotaDO`/`Workspace Daily Quota` 명칭은 사용하지 않는다. Tenant 명칭으로 통일: `TenantMediaPolicy`, DO 이름 `tenant:{tenantId}:quota`, 일일 한도는 "Tenant Daily Transfer Quota".
- Membership: 기존 Backend tenant/user 소속·권한 모델을 사용한다. 새 Membership 테이블을 만들지 않는다.

### 9.3 Outbox

Policy 변경 이벤트는 **`outbox_events`(`OutboxEventEntity`)에 `MEDIA_DELIVERY_POLICY_CHANGED` 타입으로 기록**한다. 기존 미디어 lifecycle 디스패처(MediaLifecycleService, 현재 `MEDIA_DELETE_REQUESTED` 전용)를 확장해 Gateway policy API를 호출한다. `workflow_outbox`는 Publishing/Temporal 전용이므로 사용하지 않는다.

```text
Admin 변경 → DB 트랜잭션(policy update + outbox insert)
  → Event Dispatcher → Gateway policy API → Worker DO update → sync 확인
```

금지: 동일 이벤트 이중 기록, media 전용 신규 outbox 테이블, dispatcher 우회 별도 주기 작업, DB 반영 전 Worker 선행 호출.

### 9.4 Admin API 권한 (기존 RBAC)

별도 역할(`MEDIA_ADMIN` 등) 만들지 않는다.

| 기능 | 필요한 권한 |
|---|---|
| Platform Tenant Media Policy 조회/변경 | 기존 Platform Admin |
| Tenant Policy 조회 | Tenant 소속 + 조회 권한 |
| Tenant Policy Override | Tenant Admin/Owner |
| Tenant 사용량 조회 | Tenant 조회 권한 |
| Grant 취소/재발급 | 해당 파일 소유권 또는 Admin |

Worker는 Backend가 검증한 effective policy만 받으며, Admin 권한을 재구현하지 않는다.

### 9.5 B 구조 운영 규칙

**null(무제한) 허용 필드는 2개뿐이다:**

| 필드 | `null` 허용 | 의미 |
|---|---|---|
| `dailyTransferLimitBytes` | ✅ | 제한 없음(무제한) |
| `providerByteBudget` | ✅ | 제한 없음(무제한) |
| `providerTransferMode` | ❌ | 문자열 필수 — `resetFields`로 상속 |
| `providerGrantTtlSeconds` | ❌ | 양의 정수 필수 |
| `maxConcurrentStreamsPerUser` | ❌ | 양의 정수 필수 |
| `sessionRefillPerSecond` | ❌ | 숫자 필수 |
| `sessionBurstCapacity` | ❌ | 숫자 필수 |
| `bearerMaxUniqueIps` | ❌ | 정수 필수 |
| `ipv6PrefixLength` | ❌ | 문자열 필수 |
| `bearerByteMultiplier` | ❌ | 숫자 필수 |
| `providerGenerationLimit` | ❌ | 정수 필수 |
| `quotaTimezone` | ❌ | 문자열 필수 |
| `quotaAllocationMode` | ❌ | 문자열 필수 |

- `set`에 허용되지 않은 필드의 `null`은 **400 오류** (`resetFields` 사용 안내).
- `set`과 같은 필드의 `resetFields` 동시 사용은 **400 오류**.
- 허용 필드의 `null`은 `override_fields`에 포함하고 DB값 `NULL`로 저장한다.
- **Admin API 계약:** Admin 변경은 정책 업데이트 + outbox INSERT를 **동일 트랜잭션**으로 수행한다. 응답은 `effectivePolicy`, `overrides`, `platformPolicyRevision`, `tenantPolicyVersion`, `source`, `persisted`를 포함한다.
- **Outbox 페이로드는 실제 effective policy를 담는다:** `{tenantId, platformPolicyRevision, tenantPolicyVersion, effectivePolicyHash, effectivePolicy, effectiveAt}` (policySnapshot 빈 객체 금지).
- **DB 바인딩(현재 존재합):** `social_accounts` UNIQUE(tenantId,userId,provider,providerAccountId,status) 부분 유니크 인덱스, `media_delivery_grants` idempotency UNIQUE, `(deliveryId,generation)` UNIQUE, `media_files` FK CASCADE는 보존된다. 004/005 제약 수정은 이 계약 변경으로 금지한다.

## 10. Provider Transfer Mode

Backend가 외부 플랫폼이 파일을 가져가는 방식을 명시한다.

```typescript
type ProviderTransferMode = "FILE_UPLOAD_STREAM" | "PULL_FROM_URL";
```

| Provider 작업 | Mode |
|---|---|
| YouTube 기존 업로드 | `FILE_UPLOAD_STREAM` (기존 `resumableUploadStream` 유지) |
| TikTok Video (현 `initVideoUpload` FILE_UPLOAD) | Phase 1에서 `PULL_FROM_URL`로 전환 |
| TikTok Photo | `PULL_FROM_URL` |

- `PULL_FROM_URL`은 **TikTok에서만** 지원한다 (사진: `PULL_FROM_URL`만 허용, 최대 35개 URL). 다른 플랫폼으로 일반화하지 않는다.
- TikTok 조건: HTTPS, redirect 없음, TikTok Developer Portal에 도메인(`https://media.viapost.net/`) 소유권 등록, 다운로드 중 접근 가능, 최대 1시간 작업. 초기 Grant TTL은 2시간(다운로드 시작 전에 충분한 여유 확인). `PROVIDER_FETCH`, `Browser Session` 사용 안 함, 엄격한 5-IP 제한 제외, 기존 Grant 재사용, redirect 금지.

## 11. PublishMediaResolver / Derivative

```text
Publishing Request → PublishMediaResolver → Resolve variant
  → Resolve actual storageKey → Media Grant 생성 → Gateway
```

Backend가 grant 대상의 최종 `storageKey`(원본 또는 derivative)를 결정한다. Gateway는 variant 종류를 판단하지 않는다. Grant 생성 시 Backend가 size/MIME/ETag를 확인한다. Derivative는 사용자 소유가 아니며, 24h TTL·cleanup 규칙(`docs/rules/backend.md`)을 그대로 적용한다.

## 12. Cache

Cloudflare에는 두 개의 독립 캐시가 있다.

| 캐시 | 용도 |
|---|---|
| Workers Cache | Media Reader(`viapost-media-reader`) 전용. `CACHE_FIRST`에서만 사용 |
| Zone Cache Rules / CDN | 기존 공개 정적 파일 (본 계약 범위 밖) |

- Reader `CACHE_FIRST`: 응답 `Cache-Control: public, max-age=3600` (운영 설정). `R2_ONLY`: `cache: no-store` 우회.
- Gateway(브라우저 응답): preview는 `Cache-Control: private, no-cache` + ETag. Bearer/민감 응답은 `private, no-store`.
- **같은 호스트(`media.viapost.net`)를쓰는 기존 정적 파일이 있으면 신규 Gateway 배포 시 그 경로를 호환 처리하거나, 미디어 전달 도메인과 일반 정적 파일 도메인을 분리한다.** 단순히 Gateway만 배포해 기존 정적 파일이 404/정책 변경되지 않도록 한다. 기존 정적 파일의 캐시 정책을 Workers Cache 정책으로 바꾸지 않는다.

## 13. 전송량 (Quota vs 전송량 분리)

서로 다른 네 지표다.

| 지표 | 의미 |
|---|---|
| Storage Quota | R2에 저장된 파일 용량 (기존) |
| Daily Transfer Quota | Tenant가 하루 동안 client에게 전달한 데이터 (TenantQuotaDO, Dashboard 전용) |
| Grant Byte Budget | grant 단위 누적 전송 상한 (Bearer: fileSize × multiplier) |
| Provider Delivery Budget | publishing job 단위 전송 상한 (generation 간 cumulative) |

- 단위는 **Byte 정수(bigint)**. DB↔Worker 간 소수 GB를 전달하지 않는다. API는 10진수 문자열.
- 기존 storage usage와 media transfer usage를 **이중 차감하지 않는다** (별도 usage type). 실시간 승인·차감은 Worker(TenantQuotaDO)가, 일일 한도·요금제·집계·보고는 Backend가 담당한다.
- Daily timezone은 configurable(기본 UTC). `DIRECT` 모드 우선, `LEASE`는 후속.

## 14. Access-Mode Separation (`DASHBOARD_PREVIEW` vs `PROVIDER_FETCH`)

| 항목 | `DASHBOARD_PREVIEW` | `PROVIDER_FETCH` |
|---|---|---|
| `maxConcurrentStreamsPerUser` | 적용 (기본 1000) | 미적용 |
| Dashboard Session(Token Bucket) | 적용 | 미적용 |
| UserAccessDO Stream Lease | 적용 | 미적용 |
| Tenant Quota(Daily Transfer) | 적용 | 적용 |
| Grant Byte Budget | 적용 | 적용 |
| Provider별 사용량(Tenant×Day×Provider) | 해당 없음 | 적용 |

**규칙 1–7:** (1) `maxConcurrentStreamsPerUser`는 `DASHBOARD_PREVIEW`에만 적용한다.
(2) `PROVIDER_FETCH`는 Dashboard Session/Lease를 사용하지 않는다.
(3) Preview 기본 한도는 1000이다. (4) Lease 정상 반납 시 다음 요청은 즉시 허용된다.
(5) Lease 초과 거절에 별도 사용자 쿨다운을 부여하지 않는다(쿨다운 테이블 없음).
(6) Session Token Bucket과 Stream Lease는 독립적이다.
(7) Provider Fetch는 Tenant Quota / Provider Quota / Grant Byte Budget으로 관리한다.

Lease 생명주기: EOF·cancel·error 시 해제, heartbeat TTL/2, Worker 크래시 시 alarm/만료 복구.
`FULL`은 동시성 한도 오류, `RATE_LIMITED`은 Token Bucket 오류로 구분한다.

## 15. 에러 코드

`INVALID_SIGNATURE`, `GRANT_NOT_FOUND`, `GRANT_EXPIRED`, `GRANT_REVOKED`, `GRANT_IP_LIMIT_EXCEEDED`, `GRANT_BYTE_LIMIT_EXCEEDED`, `SESSION_INVALID`, `SESSION_RATE_LIMITED`, `USER_CONCURRENT_STREAM_LIMIT`, `WORKSPACE_DAILY_QUOTA_EXCEEDED`(→ 명칭은 `TENANT_DAILY_QUOTA_EXCEEDED`로 사용), `READER_UNAVAILABLE`, `INTERNAL_ERROR`.

상태 코드: 401 세션 무효, 403 권한 없음, 404 grant 불명/unknown, 410 만료/revoke, 429 리밋, 502/503 upstream. access-denied는 절대 캐시하지 않는다.

## 16. 결정 기록 (사용자 확정)

| 항목 | 결정 |
|---|---|
| Policy 저장 | 전용 typed 테이블 `tenant_media_policies` 신규 |
| 동기화 | `outbox_events` 확장 (`MEDIA_DELIVERY_POLICY_CHANGED`) |
| Legacy URL | 즉시 제거 (전환 시점 검증 중단) |
| Phase 1 범위 | TikTok 사진+영상 pull (YouTube는 `FILE_UPLOAD_STREAM` 유지) |
| 공통 계약 위치 | `viapost/docs/contracts/media-delivery-v1.md` (본 문서, 단일 기준) |

## 17. 남은 구현 전 확인

- `ServiceStateEntity`에 `media-delivery` 행을 넣는 형태와 디스패처 확장 세부 스키마는 구현 시점의 실제 코드 확인으로 확정한다.
- TikTok 영상 `initVideoUpload`의 PULL_FROM_URL 전환 시 요구 조건·검증 (Domain Prefix, redirect 금지 등)은 §10 그대로.
