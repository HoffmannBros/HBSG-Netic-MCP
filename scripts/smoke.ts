/**
 * Live smoke test: every tool against the real Netic API through the built
 * server. Reads tenants from .env and writes exports to ./smoke-output.
 * Inline calls ask only for non-PII columns so the console stays clean.
 *
 *   npm run smoke            first tenant in .env
 *   npm run smoke -- blue    a specific tenant
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { loadConfig } from "../src/config.js";
import { addDays } from "../src/dates.js";
import { localDate, neticEnv, root } from "./env.js";

const env = neticEnv();
// An empty transcript folder proves the transcript tools read the API, not a Drill Down CSV.
const transcriptDir = fs.mkdtempSync(path.join(os.tmpdir(), "netic-smoke-no-csv-"));
const tenants = [...loadConfig(env).tenants.keys()];
const tenant = process.argv[2]?.toLowerCase() ?? tenants[0];
if (!tenant || !tenants.includes(tenant)) {
  console.error(tenants.length === 0 ? "No tenants in .env. See .env.example." : `Pick one of: ${tenants.join(", ")}`);
  process.exit(2);
}
const bundle = path.join(root, "server", "index.cjs");
if (!fs.existsSync(bundle)) {
  console.error("Build first: npm run build");
  process.exit(2);
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [bundle],
  env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env, NETIC_OUTPUT_DIR: path.join(root, "smoke-output"), NETIC_TRANSCRIPT_DIR: transcriptDir },
  stderr: "inherit",
});
const client = new Client({ name: "smoke", version: "0.0.0" });
await client.connect(transport);

function text(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");
}

let failures = 0;
/** `quiet` prints only the first line and the footer, for responses that carry raw rows. */
async function call(name: string, args: Record<string, unknown>, expectError = false, quiet = false): Promise<Record<string, unknown>> {
  const started = Date.now();
  const result = await client.callTool({ name, arguments: args });
  const ms = Date.now() - started;
  const full = text(result);
  const body = quiet ? [full.split("\n")[0], full.slice(full.lastIndexOf("---"))].join("\n(rows omitted)\n") : full;
  const bad = Boolean(result.isError) !== expectError;
  if (bad) failures += 1;
  console.log(`\n=== ${name} ${JSON.stringify(args)} (${ms} ms)${result.isError ? " ERROR" : ""}${bad ? " UNEXPECTED" : ""}`);
  console.log(body.length > 2000 ? `${body.slice(0, 2000)}\n... (${body.length} chars)` : body);
  return (result.structuredContent ?? {}) as Record<string, unknown>;
}

const end = localDate(-1);
const start = addDays(end, -6);
const range = { tenant, start, end };

