import { json } from "../lib/edge";

export function marketUnavailable(error: unknown, operation: string): Response {
  const message = error instanceof Error ? error.message : "unknown error";
  console.error(operation, message);
  const quotaExhausted = /daily row read limit/i.test(message);
  const retryAfterSeconds = quotaExhausted
    ? Math.max(1, Math.ceil((Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + 1) - Date.now()) / 1000))
    : 60;
  return json(
    {
      error: "market_unavailable",
      detail: quotaExhausted
        ? "The database read quota for today is exhausted; retry after midnight UTC."
        : "Market storage is temporarily unavailable; retry shortly.",
    },
    { "Retry-After": String(retryAfterSeconds) },
    503,
  );
}
