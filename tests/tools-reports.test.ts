import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startFakeNetic, startServerAgainst, type FakeNetic, type FakeRow, type Seen, type ServerUnderTest } from "./fake-netic.js";

/**
 * Reports, count, export, and raw against the fake API for spec v1.4.0:
 * text messages (timestamp windows), interaction transcripts and summaries,
 * activity_since, and the text status columns. Every value is invented.
 */

const SENDERS = ["customer", "ai", "human_agent"] as const;

/** 12,000 messages, so a count at pageSize 5000 takes three pages. */
function messageRows(): FakeRow[] {
  return Array.from({ length: 12_000 }, (_, i) => {
    const sender = SENDERS[i % 3]!;
    return {
      interaction_id: `t${Math.floor(i / 10)}`,
      customer_phone: "+15555550100",
      assistant_phone: "+15555550199",
      sent_at: "2026-11-01T15:00:00.000Z",
      sender,
      agent_name: sender === "human_agent" ? (i % 2 === 0 ? "Agent A" : "Agent B") : null,
    };
  });
}
const MESSAGES = messageRows();

/** Interaction rows that carry what the request asked for, as the API does. */
function interactionRows(url: URL): FakeRow[] {
  const modality = url.searchParams.get("modality") ?? "call";
  const transcript = url.searchParams.get("include_transcript");
  const summary = url.searchParams.get("include_summary") === "true";
  return Array.from({ length: 250 }, (_, i) => {
    const row: FakeRow = { id: `x${i}`, tenant: "Hoffmann STL", modality, date: "11/20/2026 09:00", phoneNumber: "+15555550100", category: "Booked", reason: "r", trade: "HVAC" };
    if (modality !== "call") Object.assign(row, { textStatus: "active", stoppedReason: null, lastActivityAt: "2026-11-20T15:00:00Z" });
    if (transcript === "ai" || transcript === "all") {
      row.transcript = modality === "call" ? "Agent: Thanks for calling.\nUser: My heater is out." : "Customer: Is Tuesday open?\nAI: Yes, Tuesday works.";
    }
    if (transcript === "all" && modality === "call") row.postTransferTranscript = null;
    if (summary) Object.assign(row, { callSummary: "Caller asked about a heater.", callSummaryIncludesHumanLeg: false, callSummaryUpdatedAt: "2026-11-20T15:05:00Z" });
    return row;
  });
}

let fake: FakeNetic;
let server: ServerUnderTest;
let client: Client;
let seen: Seen[];
let outDir: string;
let emptyTranscriptDir: string;

beforeAll(async () => {
  fake = await startFakeNetic();
  seen = fake.seen;
  // A Chicago tenant: the utilization envelope is where the time zone comes from.
  fake.route((url) => (url.pathname.endsWith("/utilization") ? { rows: [], extras: { timeZone: "America/Chicago", snapshotAt: null } } : undefined));
  fake.route((url) => (url.pathname.endsWith("/texts/messages") ? { rows: MESSAGES } : undefined));
  fake.route((url) => (url.pathname.endsWith("/interactions") && url.searchParams.get("createdOnOrAfter") === "2026-11-20" ? { rows: interactionRows(url) } : undefined));
  outDir = await fsp.mkdtemp(path.join(os.tmpdir(), "netic-reports-"));
  emptyTranscriptDir = await fsp.mkdtemp(path.join(os.tmpdir(), "netic-no-csv-"));
  server = await startServerAgainst(
    fake,
    { NETIC_TENANTS: "stl", NETIC_TENANT_STL_TOKEN: "fake-stl-token", NETIC_OUTPUT_DIR: outDir, NETIC_TRANSCRIPT_DIR: emptyTranscriptDir },
    "tools-reports-test",
  );
  client = server.client;
});

