import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { campaignEligible, projectConsent, summarizeConsent } from "../src/consent.js";
import { startFakeNetic, startServerAgainst, type FakeNetic, type FakeRow, type Seen, type ServerUnderTest } from "./fake-netic.js";

/** SMS consent: eligibility rule, cursor walking, lookups. Every phone and id is invented. */

const GLOBAL = ["subscribed", "opted_out"] as const;
const PROMO = ["opted_in", "opted_out", "unknown"] as const;
const FSM = [false, null, true] as const;

/** 2,500 rows cycling through every status combination. */
function consentRows(): FakeRow[] {
  return Array.from({ length: 2_500 }, (_, i) => ({
    phoneNumber: `+1555555${String(i).padStart(4, "0")}`,
    serviceTitanCustomerId: i % 5 === 0 ? null : 1000 + i,
    globalSmsStatus: GLOBAL[i % 2],
    promotionalSmsStatus: PROMO[i % 3],
    fsmDoNotText: FSM[Math.floor(i / 6) % 3],
    lastConsentEvent: { eventType: i % 2 === 0 ? "opt_in" : "opt_out", occurredAt: "2026-11-01T15:00:00.000Z", sourceType: "text", marketingType: "promotional" },
    updatedAt: "2026-11-01T15:00:00.000Z",
  }));
}
const ROWS = consentRows();
const PAGE = 1000;

/** Cursor pages of PAGE rows over `rows`, as the API pages them, ignoring the requested limit. */
function cursorPage(url: URL, rows: FakeRow[]) {
  const at = Number(url.searchParams.get("cursor") ?? "0");
  const data = rows.slice(at, at + PAGE);
  const next = at + PAGE < rows.length ? String(at + PAGE) : null;
  return { json: { data, pagination: { limit: PAGE, hasMore: next !== null, nextCursor: next } } };
}

let fake: FakeNetic;
let server: ServerUnderTest;
let client: Client;
let seen: Seen[];

beforeAll(async () => {
  fake = await startFakeNetic();
  seen = fake.seen;
  fake.route((url) => {
    if (url.pathname !== "/api/public/sms-consent") return undefined;
    const phone = url.searchParams.get("phoneNumber");
    if (phone) return cursorPage(url, ROWS.filter((r) => r.phoneNumber === phone));
    return cursorPage(url, ROWS);
  });
  server = await startServerAgainst(fake, { NETIC_TENANTS: "stl", NETIC_TENANT_STL_TOKEN: "fake-stl-token" }, "consent-test");
  client = server.client;
});

afterAll(async () => {
  await server?.close();
  await fake?.close();
});

beforeEach(() => {
  seen.length = 0;
});

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;
const textOf = (r: ToolResult) => (r.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");

interface ConsentResult {
  rows: FakeRow[];
  columns: string[];
  returned: number;
  totalRows: number;
  hasMore: boolean;
  pages: number;
  counts: { globalSmsStatus: Record<string, number>; promotionalSmsStatus: Record<string, number>; fsmDoNotText: Record<string, number> };
  campaignEligible: number;
  warnings: string[];
  notes: string[];
}

describe("campaignEligible", () => {
  const row = (g: string, p: string, f: boolean | null) => ({ globalSmsStatus: g, promotionalSmsStatus: p, fsmDoNotText: f });

  it("is true only for subscribed, opted_in, and fsmDoNotText false or null", () => {
    expect(campaignEligible(row("subscribed", "opted_in", false))).toBe(true);
    expect(campaignEligible(row("subscribed", "opted_in", null))).toBe(true);
    expect(campaignEligible({ globalSmsStatus: "subscribed", promotionalSmsStatus: "opted_in" })).toBe(true);
  });

  it("is false for any opted_out, promotional unknown, or fsmDoNotText true", () => {
    expect(campaignEligible(row("opted_out", "opted_in", false))).toBe(false);
    expect(campaignEligible(row("subscribed", "opted_out", false))).toBe(false);
    expect(campaignEligible(row("subscribed", "unknown", false))).toBe(false);
    expect(campaignEligible(row("subscribed", "unknown", null))).toBe(false);
    expect(campaignEligible(row("subscribed", "opted_in", true))).toBe(false);
    expect(campaignEligible(row("opted_out", "opted_out", true))).toBe(false);
  });

  it("projects the row with flattened last event keys and the flag", () => {
    const p = projectConsent(ROWS[0]!);
    expect(Object.keys(p)).toEqual([
      "phoneNumber",
      "serviceTitanCustomerId",
      "globalSmsStatus",
      "promotionalSmsStatus",
      "fsmDoNotText",
      "campaignEligible",
      "lastConsentEvent.eventType",
      "lastConsentEvent.sourceType",
      "updatedAt",
    ]);
    expect(p["lastConsentEvent.eventType"]).toBe("opt_in");
    expect(p.campaignEligible).toBe(true);
  });
});

describe("netic_get_sms_consent", () => {
  it("follows cursors over three pages and counts statuses over every row", async () => {
    const result = await client.callTool({ name: "netic_get_sms_consent", arguments: { tenant: "stl" } });
    expect(result.isError).toBeFalsy();
    const s = result.structuredContent as unknown as ConsentResult;
    expect(seen).toHaveLength(3);
    expect(seen.map((r) => r.url.searchParams.get("cursor"))).toEqual([null, "1000", "2000"]);
    expect(seen.every((r) => r.url.searchParams.get("limit") === "5000")).toBe(true);
    expect(s.pages).toBe(3);
    expect(s.totalRows).toBe(2500);
    expect(s.returned).toBe(50);
    expect(s.rows).toHaveLength(50);
    expect(s.hasMore).toBe(true);
    const expected = summarizeConsent(ROWS);
    expect(s.counts.globalSmsStatus).toEqual({ subscribed: 1250, opted_out: 1250 });
    expect(Object.values(s.counts.promotionalSmsStatus).reduce((a, b) => a + b, 0)).toBe(2500);
    expect(s.counts.promotionalSmsStatus).toEqual(expected.promotionalSmsStatus);
    expect(s.counts.fsmDoNotText).toEqual(expected.fsmDoNotText);
    expect(s.campaignEligible).toBe(ROWS.filter(campaignEligible).length);
    expect(s.campaignEligible).toBeGreaterThan(0);
    expect(s.warnings).toEqual([]);
    expect(s.notes.join(" ")).toMatch(/not listed has no consent record/);
    expect(textOf(result)).toMatch(/hasMore: true/);
  });

  it("sends phone_number as phoneNumber and walks one page", async () => {
    const phone = ROWS[7]!.phoneNumber as string;
    const result = await client.callTool({ name: "netic_get_sms_consent", arguments: { tenant: "stl", phone_number: phone } });
    expect(result.isError).toBeFalsy();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url.searchParams.get("phoneNumber")).toBe(phone);
    const s = result.structuredContent as unknown as ConsentResult;
    expect(s.totalRows).toBe(1);
    expect(s.rows[0]!.phoneNumber).toBe(phone);
    expect(s.hasMore).toBe(false);
  });

  it("says an unlisted phone has no consent record, not consent", async () => {
    const result = await client.callTool({ name: "netic_get_sms_consent", arguments: { tenant: "stl", phone_number: "+15555559999" } });
    const s = result.structuredContent as unknown as ConsentResult;
    expect(s.totalRows).toBe(0);
    expect(s.notes[0]).toMatch(/does not mean consented/);
  });

  it("sends GET to exactly /api/public/sms-consent with the filters", async () => {
    await client.callTool({
      name: "netic_get_sms_consent",
      arguments: { tenant: "stl", service_titan_customer_id: 1001, updated_since: "2026-11-01T00:00:00Z" },
    });
    expect(seen.length).toBeGreaterThan(0);
    for (const r of seen) {
      expect(r.method).toBe("GET");
      expect(r.url.pathname).toBe("/api/public/sms-consent");
      expect(r.auth).toBe("Bearer fake-stl-token");
    }
    expect(seen[0]!.url.searchParams.get("serviceTitanCustomerId")).toBe("1001");
    expect(seen[0]!.url.searchParams.get("updatedSince")).toBe("2026-11-01T00:00:00Z");
  });

  it("refuses a bad updated_since or phone before sending anything", async () => {
    const bad = await client.callTool({ name: "netic_get_sms_consent", arguments: { tenant: "stl", updated_since: "2026-11-01" } });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/updated_since/);
    const phone = await client.callTool({ name: "netic_get_sms_consent", arguments: { tenant: "stl", phone_number: "555-0100" } });
    expect(phone.isError).toBe(true);
    expect(seen).toHaveLength(0);
  });
});

