/**
 * SMS consent rows (`GET /api/public/sms-consent`): campaign eligibility,
 * the projected columns the tool returns, and status counts.
 *
 * The spec's campaign rule: exclude when globalSmsStatus is opted_out, when
 * promotionalSmsStatus is opted_out, or (optionally) when fsmDoNotText is
 * true; promotional `unknown` is not consent. So a phone is eligible only
 * with global `subscribed`, promotional `opted_in`, and fsmDoNotText not true.
 */
import type { Row } from "./client.js";

/** The columns the tool returns, in order. lastConsentEvent is flattened to two of its keys. */
export const CONSENT_COLUMNS = [
  "phoneNumber",
  "serviceTitanCustomerId",
  "globalSmsStatus",
  "promotionalSmsStatus",
  "fsmDoNotText",
  "campaignEligible",
  "lastConsentEvent.eventType",
  "lastConsentEvent.sourceType",
  "updatedAt",
] as const;

export function campaignEligible(row: Row): boolean {
  return row.globalSmsStatus === "subscribed" && row.promotionalSmsStatus === "opted_in" && row.fsmDoNotText !== true;
}

function eventKey(row: Row, key: "eventType" | "sourceType"): unknown {
  const ev = row.lastConsentEvent;
  return ev && typeof ev === "object" && !Array.isArray(ev) ? (ev as Record<string, unknown>)[key] ?? null : null;
}

export function projectConsent(row: Row): Row {
  return {
    phoneNumber: row.phoneNumber ?? null,
    serviceTitanCustomerId: row.serviceTitanCustomerId ?? null,
    globalSmsStatus: row.globalSmsStatus ?? null,
    promotionalSmsStatus: row.promotionalSmsStatus ?? null,
    fsmDoNotText: row.fsmDoNotText ?? null,
    campaignEligible: campaignEligible(row),
    "lastConsentEvent.eventType": eventKey(row, "eventType"),
    "lastConsentEvent.sourceType": eventKey(row, "sourceType"),
    updatedAt: row.updatedAt ?? null,
  };
}

export interface ConsentSummary {
  rows: number;
  globalSmsStatus: Record<string, number>;
  promotionalSmsStatus: Record<string, number>;
  /** "true", "false", or "null" (unknown or not a ServiceTitan customer). */
  fsmDoNotText: Record<string, number>;
  campaignEligible: number;
}

function bump(counts: Record<string, number>, value: unknown): void {
  const key = value === null || value === undefined || value === "" ? "null" : String(value);
  counts[key] = (counts[key] ?? 0) + 1;
}

/** Counts over every row given, largest first within each status. */
export function summarizeConsent(rows: Row[]): ConsentSummary {
  const out: ConsentSummary = { rows: rows.length, globalSmsStatus: {}, promotionalSmsStatus: {}, fsmDoNotText: {}, campaignEligible: 0 };
  for (const r of rows) {
    bump(out.globalSmsStatus, r.globalSmsStatus);
    bump(out.promotionalSmsStatus, r.promotionalSmsStatus);
    bump(out.fsmDoNotText, r.fsmDoNotText);
    if (campaignEligible(r)) out.campaignEligible += 1;
  }
  const sorted = (c: Record<string, number>) => Object.fromEntries(Object.entries(c).sort((a, b) => b[1] - a[1]));
  out.globalSmsStatus = sorted(out.globalSmsStatus);
  out.promotionalSmsStatus = sorted(out.promotionalSmsStatus);
  out.fsmDoNotText = sorted(out.fsmDoNotText);
  return out;
}
