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
  /** Rows per global x promotional x fsmDoNotText combination, largest first. */
  crossTab: Array<{ globalSmsStatus: string; promotionalSmsStatus: string; fsmDoNotText: string; rows: number; campaignEligible: boolean }>;
  /** Promotional opted_in but not eligible, and why (a row can have both reasons). */
  promotionalOptedInNotEligible: { rows: number; globalOptedOut: number; fsmDoNotText: number };
}

const keyOf = (value: unknown) => (value === null || value === undefined || value === "" ? "null" : String(value));

function bump(counts: Record<string, number>, value: unknown): void {
  const key = keyOf(value);
  counts[key] = (counts[key] ?? 0) + 1;
}

/** Counts over every row given, largest first within each status. */
export function summarizeConsent(rows: Row[]): ConsentSummary {
  const out: ConsentSummary = {
    rows: rows.length,
    globalSmsStatus: {},
    promotionalSmsStatus: {},
    fsmDoNotText: {},
    campaignEligible: 0,
    crossTab: [],
    promotionalOptedInNotEligible: { rows: 0, globalOptedOut: 0, fsmDoNotText: 0 },
  };
  const cells = new Map<string, ConsentSummary["crossTab"][number]>();
  for (const r of rows) {
    bump(out.globalSmsStatus, r.globalSmsStatus);
    bump(out.promotionalSmsStatus, r.promotionalSmsStatus);
    bump(out.fsmDoNotText, r.fsmDoNotText);
    const eligible = campaignEligible(r);
    if (eligible) out.campaignEligible += 1;
    const g = keyOf(r.globalSmsStatus);
    const p = keyOf(r.promotionalSmsStatus);
    const f = keyOf(r.fsmDoNotText);
    const k = `${g}\u0000${p}\u0000${f}`;
    const cell = cells.get(k);
    if (cell) cell.rows += 1;
    else cells.set(k, { globalSmsStatus: g, promotionalSmsStatus: p, fsmDoNotText: f, rows: 1, campaignEligible: eligible });
    if (r.promotionalSmsStatus === "opted_in" && !eligible) {
      out.promotionalOptedInNotEligible.rows += 1;
      if (r.globalSmsStatus !== "subscribed") out.promotionalOptedInNotEligible.globalOptedOut += 1;
      if (r.fsmDoNotText === true) out.promotionalOptedInNotEligible.fsmDoNotText += 1;
    }
  }
  out.crossTab = [...cells.values()].sort((a, b) => b.rows - a.rows);
  const sorted = (c: Record<string, number>) => Object.fromEntries(Object.entries(c).sort((a, b) => b[1] - a[1]));
  out.globalSmsStatus = sorted(out.globalSmsStatus);
  out.promotionalSmsStatus = sorted(out.promotionalSmsStatus);
  out.fsmDoNotText = sorted(out.fsmDoNotText);
  return out;
}
