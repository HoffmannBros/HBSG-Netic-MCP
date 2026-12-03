import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SCORECARD_ITEM_COLUMNS } from "../src/scorecard.js";
import { startFakeNetic, startServerAgainst, type FakeNetic, type Seen, type ServerUnderTest } from "./fake-netic.js";

/**
 * Drives the built server's tools end to end against a local fake of the
 * Netic API (tests/fake-netic.ts), so paging, footers, counts, and exports
 * are covered without a real token. NETIC_TEST_BUNDLE points it at another
 * build of the server.
 */

/** A synthetic Calls Drill Down export: quoted multi-line transcripts, a blank one, and no row for i4. */
const TRANSCRIPT_CSV = [
  "﻿Tenant,Phone Number,Date,Category,Total Call Duration,ServiceTitan Call ID,AI Call Transcript",
  'Hoffmann STL,+15555550101,09/10/2026 08:00,Booked,1:00,9001,"Agent: Thanks for calling.\nUser: My AC is not cooling, and I want a membership.\nAgent: I can book that."',
  'Hoffmann STL,+15555550102,09/10/2026 09:00,Handled,2:00,9002,"Agent: Hello.\nUser: I need to reschedule my appointment."',
  'Hoffmann STL,+15555550102,09/10/2026 09:00,Transferred,0:30,9003,"Agent: Hello.\nUser: Can I talk to a person about billing?\nAgent: Transferring you."',
  "Hoffmann STL,+15555550104,09/10/2026 10:00,Handled,0:05,9004,",
  "",
].join("\r\n");

let fake: FakeNetic;
let server: ServerUnderTest;
let client: Client;
let seen: Seen[];
let outDir: string;
let transcriptDir: string;

beforeAll(async () => {
  fake = await startFakeNetic();
  seen = fake.seen;
  outDir = await fsp.mkdtemp(path.join(os.tmpdir(), "netic-tools-"));
  transcriptDir = await fsp.mkdtemp(path.join(os.tmpdir(), "netic-transcripts-"));
  await fsp.writeFile(path.join(transcriptDir, "drilldown_export_2026-09-10.csv"), TRANSCRIPT_CSV);
  await fsp.writeFile(path.join(transcriptDir, "drilldown_export_2026-09-11.csv"), "Tenant,Phone Number,Date\r\nHoffmann STL,+1,09/10/2026 08:00\r\n");
  server = await startServerAgainst(
    fake,
    {
      NETIC_TENANTS: "stl",
      NETIC_TENANT_STL_TOKEN: "fake-stl-token",
      NETIC_OUTPUT_DIR: outDir,
      NETIC_TRANSCRIPT_DIR: transcriptDir,
    },
    "tools-test",
  );
  client = server.client;
});

