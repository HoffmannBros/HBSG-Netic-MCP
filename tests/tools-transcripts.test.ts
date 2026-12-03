import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startFakeNetic, type FakeNetic, type FakeRow, type Seen, startServerAgainst, type ServerUnderTest } from "./fake-netic.js";

/**
 * The transcript tools against a fake Netic API that sends transcripts and
 * summaries itself (spec v1.4.0). The transcript folder is an empty temp
 * folder, so any CSV lookup would fail the call. Every value is invented.
 */

const CALL_DAY = "2026-11-20";
const TEXT_DAY = "2026-11-21";
const MONTH = { start: "2026-10-01", end: "2026-10-31" };
/** Text conversations shaped like Blue Sky 2026-12-01: one labelled "Call", handoffs with and without a team reply. */
const HANDOFF_DAY = "2026-11-22";

function handoffRows(url: URL): FakeRow[] {
  const transcripts = url.searchParams.get("include_transcript") === "all";
  const base = { tenant: "Hoffmann STL", reason: "r", subReason: "s", date: "11/22/2026 10:00", textStatus: "handed_off", stoppedReason: null, transferAnswered: null, transferredTo: null };
  const rows: FakeRow[] = [
    { ...base, id: "h1", modality: "Text", leadSource: "text-me-widget", lastTeamMessageAt: "2026-11-22T17:00:00.000Z", lastActivityAt: "2026-11-22T17:00:00.000Z" },
    { ...base, id: "h2", modality: "Call", leadSource: "Google LSA - Example", lastTeamMessageAt: null, lastActivityAt: "2026-11-22T17:30:00.000Z" },
    { ...base, id: "h3", modality: "Text", leadSource: "Google LSA - Example", textStatus: "texting", lastTeamMessageAt: null, lastActivityAt: "2026-11-22T18:00:00.000Z" },
  ];
  if (transcripts) for (const r of rows) r.transcript = "Agent: Hi.\nUser: My heater is out.";
  return rows;
}

function callRows(url: URL): FakeRow[] {
  const transcripts = url.searchParams.get("include_transcript") === "all";
  const summaries = url.searchParams.get("include_summary") === "true";
  const base = { tenant: "Hoffmann STL", modality: "call", trade: "HVAC", reason: "r", subReason: "s", date: "11/20/2026 09:00" };
  const rows: FakeRow[] = [
    { ...base, id: "a1", phoneNumber: "+15555550101", category: "Booked", serviceTitanCallId: "7001" },
    { ...base, id: "a2", phoneNumber: "+15555550102", category: "Transferred", serviceTitanCallId: "7002", transferredTo: "Dispatch", transferAnswered: true },
    { ...base, id: "a3", phoneNumber: "+15555550103", category: "Handled", serviceTitanCallId: "7003" },
  ];
  if (transcripts) {
    rows[0]!.transcript = "Agent: Thanks for calling.\nUser: My furnace makes a rattle.\nAgent: I booked a visit.";
    rows[0]!.postTransferTranscript = null;
    rows[1]!.transcript = "Agent: Hello.\nUser: I have a question about my invoice.\nAgent: Transferring you now.";
    rows[1]!.postTransferTranscript = "Speaker 0: Billing desk, how can I help?\nSpeaker 100: The invoice total looks wrong.\nSpeaker 0: Let me check the warranty.";
    rows[2]!.transcript = "";
    rows[2]!.postTransferTranscript = null;
  }
  if (summaries) {
    rows[0]!.callSummary = "Caller reported a furnace rattle; visit booked.";
    rows[0]!.callSummaryIncludesHumanLeg = false;
    rows[1]!.callSummary = "Caller asked about an invoice; transferred to billing.";
    rows[1]!.callSummaryIncludesHumanLeg = true;
    rows[2]!.callSummary = null;
    rows[2]!.callSummaryIncludesHumanLeg = null;
  }
  return rows;
}