try {
  await call("netic_list_tenants", {});
  await call("netic_get_interactions", { ...range, modality: "call", max_rows: 5, fields: ["date", "category", "reason", "trade", "leadSource"] });
  await call("netic_get_scheduler_sessions", { ...range, max_rows: 5, fields: ["status", "last_step", "booked_from", "marketing_source"] });
  await call("netic_get_scheduler_leads", { tenant, start: end, end, booked: "no", exclude_recovered: true, fields: ["Date", "Booked", "Furthest Stage Reached", "Service", "UTM Source", "attempt", "recovered"] });
  await call("netic_get_scheduler_bookings", { ...range, max_rows: 5, fields: ["session_created_at", "session_status", "session_source", "utm_source"] });
  await call("netic_get_tgl_bookings", { ...range, max_rows: 5, fields: ["booked_at", "date", "job_type_name", "service_type", "outcome_type"] });
  await call("netic_get_referrer_bookings", { ...range, max_rows: 5, fields: ["booked_at", "job_type", "status"] });
  await call("netic_get_outbound_calls", { ...range, max_rows: 5, fields: ["call_placed_at", "call_type", "call_reason", "call_duration_seconds"] });
  // Outbound QA scorecards (analysis filled since 2026-11): flat qa_* columns, averages, per-item rollup, search.
  await call("netic_get_outbound_calls", { ...range, max_rows: 5, fields: ["call_placed_at", "call_duration_seconds", "qa_score", "qa_is_flagged", "qa_scored_items", "qa_na_items"] });
  await call("netic_count", { ...range, report: "outbound_calls", aggregate: "avg", value: "qa_score", group_by: ["qa_is_flagged"] });
  await call("netic_count", { ...range, report: "outbound_scorecard_items", aggregate: "avg", value: "score", group_by: ["section", "item"], top: 20 });
  await call("netic_search_call_transcripts", { tenant, start: end, end, source: "outbound", query: "appointment", speaker: "agent", max_results: 0 }, false, true);
  // An unknown column must come back as a warning the model can see, not as silent blanks.
  const unknown = await call("netic_get_tgl_bookings", { ...range, max_rows: 1, fields: ["no_such_column"] });
  if (Number(unknown.scanned) > 0 && !(Array.isArray(unknown.warnings) && unknown.warnings.length > 0)) {
    failures += 1;
    console.log("UNEXPECTED: no warning for an unknown column");
  }
  // Live 2026-11-05 and 2026-11-11: this 14-day window is a 500 on stl and blue while each week returns 200; the walk must split it.
  await call("netic_count", { tenant, start: "2026-09-10", end: "2026-09-23", report: "utilization", aggregate: "sum", group_by: ["type"] });
  await call("netic_get_utilization", { tenant, start: end, end, max_rows: 50 });
  await call("netic_get_utilization", { tenant, start: end, end, snapshot_date: start, snapshot_time: "08:00", type: "group" });
  await call("netic_get_utilization", { tenant, start: addDays(end, -44), end, type: "group", max_rows: 5 });
  await call("netic_count", { ...range, report: "utilization", aggregate: "sum", group_by: ["type", "name"], top: 20 });
  await call("netic_count", { ...range, report: "utilization", aggregate: "sum", group_by: ["date"], where: { type: "business_unit" } });
  await call("netic_get_utilization", { tenant, start: end, end, snapshot_time: "08:00" }, true);
  await call("netic_count", { ...range, report: "interactions", aggregate: "sum", modality: "call", group_by: ["category"] }, true);
  await call("netic_count", { ...range, report: "interactions", modality: "call", group_by: ["category", "leadSource"], top: 15 });
  await call("netic_count", { ...range, report: "scheduler_sessions", group_by: ["status", "last_step"] });
  await call("netic_count", { ...range, report: "scheduler_leads", group_by: ["Furthest Stage Reached", "recovered"] });
  await call("netic_export", { ...range, report: "interactions", modality: "call", filename: `smoke_${tenant}_interactions` });
  await call("netic_export", { ...range, report: "outbound_calls", format: "json", filename: `smoke_${tenant}_outbound` });
  // Spec v1.4.0: inbound transcripts come from the API. The server under test points
  // NETIC_TRANSCRIPT_DIR at an empty folder, so any CSV lookup would fail these.
  await call("netic_search_call_transcripts", { ...range, query: "membership", speaker: "user", group_by: ["category"], max_results: 0 }, false, true);
  await call("netic_search_call_transcripts", { ...range, query: "appointment", speaker: "team", max_results: 0 }, false, true);
  await call("netic_get_call_transcripts", { ...range, sample: "random", limit: 1, max_chars_per_call: 300 }, false, true);
  await call("netic_get_call_transcripts", { tenant, start: end, end, summaries_only: true, limit: 2, max_chars_per_call: 200 }, false, true);
  await call("netic_get_call_transcripts", { ...range, source: "text", limit: 1, max_chars_per_call: 300 }, false, true);
  await call("netic_get_text_messages", { tenant, start: end, end, max_rows: 5, fields: ["sent_at", "sender"] });
  await call("netic_count", { ...range, report: "text_messages", group_by: ["sender"] });
  await call("netic_get_interactions", { tenant, start: end, end, modality: "inbound_text", max_rows: 5, fields: ["date", "category", "textStatus", "stoppedReason"] });
  await call("netic_get_sms_consent", { tenant, max_rows: 1 }, false, true);
  // One month of inbound call transcripts: must finish inside the client's 60 s timeout.
  const monthEnd = localDate(-1);
  const monthStart = addDays(monthEnd, -29);
  const t0 = Date.now();
  await call("netic_search_call_transcripts", { tenant, start: monthStart, end: monthEnd, query: "warranty", max_results: 0 }, false, true);
  console.log(`MONTH OF TRANSCRIPTS ${tenant} ${monthStart}..${monthEnd}: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await call("netic_api_call", { tenant, path: "/api/public/metrics/bookings/referrer", params: { createdOnOrAfter: start, createdBefore: end, pageSize: 1 }, max_items: 1 }, false, true);
  await call("netic_api_call", { tenant, path: "/api/public/metrics/web/leads" }, true);
  await call("netic_get_referrer_bookings", { tenant: "not-a-tenant", start, end }, true);
} finally {
  await client.close();
}
console.log(failures === 0 ? "\nSMOKE OK" : `\nSMOKE FAILED: ${failures} unexpected result(s)`);
process.exit(failures === 0 ? 0 : 1);