afterAll(async () => {
  await server?.close();
  await fake?.close();
  if (outDir) await fsp.rm(outDir, { recursive: true, force: true });
  if (transcriptDir) await fsp.rm(transcriptDir, { recursive: true, force: true });
});

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;
const textOf = (r: ToolResult) => (r.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");
const range = { start: "2026-09-01", end: "2026-09-07" };

describe("tools against a fake Netic API", () => {
  it("auto-pages interactions up to max_rows and says hasMore in the footer", async () => {
    seen.length = 0;
    const result = await client.callTool({ name: "netic_get_interactions", arguments: { tenant: "STL", modality: "call", max_rows: 150, ...range } });
    expect(result.isError).toBeFalsy();
    const text = textOf(result);
    expect(text).toContain("150 of 1234 row(s)");
    expect(text).toContain("hasMore: true");
    expect(text).toMatch(/\| date \| /);
    // phoneNumber is opt-in: listed as available, not shown by default.
    expect(text).not.toMatch(/\| phoneNumber \|/);
    expect(seen.every((s) => s.method === "GET")).toBe(true);
    expect(seen[0]?.auth).toBe("Bearer fake-stl-token");
    expect(seen[0]?.url.searchParams.get("createdOnOrAfter")).toBe("2026-09-01");
    expect(seen[0]?.url.searchParams.get("createdBefore")).toBe("2026-09-07");
    expect(seen[0]?.url.searchParams.get("modality")).toBe("call");
    expect(text).not.toContain("fake-stl-token");
  });

  it("counts every row across pages, grouped by two fields", async () => {
    const result = await client.callTool({
      name: "netic_count",
      arguments: { tenant: "stl", report: "interactions", modality: "call", group_by: ["category", "leadSource"], ...range },
    });
    const text = textOf(result);
    expect(result.isError).toBeFalsy();
    expect(text).toMatch(/^1234 inbound interactions/);
    expect(text).toContain("| Not Booked | (blank) | 617 |");
    expect(text).toContain("hasMore: false");
    const s = result.structuredContent as { total: number; groupCount: number };
    expect(s.total).toBe(1234);
    expect(s.groupCount).toBe(3);
  });

  it("applies where filters in counts", async () => {
    const result = await client.callTool({
      name: "netic_count",
      arguments: { tenant: "stl", report: "interactions", modality: "call", group_by: ["leadSource"], where: { category: "booked" }, ...range },
    });
    expect((result.structuredContent as { total: number }).total).toBe(309);
    expect(textOf(result)).toContain("309 matching row(s) from 1234 scanned");
  });

  it("exports every row to CSV", async () => {
    const result = await client.callTool({
      name: "netic_export",
      arguments: { tenant: "stl", report: "interactions", modality: "call", filename: "all", ...range },
    });
    expect(result.isError).toBeFalsy();
    const s = result.structuredContent as { path: string; rows: number };
    expect(s.rows).toBe(1234);
    expect(path.dirname(s.path)).toBe(outDir);
    const csv = await fsp.readFile(s.path, "utf8");
    expect(csv.split("\r\n").filter(Boolean)).toHaveLength(1235);
  });

  it("forces JSON on outbound calls and omits transcripts inline", async () => {
    seen.length = 0;
    const result = await client.callTool({ name: "netic_get_outbound_calls", arguments: { tenant: "stl", agent_ids: ["12", 34], ...range } });
    const text = textOf(result);
    expect(seen[0]?.url.searchParams.get("format")).toBe("json");
    expect(seen[0]?.url.searchParams.get("agentId")).toBe("12,34");
    expect(text).not.toContain("very long transcript");
    expect(text).toMatch(/Transcripts omitted/);
  });

  it("keeps transcripts in exports by default", async () => {
    const result = await client.callTool({ name: "netic_export", arguments: { tenant: "stl", report: "outbound_calls", format: "json", ...range } });
    const s = result.structuredContent as { path: string };
    const rows = JSON.parse(await fsp.readFile(s.path, "utf8")) as Array<{ transcript?: string }>;
    expect(rows[0]?.transcript).toBe("very long transcript");
  });

  it("passes a raw GET through and shows the pagination footer", async () => {
    const result = await client.callTool({
      name: "netic_api_call",
      arguments: { tenant: "stl", path: "/api/public/metrics/bookings/referrer", params: { createdOnOrAfter: "2026-09-01", createdBefore: "2026-09-01" } },
    });
    const text = textOf(result);
    expect(result.isError).toBeFalsy();
    expect(text).toContain("x@example.test");
    expect(text).toContain("totalRecords 1");
  });

  it("puts inline rows in structuredContent, which is all Claude's client shows the model", async () => {
    const result = await client.callTool({ name: "netic_get_interactions", arguments: { tenant: "stl", modality: "call", max_rows: 3, ...range } });
    const s = result.structuredContent as { rows: Array<Record<string, unknown>>; columns: string[]; returned: number };
    expect(s.returned).toBe(3);
    expect(s.rows).toHaveLength(3);
    expect(Object.keys(s.rows[0] ?? {})).toEqual(s.columns);
    expect(s.rows[0]?.category).toBe("Booked");

    const raw = await client.callTool({
      name: "netic_api_call",
      arguments: { tenant: "stl", path: "/api/public/metrics/bookings/referrer", params: { createdOnOrAfter: "2026-09-01", createdBefore: "2026-09-01" } },
    });
    expect((raw.structuredContent as { rows: Array<Record<string, unknown>> }).rows[0]?.referrer_email).toBe("x@example.test");
  });

  it("sends startDate and endDate for utilization and shows the board cell", async () => {
    seen.length = 0;
    const result = await client.callTool({ name: "netic_get_utilization", arguments: { tenant: "stl", start: "2026-09-24", end: "2026-09-24" } });
    expect(result.isError).toBeFalsy();
    const url = seen[0]?.url;
    expect(url?.searchParams.get("startDate")).toBe("2026-09-24");
    expect(url?.searchParams.get("endDate")).toBe("2026-09-24");
    expect(url?.searchParams.has("createdOnOrAfter")).toBe(false);
    const text = textOf(result);
    expect(text).toContain("37 jobs · 99%");
    expect(text).toContain("23 jobs · No shifts");
    expect(text).toContain("timeZone America/Denver");
    expect(text).toContain("Live board");
    const s = result.structuredContent as { rows: Array<Record<string, unknown>>; timeZone: string };
    expect(s.timeZone).toBe("America/Denver");
    expect(s.rows).toHaveLength(3);
    expect(s.rows[1]).toMatchObject({ name: "HVAC Maintenance", board: "23 jobs · No shifts", percentBooked: null });
  });

  it("splits a 45-day utilization range into 31-day requests with no gaps or overlaps", async () => {
    seen.length = 0;
    const result = await client.callTool({
      name: "netic_get_utilization",
      arguments: { tenant: "stl", start: "2026-08-01", end: "2026-09-14", type: "group", max_rows: 5000 },
    });
    expect(result.isError).toBeFalsy();
    const windows = seen.map((s) => [s.url.searchParams.get("startDate"), s.url.searchParams.get("endDate")]);
    expect(windows).toEqual([
      ["2026-08-01", "2026-08-31"],
      ["2026-09-01", "2026-09-14"],
    ]);
    const s = result.structuredContent as { rows: Array<{ date: string }>; totalRecords: number };
    expect(s.rows).toHaveLength(45);
    expect(new Set(s.rows.map((r) => r.date)).size).toBe(45);
    expect(s.totalRecords).toBe(135);
    expect(textOf(result)).toContain("range split into 2 requests");
  });

  it("filters utilization by name, ignoring case and stray spaces", async () => {
    const result = await client.callTool({ name: "netic_get_utilization", arguments: { tenant: "stl", start: "2026-09-24", end: "2026-09-24", name: " hvac maintenance " } });
    expect((result.structuredContent as { rows: unknown[] }).rows).toHaveLength(1);
  });

  it("passes a snapshot through and says so in the footer", async () => {
    seen.length = 0;
    const result = await client.callTool({
      name: "netic_get_utilization",
      arguments: { tenant: "stl", start: "2026-09-24", end: "2026-09-24", snapshot_date: "2026-09-23", snapshot_time: "08:00" },
    });
    expect(seen[0]?.url.searchParams.get("snapshotDate")).toBe("2026-09-23");
    expect(seen[0]?.url.searchParams.get("snapshotTime")).toBe("08:00");
    expect(textOf(result)).toContain("Point in time: board as it stood at 2026-09-23T23:59:59.999-06:00");
  });

  it("refuses snapshot_time without snapshot_date before calling the API", async () => {
    seen.length = 0;
    const result = await client.callTool({ name: "netic_get_utilization", arguments: { tenant: "stl", start: "2026-09-24", end: "2026-09-24", snapshot_time: "08:00" } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/snapshotTime needs snapshotDate/);
    expect(seen).toHaveLength(0);
  });

  it("sums utilization per group and recomputes % booked from the sums", async () => {
    const result = await client.callTool({
      name: "netic_count",
      arguments: { tenant: "stl", report: "utilization", aggregate: "sum", group_by: ["type", "name"], start: "2026-09-20", end: "2026-09-26" },
    });
    expect(result.isError).toBeFalsy();
    const s = result.structuredContent as { groups: Array<{ values: string[]; rows: number; jobHours: number; availableHours: number; percentBooked: number | null }> };
    const group = s.groups.find((g) => g.values[0] === "group");
    expect(group).toMatchObject({ rows: 7, jobHours: 614.6, availableHours: 622.3, percentBooked: 99 });
    expect(s.groups.find((g) => g.values[1] === "HVAC Maintenance")?.percentBooked).toBeNull();
    expect(textOf(result)).not.toContain("Warning:");
    expect(textOf(result)).toContain("Warnings: none.");
  });

  it("warns when a sum mixes group rows with their member units", async () => {
    const result = await client.callTool({
      name: "netic_count",
      arguments: { tenant: "stl", report: "utilization", aggregate: "sum", group_by: ["date"], start: "2026-09-24", end: "2026-09-24" },
    });
    expect(textOf(result)).toMatch(/Warning: these totals mix group rows with business_unit rows/);
    expect((result.structuredContent as { mixesTypes: boolean }).mixesTypes).toBe(true);
    expect((result.structuredContent as { warnings: string[] }).warnings).toEqual([expect.stringMatching(/^these totals mix group rows with business_unit rows/)]);
  });

  it("builds scheduler leads with follow-up flags and a summary", async () => {
    seen.length = 0;
    const result = await client.callTool({ name: "netic_get_scheduler_leads", arguments: { tenant: "stl", ...range } });
    expect(result.isError).toBeFalsy();
    const s = result.structuredContent as {
      summary: { leads: number; booked: number; abandoned: number; recovered: number; stillBounced: number };
      rows: Array<Record<string, unknown>>;
      fetchStart: string;
    };
    expect(s.summary).toMatchObject({ leads: 4, booked: 1, abandoned: 3, recovered: 2, stillBounced: 1 });
    expect(s.fetchStart).toBe("2026-08-25");
    const byName = (n: string, booked: string) => s.rows.find((r) => r.Name === n && r.Booked === booked);
    expect(byName("A", "No")).toMatchObject({ contacted_later: "Yes", contacted_later_category: "Booked", recovered: "Yes", "Furthest Stage Reached": "Schedule (stage 4 of 6)" });
    expect(byName("B", "No")).toMatchObject({ booked_later: "Yes", attempt: 2, recovered: "Yes" });
    expect(byName("D", "No")).toMatchObject({ contacted_later: "No", recovered: "No" });
    const paths = new Set(seen.map((x) => x.url.pathname));
    expect(paths).toEqual(new Set(["/api/public/metrics/scheduler/sessions", "/api/public/metrics/interactions"]));
    expect(new Set(seen.filter((x) => x.url.pathname.endsWith("/interactions")).map((x) => x.url.searchParams.get("modality")))).toEqual(
      new Set(["call", "inbound_text", "recapture_text"]),
    );
    expect(seen.find((x) => x.url.pathname.endsWith("/sessions"))?.url.searchParams.get("createdOnOrAfter")).toBe("2026-08-25");
    expect(textOf(result)).toContain("4 lead(s)");
    expect((result.structuredContent as { followUp: Record<string, unknown> }).followUp).toMatchObject({ contactsChecked: true, windowDays: 7, windowStillOpen: false });
  });

  it("leaves only the still-bounced leads for a digest, and skips contacts when asked", async () => {
    seen.length = 0;
    const result = await client.callTool({
      name: "netic_get_scheduler_leads",
      arguments: { tenant: "stl", booked: "no", exclude_recovered: true, check_contacts: false, ...range },
    });
    const s = result.structuredContent as { rows: Array<Record<string, unknown>> };
    expect(s.rows.map((r) => r.Name)).toEqual(["A", "D"]);
    expect(seen.every((x) => x.url.pathname.endsWith("/scheduler/sessions"))).toBe(true);
    expect(textOf(result)).toContain("contact check skipped");
    const f = (result.structuredContent as { followUp: { contactsChecked: boolean; interactionsChecked: number | null; caveat: string } }).followUp;
    expect(f).toMatchObject({ contactsChecked: false, interactionsChecked: null });
    expect(f.caveat).toMatch(/contacts were not checked/);
  });

  it("counts scheduler leads by an export column", async () => {
    const result = await client.callTool({ name: "netic_count", arguments: { tenant: "stl", report: "scheduler_leads", group_by: ["Service"], where: { Booked: "No" }, ...range } });
    expect(result.isError).toBeFalsy();
    const s = result.structuredContent as { total: number; groups: Array<{ values: string[]; count: number }> };
    expect(s.total).toBe(3);
    expect(s.groups[0]).toEqual({ values: ["AC Repair"], count: 2 });
    expect(textOf(result)).toMatch(/^3 online scheduler leads/);
    expect((result.structuredContent as { followUp?: { contactsChecked: boolean } }).followUp?.contactsChecked).toBe(true);
  });

  it("exports scheduler leads with the export's header order", async () => {
    const result = await client.callTool({ name: "netic_export", arguments: { tenant: "stl", report: "scheduler_leads", check_contacts: false, ...range } });
    expect(result.isError).toBeFalsy();
    const s = result.structuredContent as { path: string; rows: number };
    expect(s.rows).toBe(4);
    expect(path.basename(s.path)).toBe("netic_stl_scheduler_leads_2026-09-01_2026-09-07.csv");
    const header = (await fsp.readFile(s.path, "utf8")).replace(/^﻿/, "").split(/\r?\n/)[0];
    expect(header?.startsWith("Tenant,Date,Name,Identified By,Phone Number,Street Address,City,State,Zip Code,Booked,Furthest Stage Reached,Service,UTM Source,UTM Medium,UTM Campaign,")).toBe(true);
  });

  it("refuses aggregate=sum on reports other than utilization", async () => {
    const result = await client.callTool({
      name: "netic_count",
      arguments: { tenant: "stl", report: "interactions", modality: "call", aggregate: "sum", group_by: ["category"], ...range },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/applies only to report=utilization/);
  });

  describe("columns and warnings in structuredContent", () => {
    type Structured = { rows: Array<Record<string, unknown>>; availableColumns: string[]; warnings: string[]; notes: string[]; returned: number };

    it("lists every column and sends an empty warnings array when all is well", async () => {
      const result = await client.callTool({ name: "netic_get_interactions", arguments: { tenant: "stl", modality: "call", max_rows: 2, ...range } });
      const s = result.structuredContent as Structured;
      expect(s.availableColumns).toEqual(expect.arrayContaining(["id", "tenant", "date", "category", "leadSource", "phoneNumber", "trade", "reason"]));
      expect(s.warnings).toEqual([]);
      expect(s.notes).toEqual([expect.stringMatching(/UTC \(Z\).*local_times=true/)]);
      expect(textOf(result)).toContain("Warnings: none.");
    });

    it("warns about a fields name that no row has, instead of returning blank rows silently", async () => {
      const result = await client.callTool({
        name: "netic_get_scheduler_bookings",
        arguments: { tenant: "stl", fields: ["status", "nonexistent_col"], max_rows: 1, ...range },
      });
      const s = result.structuredContent as Structured;
      expect(s.warnings).toHaveLength(1);
      expect(s.warnings[0]).toMatch(/^fields not in any of the 1 scanned row\(s\): nonexistent_col, so those columns are blank\..*Available columns: id, booked_at, referrer_email, status\./);
      expect(textOf(result)).toContain("Warning: fields not in any");
    });

    it("warns about a where column no row has, and still lists the columns when nothing matched", async () => {
      const result = await client.callTool({ name: "netic_get_interactions", arguments: { tenant: "stl", modality: "call", where: { Category: "Booked" }, max_rows: 5, ...range } });
      const s = result.structuredContent as Structured;
      expect(s.returned).toBe(0);
      expect(s.availableColumns).toContain("category");
      expect(s.warnings[0]).toMatch(/^where column\(s\) not in any of the 1234 scanned row\(s\): Category\. A missing column reads as blank/);
    });

    it("does not warn about the board column it adds to utilization", async () => {
      const result = await client.callTool({ name: "netic_get_utilization", arguments: { tenant: "stl", start: "2026-09-24", end: "2026-09-24", fields: ["name", "board"] } });
      const s = result.structuredContent as Structured;
      expect(s.warnings).toEqual([]);
      expect(s.notes).toEqual(["timeZone America/Denver", "Live board"]);
    });

    it("tells an unknown group_by column apart from one that exists but is blank", async () => {
      const unknown = await client.callTool({ name: "netic_count", arguments: { tenant: "stl", report: "outbound_calls", group_by: ["agentName"], ...range } });
      const u = unknown.structuredContent as Structured;
      expect(u.warnings).toEqual([expect.stringMatching(/^group_by column\(s\) not in any of the 4 scanned row\(s\): agentName, so every row groups as \(blank\)\..*agent_name/)]);
      const blank = await client.callTool({ name: "netic_count", arguments: { tenant: "stl", report: "outbound_calls", group_by: ["call_type"], ...range } });
      expect((blank.structuredContent as Structured).warnings).toEqual(["Every row is blank for call_type. The column exists but has no values in these rows."]);
      expect(textOf(blank)).toContain("Warning: Every row is blank for call_type.");
    });

    it("warns about where and fields names in exports", async () => {
      const result = await client.callTool({ name: "netic_export", arguments: { tenant: "stl", report: "referrer_bookings", fields: ["status", "bogus"], where: { Status: "Booked" }, ...range } });
      const s = result.structuredContent as Structured & { rows: number };
      expect(s.rows).toBe(0);
      expect(s.warnings.map((w) => w.split(":")[0])).toEqual(["fields not in any of the 1 scanned row(s)", "where column(s) not in any of the 1 scanned row(s)"]);
    });
  });

  describe("outbound CSR call scorecards", () => {
    type Structured = { rows: Array<Record<string, unknown>>; columns: string[]; availableColumns: string[]; warnings: string[] };

    it("derives the qa_* columns even with transcripts omitted, and shows them by default", async () => {
      const result = await client.callTool({ name: "netic_get_outbound_calls", arguments: { tenant: "stl", ...range } });
      expect(result.isError).toBeFalsy();
      const s = result.structuredContent as Structured;
      expect(s.columns).toEqual(expect.arrayContaining(["qa_score", "qa_is_lead", "qa_is_booked", "qa_is_flagged", "qa_is_excused", "qa_scored_items", "qa_na_items"]));
      expect(s.availableColumns).not.toContain("transcript");
      expect(s.availableColumns).not.toContain("analysis");
      const byId = Object.fromEntries(s.rows.map((r) => [r.service_titan_call_id, r]));
      expect(byId["802"]).toMatchObject({ qa_score: 0.4, qa_is_flagged: true, qa_is_booked: false, qa_scored_items: 2, qa_na_items: 1 });
      expect(byId["801"]).toMatchObject({ qa_score: null, qa_is_flagged: null });
      expect(byId["804"]).toMatchObject({ qa_score: null });
      expect(s.warnings).toEqual([]);
    });

    it("filters on a derived column and adds per-item detail on request", async () => {
      const result = await client.callTool({
        name: "netic_get_outbound_calls",
        arguments: { tenant: "stl", where: { qa_is_flagged: "true" }, include_scorecard: true, ...range },
      });
      const s = result.structuredContent as Structured;
      expect(s.rows).toHaveLength(1);
      expect(s.columns.at(-1)).toBe("qa_items");
      expect(s.rows[0]?.qa_items).toEqual([
        { section: "Options Were Reviewed", item: "Make Clear the Decision Is the Customer's", score: 0.2, reason: "Invented reason one." },
        { section: "Recorded Line / All Parties Aware", item: "State the Line Is Recorded", score: 1, reason: "Invented reason three." },
      ]);
      expect(s.rows[0]).not.toHaveProperty("transcript");
    });

    it("averages qa_score per CSR, skipping calls with no scorecard", async () => {
      const result = await client.callTool({
        name: "netic_count",
        arguments: { tenant: "stl", report: "outbound_calls", aggregate: "avg", value: "qa_score", group_by: ["agent_name"], ...range },
      });
      expect(result.isError).toBeFalsy();
      const s = result.structuredContent as { total: number; n: number; avg: number; skipped: number; groups: unknown[]; warnings: string[] };
      expect(s).toMatchObject({ total: 4, n: 2, avg: 0.6, skipped: 2, warnings: [] });
      expect(s.groups).toEqual([
        { values: ["Agent Two"], rows: 2, n: 2, avg: 0.6, min: 0.4, max: 0.8 },
        { values: ["A"], rows: 1, n: 0, avg: null, min: null, max: null },
        { values: ["Agent Three"], rows: 1, n: 0, avg: null, min: null, max: null },
      ]);
      expect(textOf(result)).toMatch(/^Average of qa_score over 2 of 4 outbound CSR calls .*: 0\.6, in 3 group\(s\)\. 2 row\(s\) skipped/);
    });

    it("averages string durations and counts flagged calls per CSR", async () => {
      const avg = await client.callTool({
        name: "netic_count",
        arguments: { tenant: "stl", report: "outbound_calls", aggregate: "avg", value: "call_duration_seconds", group_by: ["agent_name"], ...range },
      });
      expect((avg.structuredContent as { groups: Array<{ values: string[]; avg: number }> }).groups[0]).toMatchObject({ values: ["Agent Two"], avg: 90 });
      const count = await client.callTool({ name: "netic_count", arguments: { tenant: "stl", report: "outbound_calls", group_by: ["agent_name", "qa_is_flagged"], ...range } });
      expect((count.structuredContent as { groups: unknown[] }).groups).toEqual([
        { values: ["A", "(blank)"], count: 1 },
        { values: ["Agent Three", "(blank)"], count: 1 },
        { values: ["Agent Two", "false"], count: 1 },
        { values: ["Agent Two", "true"], count: 1 },
      ]);
    });

    it("rolls scorecard items up across calls for the items CSRs miss most", async () => {
      const result = await client.callTool({
        name: "netic_count",
        arguments: { tenant: "stl", report: "outbound_scorecard_items", aggregate: "avg", value: "score", group_by: ["section", "item"], ...range },
      });
      expect(result.isError).toBeFalsy();
      const s = result.structuredContent as { total: number; groups: unknown[]; warnings: string[]; scanned: number };
      expect(s.total).toBe(4);
      expect(s.scanned).toBe(4);
      expect(s.warnings).toEqual([]);
      expect(s.groups).toEqual([
        { values: ["Options Were Reviewed", "Make Clear the Decision Is the Customer's"], rows: 2, n: 2, avg: 0.4, min: 0.2, max: 0.6 },
        { values: ["Recorded Line / All Parties Aware", "State the Line Is Recorded"], rows: 2, n: 2, avg: 1, min: 1, max: 1 },
      ]);
      const unknown = await client.callTool({ name: "netic_count", arguments: { tenant: "stl", report: "outbound_scorecard_items", group_by: ["parameter"], ...range } });
      expect((unknown.structuredContent as { warnings: string[] }).warnings[0]).toMatch(/^group_by column\(s\) not in any of the 4 scanned row\(s\): parameter/);
    });

    it("refuses avg without a value column", async () => {
      const result = await client.callTool({ name: "netic_count", arguments: { tenant: "stl", report: "outbound_calls", aggregate: "avg", group_by: ["agent_name"], ...range } });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/aggregate=avg needs value/);
    });

    it("exports the qa_* columns and the item rows", async () => {
      const calls = await client.callTool({ name: "netic_export", arguments: { tenant: "stl", report: "outbound_calls", include_transcript: false, format: "json", ...range } });
      const c = calls.structuredContent as { path: string; columns: string[] };
      expect(c.columns).toEqual(expect.arrayContaining(["qa_score", "qa_is_flagged"]));
      expect(c.columns).not.toContain("transcript");
      const rows = JSON.parse(await fsp.readFile(c.path, "utf8")) as Array<Record<string, unknown>>;
      expect(rows.find((r) => r.id === "c3")).toMatchObject({ qa_score: 0.8, qa_is_flagged: false });

      const items = await client.callTool({ name: "netic_export", arguments: { tenant: "stl", report: "outbound_scorecard_items", ...range } });
      const s = items.structuredContent as { path: string; rows: number };
      expect(s.rows).toBe(4);
      const lines = (await fsp.readFile(s.path, "utf8")).replace(/^﻿/, "").split(/\r?\n/).filter(Boolean);
      expect(lines[0]).toBe(SCORECARD_ITEM_COLUMNS.join(","));
      expect(lines).toHaveLength(5);
    });

    it("searches outbound transcripts by speaker and counts matches by CSR", async () => {
      const result = await client.callTool({
        name: "netic_search_call_transcripts",
        arguments: { tenant: "stl", source: "outbound", query: '"tune up"', speaker: "user", ...range },
      });
      expect(result.isError).toBeFalsy();
      const s = result.structuredContent as {
        matched: number;
        searched: number;
        groups: unknown[];
        results: Array<Record<string, unknown> & { snippets: string[] }>;
        notes: string[];
        warnings: string[];
      };
      expect(s).toMatchObject({ matched: 1, searched: 3, warnings: [] });
      expect(s.groups).toEqual([{ values: ["Agent Two"], count: 1 }]);
      expect(s.results[0]).toMatchObject({ id: "c2", agent_name: "Agent Two", qa_score: 0.4 });
      expect(s.results[0]?.snippets[0]).toMatch(/^Customer: .*tune up/);
      expect(s.notes).toEqual(["transcripts from the API on 3 of 4 call(s)"]);
      const agent = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", source: "outbound", query: "recorded", speaker: "agent", ...range } });
      expect((agent.structuredContent as { matched: number }).matched).toBe(1);
      const customer = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", source: "outbound", query: "recorded", speaker: "user", ...range } });
      expect((customer.structuredContent as { matched: number }).matched).toBe(0);
    });

    it("reads outbound transcripts by ServiceTitan call id", async () => {
      const result = await client.callTool({ name: "netic_get_call_transcripts", arguments: { tenant: "stl", source: "outbound", ids: ["803"], ...range } });
      expect(result.isError).toBeFalsy();
      const s = result.structuredContent as { calls: Array<Record<string, unknown>>; warnings: string[] };
      expect(s.calls).toHaveLength(1);
      expect(s.calls[0]).toMatchObject({ id: "c3", qa_score: 0.8 });
      expect(s.calls[0]?.transcript).toContain("water heater");
      expect(s.warnings).toEqual([]);
    });

    it("refuses csv_path for outbound", async () => {
      const result = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", source: "outbound", query: "x", csv_path: "x.csv", ...range } });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/csv_path applies only to source=inbound/);
    });
  });

  describe("inbound call transcripts from the Calls Drill Down CSV", () => {
    const day = { start: "2026-09-10", end: "2026-09-10" };

    it("searches what the caller said and counts matches by column", async () => {
      const result = await client.callTool({
        name: "netic_search_call_transcripts",
        arguments: { tenant: "stl", query: "membership", speaker: "user", group_by: ["category"], ...day },
      });
      expect(result.isError).toBeFalsy();
      const s = result.structuredContent as {
        matched: number;
        searched: number;
        groups: Array<{ values: string[]; count: number }>;
        results: Array<{ id: string; snippets: string[] }>;
        notes: string[];
      };
      expect(s.matched).toBe(1);
      expect(s.searched).toBe(3);
      expect(s.groups).toEqual([{ values: ["Booked"], count: 1 }]);
      expect(s.results[0]?.id).toBe("i0");
      expect(s.results[0]?.snippets[0]).toMatch(/^User: .*membership/);
      expect(s.notes.join(" ")).toMatch(/drilldown_export_2026-09-10\.csv .* on 3 of 5 call\(s\)/);
      expect(s.notes.join(" ")).toMatch(/1 matched with a blank transcript, 1 not in the CSV/);
    });

    it("keeps calls that share a phone and minute apart by ServiceTitan call id", async () => {
      const result = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", query: "billing", ...day } });
      const s = result.structuredContent as { results: Array<{ id: string; category: string }> };
      expect(s.results.map((r) => [r.id, r.category])).toEqual([["i2", "Transferred"]]);
    });

    it("does not match the agent's words when speaker=user", async () => {
      const result = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", query: "transferring", speaker: "user", ...day } });
      expect((result.structuredContent as { matched: number }).matched).toBe(0);
    });

    it("returns transcripts in budgeted batches with next_offset", async () => {
      const first = await client.callTool({ name: "netic_get_call_transcripts", arguments: { tenant: "stl", max_total_chars: 1000, max_chars_per_call: 200, limit: 2, ...day } });
      expect(first.isError).toBeFalsy();
      const a = first.structuredContent as { selected: number; next_offset: number | null; calls: Array<{ id: string }> };
      expect(a.selected).toBe(3);
      expect(a.calls.map((c) => c.id)).toEqual(["i0", "i1"]);
      expect(a.next_offset).toBe(2);
      const second = await client.callTool({ name: "netic_get_call_transcripts", arguments: { tenant: "stl", offset: 2, limit: 2, ...day } });
      const b = second.structuredContent as { calls: Array<{ id: string }>; next_offset: number | null };
      expect(b.calls.map((c) => c.id)).toEqual(["i2"]);
      expect(b.next_offset).toBeNull();
    });

    it("picks calls by ServiceTitan call id", async () => {
      const result = await client.callTool({ name: "netic_get_call_transcripts", arguments: { tenant: "stl", ids: ["9002"], ...day } });
      const s = result.structuredContent as { calls: Array<{ id: string; transcript: string }> };
      expect(s.calls.map((c) => c.id)).toEqual(["i1"]);
      expect(s.calls[0]?.transcript).toContain("reschedule");
    });

    it("exports interactions with the transcript columns", async () => {
      const result = await client.callTool({
        name: "netic_export",
        arguments: { tenant: "stl", report: "interactions", modality: "call", include_transcripts: true, format: "json", ...day },
      });
      expect(result.isError).toBeFalsy();
      const s = result.structuredContent as { path: string; rows: number; columns: string[] };
      expect(s.rows).toBe(5);
      expect(s.columns).toEqual(expect.arrayContaining(["transcript", "transcriptChars", "agentTurns", "userTurns", "firstUserLine"]));
      const rows = JSON.parse(await fsp.readFile(s.path, "utf8")) as Array<Record<string, unknown>>;
      expect(rows.find((r) => r.id === "i2")?.transcript).toContain("billing");
      expect(rows.find((r) => r.id === "i4")?.transcript).toBe("");
    });

    it("refuses include_transcripts outside inbound calls", async () => {
      const result = await client.callTool({ name: "netic_export", arguments: { tenant: "stl", report: "scheduler_sessions", include_transcripts: true, ...day } });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/only with report=interactions and modality=call/);
    });

    it("refuses a CSV for another tenant", async () => {
      const other = path.join(transcriptDir, "other.csv");
      await fsp.writeFile(other, TRANSCRIPT_CSV.replaceAll("Hoffmann STL", "Blue Sky"));
      const result = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", query: "x", csv_path: other, ...day } });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/is a Blue Sky export, but tenant stl is Hoffmann STL/);
    });
  });
});