function textRows(url: URL): FakeRow[] {
  const modality = url.searchParams.get("modality");
  const transcripts = url.searchParams.get("include_transcript") === "all";
  const base = { tenant: "Hoffmann STL", modality, reason: "r", subReason: "s", date: "11/21/2026 10:00", lastActivityAt: "2026-11-21T10:30:00-06:00", jobId: null };
  const rows: FakeRow[] = [
    { ...base, id: "t1", phoneNumber: "+15555550111", category: "Booked", textStatus: "completed", stoppedReason: null },
    { ...base, id: "t2", phoneNumber: "+15555550112", category: "Handed off", textStatus: "stopped", stoppedReason: "human_takeover" },
  ];
  if (transcripts) {
    rows[0]!.transcript = "Agent: Hi, this is the scheduling assistant.\nUser: Can someone look at my water heater?\nAgent: Booked for Tuesday.";
    rows[1]!.transcript = "Agent: Hi there.\nUser: I want to talk about a refund.\nHuman agent: I can help with the refund today.";
  }
  return rows;
}

/** 3,600 calls, each with a short transcript: 36 pages at the transcript page cap of 100. */
const MONTH_ROWS: FakeRow[] = Array.from({ length: 3600 }, (_, i) => ({
  id: `m${i}`,
  tenant: "Hoffmann STL",
  date: "10/15/2026 12:00",
  phoneNumber: "+15555550100",
  category: i % 3 === 0 ? "Booked" : "Handled",
  transcript: `Agent: Hello.\nUser: ${i % 10 === 0 ? "duct cleaning please" : "a question"}`,
}));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let fake: FakeNetic;
let server: ServerUnderTest;
let client: Client;
let seen: Seen[];
let emptyDir: string;
let outDir: string;

beforeAll(async () => {
  fake = await startFakeNetic();
  fake.route(async (url) => {
    if (!url.pathname.endsWith("/interactions")) return undefined;
    const from = url.searchParams.get("createdOnOrAfter");
    const modality = url.searchParams.get("modality");
    if (modality === "call" && from === MONTH.start) {
      await sleep(15);
      return { rows: MONTH_ROWS };
    }
    if (modality === "call" && (from === CALL_DAY || from === "2026-11-10")) return { rows: callRows(url) };
    if ((modality === "inbound_text" || modality === "recapture_text") && from === TEXT_DAY) return { rows: textRows(url) };
    if (modality === "inbound_text" && from === HANDOFF_DAY) return { rows: handoffRows(url) };
    return undefined;
  });
  seen = fake.seen;
  emptyDir = await fsp.mkdtemp(path.join(os.tmpdir(), "netic-no-csv-"));
  outDir = await fsp.mkdtemp(path.join(os.tmpdir(), "netic-out-"));
  server = await startServerAgainst(
    fake,
    { NETIC_TENANTS: "stl", NETIC_TENANT_STL_TOKEN: "fake-stl-token", NETIC_TRANSCRIPT_DIR: emptyDir, NETIC_OUTPUT_DIR: outDir },
    "tools-transcripts-test",
  );
  client = server.client;
});

