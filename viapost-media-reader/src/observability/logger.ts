// Structured logging for the Media Reader.
//
// Mirrors the gateway logger schema (minus DO/settlement fields) so one
// Worker Logs query can span gateway + reader events via `requestId`.
// NEVER log: R2 object keys, grant fingerprint/UUID, token, IP.
import { tracing } from "cloudflare:workers";

export interface ReaderLogEvent {
  event: string;
  requestId?: string;
  deliveryId?: string;
  status?: number;
  outcome?: string;
  errorCode?: string;
  durationMs?: number;
}

export function logReaderEvent(level: "info" | "warn" | "error", event: ReaderLogEvent): void {
  const payload: Record<string, unknown> = { ...event, service: "viapost-media-reader" };
  try {
    const span = tracing.getActiveSpan();
    const ctx = span?.spanContext();
    if (ctx?.traceId && !ctx.traceId.startsWith("0000000")) {
      payload.traceId = ctx.traceId;
    }
  } catch {
    /* ignore */
  }
  if (level === "info") console.log(payload);
  else if (level === "warn") console.warn(payload);
  else console.error(payload);
}

// Slice 77: errorMessage scrub (mirrors the inlined logger in
// src/index.ts, which is the actual emit path — this mirror is imported
// nowhere today but is kept in sync per the index.ts header contract).
// Gateway Slice 31 detectors plus Reader key-path / long-token
// extensions; whole-message "[redacted]" on match, verbatim otherwise.
const UNSAFE_READER_ERROR_MESSAGE_RE = new RegExp(
  [
    "https?://",
    "[a-z][a-z0-9+.-]*://",
    "\\b(?:token|secret|password|passwd|cookie|authorization|hmac|signingsecret|lookupsecret|sessiontoken|granttoken|signature)\\b\\s*[:=]",
    "\\bbearer\\s+\\S+",
    "\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b",
    "\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]+",
    "(?:[\\w.-]+/){2,}[\\w.-]+",
    "(?:[\\w.-]+%2f){2,}[\\w.-]+",
    "[A-Za-z0-9_-]{40,}",
  ].join("|"),
  "i",
);

const REDACTED_READER_ERROR_MESSAGE = "[redacted]";

function scrubReaderErrorMessage(message: string): string {
  return UNSAFE_READER_ERROR_MESSAGE_RE.test(message) ? REDACTED_READER_ERROR_MESSAGE : message;
}

function readerErrorMessage(error: unknown): string {
  try {
    return scrubReaderErrorMessage(error instanceof Error ? error.message : String(error));
  } catch {
    return REDACTED_READER_ERROR_MESSAGE;
  }
}

export function logReaderError(event: ReaderLogEvent, error: unknown): void {
  const payload: Record<string, unknown> = {
    ...event,
    service: "viapost-media-reader",
    errorMessage: readerErrorMessage(error),
  };
  try {
    const span = tracing.getActiveSpan();
    const ctx = span?.spanContext();
    if (ctx?.traceId && !ctx.traceId.startsWith("0000000")) {
      payload.traceId = ctx.traceId;
    }
  } catch {
    /* ignore */
  }
  console.error(payload);
}

export const FORBIDDEN_LOG_FIELDS = ["r2ObjectKey", "grantFingerprint", "grantUuid", "clientIp"] as const;
