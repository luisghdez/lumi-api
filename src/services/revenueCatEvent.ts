import { timingSafeEqual } from "crypto";

export function webhookAuthorized(received: unknown, expected: string): boolean {
  if (typeof received !== "string" || !expected) return false;
  const left = Buffer.from(received);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export type RevenueCatReceipt = {
  id: string;
  type: string;
  eventTimestampMs: number;
  environment: string | null;
  productId: string | null;
  candidateIds: string[];
};

/**
 * This release records authenticated, deduplicated receipts only.
 * Never infer premium access from a single lifecycle event. TRANSFER has multiple
 * ownership candidates and must be reconciled with authoritative subscriber state
 * in a separate entitlement-sync release.
 */
export function parseRevenueCatReceipt(value: unknown): RevenueCatReceipt | null {
  if (!value || typeof value !== "object") return null;
  const event = value as Record<string, unknown>;
  if (typeof event.id !== "string" || !/^[a-zA-Z0-9_-]{1,180}$/.test(event.id) ||
      typeof event.type !== "string" || !/^[A-Z0-9_]{1,80}$/.test(event.type) ||
      typeof event.event_timestamp_ms !== "number" || !Number.isSafeInteger(event.event_timestamp_ms) ||
      event.event_timestamp_ms < 0) return null;
  const aliases = Array.isArray(event.aliases) ? event.aliases.slice(0, 20) : [];
  const userIds = event.type === "TRANSFER" ? [] :
    [event.app_user_id, event.original_app_user_id, ...aliases]
      .filter((id): id is string => typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id));
  return {
    id: event.id,
    type: event.type,
    eventTimestampMs: event.event_timestamp_ms,
    environment: typeof event.environment === "string" ? event.environment.slice(0, 32) : null,
    productId: typeof event.product_id === "string" ? event.product_id.slice(0, 256) : null,
    candidateIds: [...new Set(userIds)].slice(0, 10),
  };
}