describe("counts only and the cross-tab", () => {
  it("summarizeConsent cross-tabs the three statuses and explains the opted-in gap", () => {
    const rows = [
      { globalSmsStatus: "subscribed", promotionalSmsStatus: "opted_in", fsmDoNotText: false },
      { globalSmsStatus: "subscribed", promotionalSmsStatus: "opted_in", fsmDoNotText: null },
      { globalSmsStatus: "opted_out", promotionalSmsStatus: "opted_in", fsmDoNotText: true },
      { globalSmsStatus: "subscribed", promotionalSmsStatus: "opted_in", fsmDoNotText: true },
      { globalSmsStatus: "subscribed", promotionalSmsStatus: "unknown", fsmDoNotText: null },
    ];
    const s = summarizeConsent(rows);
    expect(s.campaignEligible).toBe(2);
    expect(s.promotionalOptedInNotEligible).toEqual({ rows: 2, globalOptedOut: 1, fsmDoNotText: 2 });
    expect(s.crossTab.reduce((a, c) => a + c.rows, 0)).toBe(5);
    expect(s.crossTab).toContainEqual({ globalSmsStatus: "opted_out", promotionalSmsStatus: "opted_in", fsmDoNotText: "true", rows: 1, campaignEligible: false });
    expect(s.crossTab).toContainEqual({ globalSmsStatus: "subscribed", promotionalSmsStatus: "opted_in", fsmDoNotText: "false", rows: 1, campaignEligible: true });
  });

  it("returns no rows, phones, or customer ids with counts_only or max_rows=0", async () => {
    for (const args of [{ counts_only: true }, { max_rows: 0 }]) {
      const result = await client.callTool({ name: "netic_get_sms_consent", arguments: { tenant: "stl", ...args } });
      expect(result.isError, textOf(result)).toBeFalsy();
      const s = result.structuredContent as unknown as ConsentResult & { countsOnly: boolean; crossTab: unknown[]; promotionalOptedInNotEligible: { rows: number } };
      expect(s.rows).toEqual([]);
      expect(s.countsOnly).toBe(true);
      expect(s.totalRows).toBe(2500);
      const opted = ROWS.filter((r) => r.promotionalSmsStatus === "opted_in").length;
      expect(s.promotionalOptedInNotEligible.rows).toBe(opted - s.campaignEligible);
      expect(s.crossTab.length).toBeGreaterThan(1);
      const text = textOf(result);
      expect(text).not.toMatch(/\+1555555\d{4}/);
      expect(text).toContain("Counts only: no rows returned.");
      expect(text).toMatch(/Promotional opted_in but not campaignEligible: \d+/);
    }
  });
});