afterAll(async () => {
  await server?.close();
  await fake?.close();
  if (outDir) await fsp.rm(outDir, { recursive: true, force: true });
  if (emptyTranscriptDir) await fsp.rm(emptyTranscriptDir, { recursive: true, force: true });
});

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;
const textOf = (r: ToolResult) => (r.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");
const messageRequests = () => seen.filter((s) => s.url.pathname.endsWith("/texts/messages"));
const interactionRequests = () => seen.filter((s) => s.url.pathname.endsWith("/interactions"));
const day = { start: "2026-11-20", end: "2026-11-20" };

describe("text messages", () => {
  it("sends one Chicago day as a half-open window across the DST change, with format=json", async () => {
    seen.length = 0;
    const result = await client.callTool({ name: "netic_get_text_messages", arguments: { tenant: "stl", start: "2026-11-01", end: "2026-11-01", max_rows: 5 } });
    expect(result.isError, textOf(result)).toBeFalsy();
    const reqs = messageRequests();
    expect(reqs.length).toBeGreaterThan(0);
    const q = reqs[0]!.url.searchParams;
    expect(q.get("sentAtOrAfter")).toBe("2026-11-01T00:00:00-05:00");
    expect(q.get("sentBefore")).toBe("2026-11-02T00:00:00-06:00");
    expect(q.get("format")).toBe("json");
    expect(q.has("createdOnOrAfter")).toBe(false);
    const s = result.structuredContent as { rows: FakeRow[]; columns: string[]; availableColumns: string[]; warnings: string[]; sentAtOrAfter: string; sentBefore: string };
    expect(s.rows).toHaveLength(5);
    expect(s.columns).toEqual(["sent_at", "sender", "agent_name", "customer_phone", "assistant_phone", "interaction_id"]);
    expect(s.warnings).toEqual([]);
    expect(s.sentAtOrAfter).toBe("2026-11-01T00:00:00-05:00");
    expect(textOf(result)).toContain("sent at or after 2026-11-01T00:00:00-05:00, before 2026-11-02T00:00:00-06:00");
  });

  it("filters with where and takes ISO overrides for either bound", async () => {
    seen.length = 0;
    const result = await client.callTool({
      name: "netic_get_text_messages",
      arguments: { tenant: "stl", sent_at_or_after: "2026-11-01T08:00:00-05:00", end: "2026-11-01", where: { sender: "human_agent" }, max_rows: 10 },
    });
    expect(result.isError, textOf(result)).toBeFalsy();
    const q = messageRequests()[0]!.url.searchParams;
    expect(q.get("sentAtOrAfter")).toBe("2026-11-01T08:00:00-05:00");
    expect(q.get("sentBefore")).toBe("2026-11-02T00:00:00-06:00");
    const s = result.structuredContent as { rows: FakeRow[] };
    expect(s.rows.length).toBe(10);
    expect(s.rows.every((r) => r.sender === "human_agent")).toBe(true);
  });

  it("refuses a bad override before any message request", async () => {
    seen.length = 0;
    const result = await client.callTool({ name: "netic_get_text_messages", arguments: { tenant: "stl", sent_at_or_after: "2026-11-01", sent_before: "2026-11-02T00:00:00Z" } });
    expect(result.isError).toBe(true);
    expect(messageRequests()).toHaveLength(0);
  });

  it("counts by sender across every page", async () => {
    seen.length = 0;
    const result = await client.callTool({
      name: "netic_count",
      arguments: { tenant: "stl", report: "text_messages", start: "2026-11-01", end: "2026-11-30", group_by: ["sender"] },
    });
    expect(result.isError, textOf(result)).toBeFalsy();
    const reqs = messageRequests();
    expect(reqs).toHaveLength(3);
    expect(reqs.every((r) => r.url.searchParams.get("sentAtOrAfter") === "2026-11-01T00:00:00-05:00")).toBe(true);
    expect(reqs.every((r) => r.url.searchParams.get("sentBefore") === "2026-12-01T00:00:00-06:00")).toBe(true);
    const s = result.structuredContent as { total: number; groups: Array<{ values: string[]; count: number }>; totalRecords: number; warnings: string[] };
    expect(s.total).toBe(12_000);
    expect(s.totalRecords).toBe(12_000);
    expect(s.groups).toEqual(expect.arrayContaining(SENDERS.map((v) => ({ values: [v], count: 4000 }))));
    expect(s.warnings).toEqual([]);
  });

  it("exports text messages to a file", async () => {
    const result = await client.callTool({
      name: "netic_export",
      arguments: { tenant: "stl", report: "text_messages", start: "2026-11-01", end: "2026-11-01", format: "json", where: { sender: "ai" } },
    });
    expect(result.isError, textOf(result)).toBeFalsy();
    const s = result.structuredContent as { rows: number; path: string };
    expect(s.rows).toBe(4000);
  });

  it("passes a raw texts/messages call through with format=json", async () => {
    seen.length = 0;
    const result = await client.callTool({
      name: "netic_api_call",
      arguments: { tenant: "stl", path: "/api/public/metrics/texts/messages", params: { sentAtOrAfter: "2026-11-01T00:00:00-05:00", sentBefore: "2026-11-02T00:00:00-06:00", pageSize: 10 } },
    });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(messageRequests()[0]!.url.searchParams.get("format")).toBe("json");
  });
});

describe("interaction transcripts, summaries, and activity_since", () => {
  it("sends include_transcript and pages at most 100 rows", async () => {
    seen.length = 0;
    const result = await client.callTool({ name: "netic_get_interactions", arguments: { tenant: "stl", modality: "call", include_transcript: "ai", max_rows: 150, ...day } });
    expect(result.isError, textOf(result)).toBeFalsy();
    const reqs = interactionRequests();
    expect(reqs.length).toBeGreaterThanOrEqual(2);
    for (const r of reqs) {
      expect(r.url.searchParams.get("include_transcript")).toBe("ai");
      expect(Number(r.url.searchParams.get("pageSize"))).toBeLessThanOrEqual(100);
    }
    const s = result.structuredContent as { rows: FakeRow[]; columns: string[] };
    expect(s.rows).toHaveLength(150);
    expect(s.columns).toContain("transcript");
    expect(s.rows[0]?.transcript).toContain("Agent:");
  });

  it("omits transcript params and columns unless asked", async () => {
    seen.length = 0;
    const result = await client.callTool({ name: "netic_get_interactions", arguments: { tenant: "stl", modality: "call", max_rows: 5, ...day } });
    const q = interactionRequests()[0]!.url.searchParams;
    expect(q.has("include_transcript")).toBe(false);
    expect(q.has("include_summary")).toBe(false);
    expect((result.structuredContent as { columns: string[] }).columns).not.toContain("transcript");
  });

  it("sends include_summary=true and shows the summary columns", async () => {
    seen.length = 0;
    const result = await client.callTool({ name: "netic_get_interactions", arguments: { tenant: "stl", modality: "call", include_summary: true, max_rows: 5, ...day } });
    expect(result.isError, textOf(result)).toBeFalsy();
    const q = interactionRequests()[0]!.url.searchParams;
    expect(q.get("include_summary")).toBe("true");
    expect(Number(q.get("pageSize"))).toBeLessThanOrEqual(1000);
    expect((result.structuredContent as { columns: string[] }).columns).toEqual(expect.arrayContaining(["callSummary", "callSummaryIncludesHumanLeg"]));
  });

  it("refuses activity_since with modality call before any request", async () => {
    seen.length = 0;
    const result = await client.callTool({
      name: "netic_get_interactions",
      arguments: { tenant: "stl", modality: "call", activity_since: "2026-11-20T15:00:00Z", ...day },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/activitySince works only with modality inbound_text or recapture_text/);
    expect(seen).toHaveLength(0);
  });

  it("passes activity_since through on text modalities", async () => {
    seen.length = 0;
    const result = await client.callTool({
      name: "netic_get_interactions",
      arguments: { tenant: "stl", modality: "inbound_text", activity_since: "2026-11-20T15:00:00Z", max_rows: 5, ...day },
    });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(interactionRequests()[0]!.url.searchParams.get("activitySince")).toBe("2026-11-20T15:00:00Z");
    expect((result.structuredContent as { columns: string[] }).columns).toEqual(expect.arrayContaining(["textStatus", "stoppedReason", "lastActivityAt"]));
  });

  it("exports inbound_text with API transcripts and no CSV", async () => {
    seen.length = 0;
    const result = await client.callTool({
      name: "netic_export",
      arguments: { tenant: "stl", report: "interactions", modality: "inbound_text", include_transcripts: true, format: "json", ...day },
    });
    expect(result.isError, textOf(result)).toBeFalsy();
    for (const r of interactionRequests()) {
      expect(r.url.searchParams.get("include_transcript")).toBe("all");
      expect(Number(r.url.searchParams.get("pageSize"))).toBeLessThanOrEqual(100);
    }
    const s = result.structuredContent as { path: string; rows: number; columns: string[]; notes: string[] };
    expect(s.rows).toBe(250);
    expect(s.columns).toEqual(expect.arrayContaining(["transcript", "transcriptChars"]));
    expect(s.notes.join(" ")).toMatch(/transcripts from the API on 250 of 250/);
    const rows = JSON.parse(await fsp.readFile(s.path, "utf8")) as FakeRow[];
    expect(String(rows[0]?.transcript)).toContain("Customer:");
  });

  it("exports call summaries with include_summary", async () => {
    seen.length = 0;
    const result = await client.callTool({
      name: "netic_export",
      arguments: { tenant: "stl", report: "interactions", modality: "call", include_summary: true, format: "json", ...day },
    });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(interactionRequests()[0]!.url.searchParams.get("include_summary")).toBe("true");
    expect((result.structuredContent as { columns: string[] }).columns).toEqual(expect.arrayContaining(["callSummary", "callSummaryUpdatedAt"]));
  });

  it("refuses csv_path for text modalities", async () => {
    const result = await client.callTool({
      name: "netic_export",
      arguments: { tenant: "stl", report: "interactions", modality: "inbound_text", include_transcripts: true, csv_path: path.join(emptyTranscriptDir, "x.csv"), ...day },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/csv_path applies only/);
  });
});

describe("raw tool", () => {
  it("lets sms-consent through the client guard and shows the cursor", async () => {
    fake.route((url) =>
      url.pathname === "/api/public/sms-consent"
        ? { json: { data: [{ phoneNumber: "+15555550100", globalSmsStatus: "subscribed" }], pagination: { limit: 1, hasMore: true, nextCursor: "c2" } } }
        : undefined,
    );
    seen.length = 0;
    const result = await client.callTool({ name: "netic_api_call", arguments: { tenant: "stl", path: "/api/public/sms-consent", params: { limit: 1 } } });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(seen.map((s) => s.url.pathname)).toEqual(["/api/public/sms-consent"]);
    const s = result.structuredContent as { rows: FakeRow[]; warnings: string[] };
    expect(s.rows).toHaveLength(1);
    expect(s.warnings.join(" ")).toContain("cursor=c2");
  });

  it("still refuses other paths outside the metrics prefix without a request", async () => {
    seen.length = 0;
    const result = await client.callTool({ name: "netic_api_call", arguments: { tenant: "stl", path: "/api/public/sms-consent/x" } });
    expect(result.isError).toBe(true);
    expect(seen).toHaveLength(0);
  });
});