afterAll(async () => {
  await server?.close();
  await fake?.close();
  if (emptyDir) await fsp.rm(emptyDir, { recursive: true, force: true });
  if (outDir) await fsp.rm(outDir, { recursive: true, force: true });
});

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;
const textOf = (r: ToolResult) => (r.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");
const interactionRequests = () => seen.filter((s) => s.url.pathname.endsWith("/interactions"));
const callDay = { start: CALL_DAY, end: CALL_DAY };
const textDay = { start: TEXT_DAY, end: TEXT_DAY };

describe("inbound call transcripts from the API", () => {
  it("requests include_transcript=all at pageSize 100 and reads no CSV", async () => {
    seen.length = 0;
    const result = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", query: "rattle", ...callDay } });
    expect(result.isError, textOf(result)).toBeFalsy();
    const req = interactionRequests();
    expect(req.length).toBeGreaterThan(0);
    for (const r of req) {
      expect(r.url.searchParams.get("include_transcript")).toBe("all");
      expect(r.url.searchParams.get("pageSize")).toBe("100");
    }
    const s = result.structuredContent as { matched: number; searched: number; notes: string[]; transcripts: { source: string } };
    expect(s.matched).toBe(1);
    expect(s.searched).toBe(2);
    expect(s.transcripts.source).toBe("api");
    expect(s.notes).toContain("transcripts from the API on 2 of 3 call(s)");
    expect(s.notes.join(" ")).toMatch(/1 call\(s\) also have the team's leg after a live transfer/);
    expect(textOf(result)).not.toMatch(/drilldown|Drill Down/);
  });

  it("searches the post-transfer leg with speaker=team, and any includes it", async () => {
    const team = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", query: "warranty", speaker: "team", ...callDay } });
    const t = team.structuredContent as { matched: number; results: Array<{ id: string; snippets: string[] }> };
    expect(t.matched).toBe(1);
    expect(t.results[0]?.id).toBe("a2");
    expect(t.results[0]?.snippets[0]).toMatch(/^Team leg, Speaker 0: .*warranty/);
    const teamMissesAi = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", query: "transferring", speaker: "team", ...callDay } });
    expect((teamMissesAi.structuredContent as { matched: number }).matched).toBe(0);
    const any = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", query: "warranty rattle", ...callDay } });
    expect((any.structuredContent as { matched: number }).matched).toBe(2);
    const user = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", query: "warranty", speaker: "user", ...callDay } });
    expect((user.structuredContent as { matched: number }).matched).toBe(0);
  });

  it("returns the post-transfer leg as a second block", async () => {
    const result = await client.callTool({ name: "netic_get_call_transcripts", arguments: { tenant: "stl", ids: ["7002"], ...callDay } });
    expect(result.isError, textOf(result)).toBeFalsy();
    const s = result.structuredContent as { calls: Array<{ id: string; transcript: string; postTransferTranscript?: string }> };
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]?.transcript).toContain("invoice");
    expect(s.calls[0]?.postTransferTranscript).toContain("Speaker 100:");
    expect(textOf(result)).toMatch(/Transferring you now\.\n\n#### After the live transfer \(team leg\)\nSpeaker 0: Billing desk/);
  });

  it("refuses speaker=team on outbound before any request", async () => {
    seen.length = 0;
    const result = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", source: "outbound", query: "x", speaker: "team", ...callDay } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/speaker=team applies to source=inbound and text/);
    expect(seen).toHaveLength(0);
  });

  it("with csv_path, skips the API transcripts and reads that CSV", async () => {
    seen.length = 0;
    const csv = path.join(outDir, "drilldown_export_test.csv");
    await fsp.writeFile(
      csv,
      '﻿Tenant,Phone Number,Date,Category,Total Call Duration,ServiceTitan Call ID,AI Call Transcript\r\nHoffmann STL,+15555550101,11/20/2026 09:00,Booked,,7001,"Agent: Hi.\nUser: From the CSV."\r\n',
    );
    const result = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", query: "CSV", csv_path: csv, ...callDay } });
    expect(result.isError, textOf(result)).toBeFalsy();
    for (const r of interactionRequests()) expect(r.url.searchParams.has("include_transcript")).toBe(false);
    const s = result.structuredContent as { matched: number; notes: string[] };
    expect(s.matched).toBe(1);
    expect(s.notes.join(" ")).toMatch(/drilldown_export_test\.csv .* on 1 of 3 call\(s\)/);
    expect(s.notes.join(" ")).not.toMatch(/fallback/);
  });

  it("explains a missing CSV fallback when the API sends no transcripts", async () => {
    const result = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", query: "x", start: "2026-09-01", end: "2026-09-01" } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/The API returned no transcript for any of the \d+ call\(s\) in this range, and there is no CSV fallback/);
  });
});

describe("text conversation transcripts", () => {
  it("returns text meta columns and Agent, User, and Human agent turns", async () => {
    seen.length = 0;
    const result = await client.callTool({ name: "netic_get_call_transcripts", arguments: { tenant: "stl", source: "text", ...textDay } });
    expect(result.isError, textOf(result)).toBeFalsy();
    const req = interactionRequests();
    expect(req.every((r) => r.url.searchParams.get("modality") === "inbound_text" && r.url.searchParams.get("include_transcript") === "all")).toBe(true);
    const s = result.structuredContent as { calls: Array<Record<string, unknown>>; notes: string[] };
    expect(Object.keys(s.calls[0]!)).toEqual(
      expect.arrayContaining(["id", "date", "phoneNumber", "category", "reason", "subReason", "textStatus", "stoppedReason", "jobId", "lastActivityAt", "transcript"]),
    );
    expect(s.calls[0]).not.toHaveProperty("serviceTitanCallId");
    expect(s.calls[1]?.stoppedReason).toBe("human_takeover");
    expect(s.notes).toContain("transcripts from the API on 2 of 2 conversation(s)");
  });

  it("searches Human agent turns with speaker=team and the customer with speaker=user", async () => {
    const team = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", source: "text", query: "refund", speaker: "team", ...textDay } });
    const t = team.structuredContent as { matched: number; results: Array<{ id: string; snippets: string[] }> };
    expect(t.matched).toBe(1);
    expect(t.results[0]?.snippets).toEqual([expect.stringMatching(/^Human agent: I can help with the refund/)]);
    const user = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", source: "text", query: "refund", speaker: "user", ...textDay } });
    const u = user.structuredContent as { results: Array<{ snippets: string[] }> };
    expect(u.results[0]?.snippets).toEqual([expect.stringMatching(/^User: I want to talk about a refund/)]);
    const agent = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", source: "text", query: "refund", speaker: "agent", ...textDay } });
    expect((agent.structuredContent as { matched: number }).matched).toBe(0);
  });

  it("takes modality=recapture_text and refuses modality on other sources", async () => {
    seen.length = 0;
    const result = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", source: "text", modality: "recapture_text", query: "water", ...textDay } });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(interactionRequests().every((r) => r.url.searchParams.get("modality") === "recapture_text")).toBe(true);
    expect(textOf(result)).toMatch(/recapture text conversation transcripts/);
    const bad = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", modality: "recapture_text", query: "x", ...textDay } });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/modality applies only to source=text/);
  });
});

describe("summaries_only", () => {
  it("requests include_summary without transcripts and returns summaries", async () => {
    seen.length = 0;
    const result = await client.callTool({ name: "netic_get_call_transcripts", arguments: { tenant: "stl", summaries_only: true, ...callDay } });
    expect(result.isError, textOf(result)).toBeFalsy();
    const req = interactionRequests();
    expect(req.length).toBeGreaterThan(0);
    for (const r of req) {
      expect(r.url.searchParams.get("include_summary")).toBe("true");
      expect(r.url.searchParams.has("include_transcript")).toBe(false);
      expect(r.url.searchParams.get("pageSize")).toBe("1000");
    }
    const s = result.structuredContent as { selected: number; calls: Array<Record<string, unknown>>; notes: string[] };
    expect(s.selected).toBe(2);
    expect(s.calls[1]).toMatchObject({ id: "a2", callSummary: "Caller asked about an invoice; transferred to billing.", callSummaryIncludesHumanLeg: true });
    expect(s.calls[0]).not.toHaveProperty("transcript");
    expect(s.notes).toEqual(["call summaries from the API on 2 of 3 call(s)"]);
  });

  it("notes that summaries start 2026-11-18 when the range starts earlier", async () => {
    const result = await client.callTool({ name: "netic_get_call_transcripts", arguments: { tenant: "stl", summaries_only: true, start: "2026-11-10", end: CALL_DAY } });
    const s = result.structuredContent as { notes: string[] };
    expect(s.notes.join(" ")).toMatch(/summaries start 2026-11-18; calls before then have none \(1 of 3 call\(s\) in this range have no summary\)/);
  });

  it("refuses summaries_only outside inbound", async () => {
    const result = await client.callTool({ name: "netic_get_call_transcripts", arguments: { tenant: "stl", source: "text", summaries_only: true, ...textDay } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/summaries_only applies only to source=inbound/);
  });
});

describe("a month of transcripts", () => {
  it("walks 36 pages with up to 8 requests in flight", async () => {
    seen.length = 0;
    fake.resetInFlight();
    const result = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", query: "duct", ...MONTH } });
    expect(result.isError, textOf(result)).toBeFalsy();
    const pages = interactionRequests().map((r) => Number(r.url.searchParams.get("page")));
    expect(pages.sort((a, b) => a - b)).toEqual(Array.from({ length: 36 }, (_, i) => i + 1));
    expect(fake.maxInFlight).toBeLessThanOrEqual(8);
    expect(fake.maxInFlight).toBeGreaterThan(4);
    const s = result.structuredContent as { matched: number; searched: number; totalRecords: number; timedOut: boolean };
    expect(s.timedOut).toBe(false);
    expect(s.searched).toBe(3600);
    expect(s.matched).toBe(360);
    expect(s.totalRecords).toBe(3600);
  });
});

/** 10 days of 1,000 calls each, oldest first: 100 transcript pages of 80 ms each, far past a 600 ms budget. */
const SLOW = { start: "2026-08-01", end: "2026-08-10" };
const SLOW_ROWS: FakeRow[] = Array.from({ length: 10_000 }, (_, i) => ({
  id: `s${i}`,
  tenant: "Hoffmann STL",
  date: `08/${String(1 + Math.floor(i / 1000)).padStart(2, "0")}/2026 ${String(8 + Math.floor((i % 1000) / 100)).padStart(2, "0")}:00`,
  phoneNumber: "+15555550100",
  category: "Handled",
  transcript: `Agent: Hello.\nUser: ${i % 10 === 0 ? "duct cleaning please" : "a question"}`,
}));

describe("time budget", () => {
  let slow: ServerUnderTest;

  beforeAll(async () => {
    fake.route(async (url) => {
      const from = url.searchParams.get("createdOnOrAfter") ?? "";
      if (!url.pathname.endsWith("/interactions") || from < SLOW.start || from > SLOW.end) return undefined;
      await sleep(80);
      // A continued call starts later in the range: only that day onward, as Netic would.
      const fromDay = Number(from.slice(8, 10));
      return { rows: SLOW_ROWS.filter((r) => Number(String(r.date).slice(3, 5)) >= fromDay) };
    });
    slow = await startServerAgainst(
      fake,
      { NETIC_TENANTS: "stl", NETIC_TENANT_STL_TOKEN: "fake-stl-token", NETIC_TRANSCRIPT_DIR: emptyDir, NETIC_OUTPUT_DIR: outDir, NETIC_TRANSCRIPT_BUDGET_MS: "600" },
      "tools-transcripts-budget-test",
    );
  });

  afterAll(async () => {
    await slow?.close();
  });

  interface PartialResult {
    timedOut: boolean;
    read: number;
    coveredThrough: string | null;
    continueWith: { start: string; end: string } | null;
    totalRecords: number;
    warnings: string[];
    notes: string[];
  }
  const day = (n: number) => `2026-08-${String(n).padStart(2, "0")}`;

  it("returns a successful partial search over whole days, with a warning and how to continue", async () => {
    seen.length = 0;
    fake.resetInFlight();
    const t0 = Date.now();
    const result = await slow.client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", query: "duct", ...SLOW } });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(result.isError, textOf(result)).toBeFalsy();
    const s = result.structuredContent as PartialResult & { matched: number; searched: number };
    expect(s.timedOut).toBe(true);
    expect(s.totalRecords).toBe(10_000);
    // Cut back to whole days of 1,000 calls.
    expect(s.read).toBeGreaterThan(0);
    expect(s.read).toBeLessThan(10_000);
    expect(s.read % 1000).toBe(0);
    const days = s.read / 1000;
    expect(s.coveredThrough).toBe(day(days));
    expect(s.continueWith).toMatchObject({ start: day(days + 1), end: SLOW.end });
    expect(s.searched).toBe(s.read);
    expect(s.matched).toBe(s.read / 10);
    expect(s.warnings[0]).toBe(`Time budget reached: read ${s.read} of 10000 call(s) in 2026-08-01 to 2026-08-10; counts and results cover 2026-08-01 to ${day(days)} only.`);
    const note = s.notes.find((n) => n.startsWith("range not finished"));
    expect(note).toContain(`call again with start=${day(days + 1)} and end=2026-08-10`);
    expect(note).toContain("summaries_only=true");
    const text = textOf(result);
    expect(text).toMatch(/^Partial result: the time budget ran out after \d+ s, so this covers 2026-08-01 to 2026-08-\d\d \(\d+ of 10000 call\(s\) in 2026-08-01 to 2026-08-10\), not the whole range\./);
    expect(text).toMatch(/call\(s\) with a transcript read so far match "duct"/);
    expect(text).toMatch(/hasMore: true/);
    // Pages requested are contiguous from 1, at most 8 at once, and far short of 100.
    const pages = interactionRequests()
      .map((r) => Number(r.url.searchParams.get("page")))
      .sort((a, b) => a - b);
    expect(pages).toEqual(Array.from({ length: pages.length }, (_, i) => i + 1));
    expect(pages.length).toBeLessThan(100);
    expect(fake.maxInFlight).toBeLessThanOrEqual(8);
  });

  it("returns a partial batch from netic_get_call_transcripts with the same kind of continue point", async () => {
    const result = await slow.client.callTool({ name: "netic_get_call_transcripts", arguments: { tenant: "stl", ...SLOW, limit: 5 } });
    expect(result.isError, textOf(result)).toBeFalsy();
    const s = result.structuredContent as PartialResult & { selected: number; returned: number; next_offset: number | null };
    expect(s.timedOut).toBe(true);
    expect(s.selected).toBe(s.read);
    expect(s.returned).toBe(5);
    expect(s.next_offset).toBe(5);
    expect(s.continueWith?.start).toBe(day(s.read / 1000 + 1));
    expect(s.warnings[0]).toMatch(/^Time budget reached/);
    expect(textOf(result)).toMatch(/^Partial result/);
  });

  describe("continue_token running totals", () => {
  // Uses the slow server from the time budget block above.
  it("adds counts and groups across partial calls until the range is finished", async () => {
    let token: string | undefined;
    let start = SLOW.start;
    let last: Record<string, unknown> | undefined;
    let estimates = 0;
    for (let i = 0; i < 40; i += 1) {
      const result = await slow.client.callTool({
        name: "netic_search_call_transcripts",
        arguments: { tenant: "stl", query: "duct", ...SLOW, start, ...(token ? { continue_token: token } : {}) },
      });
      expect(result.isError, textOf(result)).toBeFalsy();
      last = result.structuredContent as Record<string, unknown>;
      if (!last.timedOut) break;
      if (typeof last.estimatedCallsLeft === "number") estimates += 1;
      const cw = last.continueWith as { start: string; token?: string };
      expect(cw.token).toBeTruthy();
      start = cw.start;
      token = cw.token;
    }
    expect(last?.timedOut).toBe(false);
    expect(estimates).toBeGreaterThan(0);
    const running = last?.runningTotal as { matched: number; searched: number; finished: boolean; start: string; groups: Array<{ count: number }> };
    expect(running).toMatchObject({ matched: 1000, searched: 10_000, finished: true, start: SLOW.start });
    expect(running.groups.reduce((a, g) => a + g.count, 0)).toBe(1000);
  }, 60_000);

  it("refuses a token from a different search or the wrong start", async () => {
    const first = await slow.client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", query: "duct", ...SLOW } });
    const cw = (first.structuredContent as { continueWith: { start: string; token: string } }).continueWith;
    const other = await slow.client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", query: "furnace", ...SLOW, start: cw.start, continue_token: cw.token } });
    expect(other.isError).toBe(true);
    expect(textOf(other)).toMatch(/belongs to a different search/);
    const wrongStart = await slow.client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", query: "duct", ...SLOW, continue_token: cw.token } });
    expect(wrongStart.isError).toBe(true);
    expect(textOf(wrongStart)).toMatch(/call with start=/);
  }, 30_000);
});
});

describe("text handoffs and modality labels", () => {
  const day = { start: HANDOFF_DAY, end: HANDOFF_DAY };

  it("derives handoffTeamReplied and warns about a text row labelled Call", async () => {
    const result = await client.callTool({ name: "netic_get_call_transcripts", arguments: { tenant: "stl", source: "text", ...day } });
    expect(result.isError, textOf(result)).toBeFalsy();
    const s = result.structuredContent as { calls: Array<Record<string, unknown>>; warnings: string[] };
    expect(s.calls.map((c) => c.handoffTeamReplied)).toEqual([true, false, null]);
    expect(s.calls[1]).toMatchObject({ modality: "Call", leadSource: "Google LSA - Example" });
    expect(s.warnings).toEqual([expect.stringMatching(/^1 row\(s\) returned for modality=inbound_text carry a different modality value/)]);
  });

  it("netic_get_interactions accepts modality=text, keeps phoneNumber out of the defaults, and converts UTC with local_times", async () => {
    seen.length = 0;
    const result = await client.callTool({ name: "netic_get_interactions", arguments: { tenant: "stl", modality: "text", local_times: true, ...day } });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(interactionRequests().every((r) => r.url.searchParams.get("modality") === "inbound_text")).toBe(true);
    const s = result.structuredContent as { columns: string[]; availableColumns: string[]; rows: Array<Record<string, unknown>>; warnings: string[]; notes: string[] };
    expect(s.columns).not.toContain("phoneNumber");
    expect(s.availableColumns).toEqual(expect.arrayContaining(["handoffTeamReplied"]));
    // The fake's utilization envelope says America/Denver.
    expect(s.rows[0]?.lastActivityAt).toBe("2026-11-22T10:00:00.000-07:00");
    expect(s.notes.join(" ")).toMatch(/converted from UTC to tenant local time \(America\/Denver\)/);
    expect(s.warnings.join(" ")).toMatch(/carry a different modality value/);
  });

  it("shows availableColumns and an explicit no-warnings line when fields is passed", async () => {
    const result = await client.callTool({ name: "netic_get_interactions", arguments: { tenant: "stl", modality: "call", fields: ["id", "category"], ...callDay } });
    const s = result.structuredContent as { availableColumns: string[]; warnings: string[] };
    expect(s.availableColumns).toEqual(expect.arrayContaining(["id", "category", "phoneNumber", "transferredTo"]));
    expect(s.warnings).toEqual([]);
    const text = textOf(result);
    expect(text).toMatch(/Showing 2 of \d+ columns\. All columns: /);
    expect(text).toContain("Warnings: none.");
  });
});

describe("search counts wording and call columns", () => {
  it("says listed N of M matches and explains both denominators", async () => {
    const result = await client.callTool({ name: "netic_search_call_transcripts", arguments: { tenant: "stl", query: "invoice", max_results: 0, ...callDay } });
    expect(result.isError, textOf(result)).toBeFalsy();
    const s = result.structuredContent as { matched: number; listed: number; searched: number; scanned: number; countsExplained: string };
    expect(s).toMatchObject({ matched: 1, listed: 0, searched: 2, scanned: 3 });
    expect(s.countsExplained).toMatch(/denominator/);
    const text = textOf(result);
    expect(text).toContain("listed 0 of 1 matches; 3 calls scanned (2 with transcripts) of 3 in range");
    expect(text).toMatch(/with transcripts = those that had a transcript to search, the denominator for matches/);
    expect(text).toContain("Warnings: none.");
  });

  it("documents speaker=user for caller questions and PII in summaries", async () => {
    const tools = await client.listTools();
    const search = tools.tools.find((t) => t.name === "netic_search_call_transcripts")!;
    expect(search.description).toMatch(/use speaker=user/);
    expect(search.description).toMatch(/manufacturer warranty/);
    const get = tools.tools.find((t) => t.name === "netic_get_call_transcripts")!;
    expect(get.description).toMatch(/Transcripts and call summaries both contain customer names/);
  });

  it("returns transferAnswered beside each call", async () => {
    const result = await client.callTool({ name: "netic_get_call_transcripts", arguments: { tenant: "stl", summaries_only: true, ...callDay } });
    const s = result.structuredContent as { calls: Array<Record<string, unknown>> };
    expect(s.calls.find((c) => c.id === "a2")).toMatchObject({ transferredTo: "Dispatch", transferAnswered: true });
  });

  it("caps max_total_chars at 80000 with a warning", async () => {
    const result = await client.callTool({ name: "netic_get_call_transcripts", arguments: { tenant: "stl", max_total_chars: 200_000, ...callDay } });
    expect(result.isError, textOf(result)).toBeFalsy();
    const s = result.structuredContent as { warnings: string[] };
    expect(s.warnings).toContain("max_total_chars 200000 was capped at 80000 so the result fits inline; page with next_offset for the rest.");
  });
});

describe("summaries_only before summaries exist", () => {
  it("returns full transcripts for a range that ends before 2026-11-18", async () => {
    seen.length = 0;
    const result = await client.callTool({ name: "netic_get_call_transcripts", arguments: { tenant: "stl", summaries_only: true, start: "2026-11-10", end: "2026-11-16" } });
    expect(result.isError, textOf(result)).toBeFalsy();
    const req = interactionRequests();
    expect(req.length).toBeGreaterThan(0);
    expect(req.every((r) => r.url.searchParams.get("include_transcript") === "all" && !r.url.searchParams.has("include_summary"))).toBe(true);
    const s = result.structuredContent as { summariesOnly: boolean; summariesFellBack: boolean; selected: number; calls: Array<Record<string, unknown>>; warnings: string[] };
    expect(s.summariesOnly).toBe(false);
    expect(s.summariesFellBack).toBe(true);
    expect(s.selected).toBe(2);
    expect(s.calls[0]?.transcript).toMatch(/furnace makes a rattle/);
    expect(s.warnings.join(" ")).toMatch(/summaries_only ignored: summaries start 2026-11-18/);
  });

  it("names the calls skipped for lack of a summary when the range straddles 2026-11-18", async () => {
    const result = await client.callTool({ name: "netic_get_call_transcripts", arguments: { tenant: "stl", summaries_only: true, start: "2026-11-10", end: CALL_DAY } });
    const s = result.structuredContent as { warnings: string[] };
    expect(s.warnings.join(" ")).toMatch(/1 call\(s\) have no summary and are skipped .* end=2026-11-17 and summaries_only=false/);
  });
});

