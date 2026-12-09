# 개별 테스트 메뉴얼 (수동 검증 가이드)

> 로컬 wrangler dev(127.0.0.1) 기준. 프로덕션은 `docs/03-production-checklist.md` 참조.

## 0. 전제조건

```bash
node --version        # v20+ 권장
npx wrangler --version
cp .dev.vars.example .dev.vars   # MEDIA_SIGN_SECRET=local-test-secret 포함
```

파일·버킷이 준비되지 않았다면 먼저 로컬 R2에 파일을 올려야 합니다.

```bash
# 대용량 스케일 파일 로컬 업로드 (한 번만, 이후 .wrangler/state 유지)
node scripts/large-scale-test.mjs gen
node scripts/large-scale-test.mjs upload

# 또는 수동: 현재 dev용 10MB짜리 파일 하나만 올리고 싶다면
ffmpeg -f lavfi -i testsrc2=1280x720:rate=5:duration=60 \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -an \
  /tmp/opencode/video10mb.mp4
npx wrangler r2 object put viapost-media-test/test/large-10mb.mp4 \
  --file=/tmp/opencode/video10mb.mp4 --content-type=video/mp4 --local
```

## 1. wrangler dev 실행

```bash
# .dev.vars에 MAX_REQUESTS=4로 설정 (다음 테스트용, .dev.vars 재기록)
cat > .dev.vars <<'EOF'
MEDIA_SIGN_SECRET=local-test-secret
MAX_REQUESTS=4
EOF

npx wrangler dev --local --port 8787
# → "Ready on http://localhost:8787"
```

## 2. presigned URL 발급 (수동, HMAC 서명 생성)

별도 터미널에서 (Node.js):

```bash
node -e "
const key = 'test/large-10mb.mp4';
const exp = Math.floor(Date.now()/1000) + 3600;
const { createHmac } = require('node:crypto');
const sig = createHmac('sha256', 'local-test-secret').update(key + '.' + exp).digest('hex');
console.log('http://127.0.0.1:8787/' + key + '?exp=' + exp + '&sig=' + sig);
"
```

출력 URL을 `URL` 변수에 저장합니다.

```bash
export URL='<위에서 찍은 url>'
```

## 3. 개별 케이스 (예상 HTTP 상태 + 예상 헤더/본문)

### 3-1 전체 GET

```bash
curl -i "$URL"
# 기대:
# HTTP/1.1 200 OK
# Content-Type: video/mp4
# Content-Length: <파일 실제 바이트 수>
# Cache-Control: private, no-store, max-age=0
# Accept-Ranges: bytes
# 본문: 파일 전체 바이트
```

### 3-2 HEAD

```bash
curl -I "$URL"
# 기대: 200, Content-Length만 있고 본문 없음
```

### 3-3 Range GET

```bash
curl -i -H 'Range: bytes=0-4' "$URL"
# 기대:
# HTTP/1.1 206 Partial Content
# Content-Range: bytes 0-4/<total>
# Content-Length: 5
# 본문: 처음 5 바이트
```

### 3-4 잘못된 Range (슬롯 소모 없음)

```bash
curl -i -H 'Range: bytes=5-2' "$URL"
# 기대: 400 Invalid Range Header
# + 이 요청은 카운터를 먹지 않음 (다음 정상 GET이 여전히 성공)
```

### 3-5 여러 Range

```bash
curl -i -H 'Range: bytes=0-2,5-7' "$URL"
# 기대: 400 (여러 Range는 Worker가 거부)
```

### 3-6 범위 밖 Range (로컬 sim 차이 주의)

```bash
curl -i -H 'Range: bytes=100-200' "$URL"     # 10바이트 파일 기준일 때
# 기대 (로컬 wrangler sim): 200 전체 반환  ← 주의: 로컬 시뮬레이션 한계
# 기대 (실제 R2): 416 + Content-Range: bytes */N
```

### 3-7 If-Range

```bash
curl -i -H 'Range: bytes=0-4' -H 'If-Range: "etag"' "$URL"
# 기대: 200 전체 반환 (Range 무시)
```

### 3-8 잘못된 서명

```bash
curl -i "$URL" --get --data-urlencode "sig=$(printf '0%.0s' {1..64})"
# 또는 URL 수동으로 sig를 0으로 바꾼 버전
# 기대: 403 Forbidden
```

### 3-9 만료 만료 URL

```bash
# 과거 exp로 서명한 URL 발급
node -e "... exp = now - 10 ..."

# 기대: 410 URL Expired
```

### 3-10 TTL 초과 URL

```bash
# 현재 + 3시간(10800s) exp
# 기대: 403 (2시간 초과)
```

### 3-11 허용 안 되는 확장자

```bash
# 서명은 정확하나 키가 .exe 같은 불허 확장자
# 기대: 404 Not Found
```

### 3-12 없는 오브젝트

```bash
# 존재하지 않는 키에 대한 올바른 서명 URL
# 기대: 404 Not Found  (단, 이 시도는 카운터 1슬롯을 먹음)
```

### 3-13 한도 초과 (429) — 가장 핵심

```bash
# 동일한 URL로 4회까지는 200이 나온다
for i in 1 2 3 4; do
  curl -s -o /dev/null -w "req $i: %{http_code}\n" "$URL"
done
# 기대:
# req 1: 200
# req 2: 200
# req 3: 200
# req 4: 200

# 5번째는 거부
curl -i "$URL"
# 기대:
# HTTP/1.1 429 Too Many Requests
# Retry-After: <남은 exp 초>
# 본문: Request Limit Exceeded
```

### 3-14 메서드 거부

```bash
curl -i -X PUT "$URL"
# 기대: 405 Method Not Allowed + Allow: GET, HEAD
```

## 4. 로그 확인

wrangler dev 콘솔에 다음 형태가 실시간으로 나옵니다 (Node util.inspect 형식).

```text
{
  event: 'viapost_media_request',
  request_count: 4,
  object_size: 10493751,
  response_status: 200,
  outcome: 'ok',
  max_requests: 4,
  ...
}
```

금지 패턴 검사:

```bash
# 출력 전역에서 다음이 절대 없어야 함
# - 'exp=' 또는 URL 원문 / 'sig='
# - 미디어 파일 raw key 원문 (예: test/large-...)
# - secret
```

## 5. 자주 나오는 함정

| 증상 | 원인/해결 |
| --- | --- |
| 3-3에서 206이 아닌 200 | Range trigger를 해제했거나 If-Range를 함께 보냄 |
| 3-13의 429가 5번째가 아닌 6번째에 나옴 | HEAD/기존 요청이 같은 서명 카운터에 섞임. 새 exp로 URL 재발급 |
| 3-6이 200으로 나옴 | 로컬 시뮬레이션 한계 (정상). 실제 416은 스테이징에서 확인 |
| `MAX_REQUESTS` 변경이 안 먹음 | wrangler dev 재시작 필요 (env는 시작 시점에 고정) |
| `MEDIA_SIGN_SECRET`이 dev.vars와 안 맞음 | 403. dev.vars 값과 서명시 사용한 secret이 동일한지 확인 |
