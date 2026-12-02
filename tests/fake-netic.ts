import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { analysisJson } from "./scorecard-fixture.js";

/**
 * A local fake of the Netic API for tests that drive the built server over
 * stdio. Every value is invented: phones are +1555555xxxx, names are letters.
 *
 *   const fake = await startFakeNetic();
 *   fake.route((url) => url.pathname.endsWith("/texts/messages") ? { rows: [...] } : undefined);
 *   const server = await startServerAgainst(fake, { NETIC_TENANTS: "stl", NETIC_TENANT_STL_TOKEN: "fake" });
 *   ... server.client.callTool(...) ...
 *   await server.close(); await fake.close();
 *
 * Routes added with `route` are tried newest first; the first that returns a
 * response wins, and the default dataset below answers the rest.
 */

export const root = path.resolve(__dirname, "..");
/** The built server. NETIC_TEST_BUNDLE points the tests at another build. */
export const bundle = process.env.NETIC_TEST_BUNDLE ?? path.join(root, "server", "index.cjs");

export type FakeRow = Record<string, unknown>;

export interface Seen {
  method: string;
  url: URL;
  auth: string | undefined;
}

/** Rows to page through the standard `{data, pagination}` envelope, with optional envelope extras. */
export interface FakeRows {
  rows: FakeRow[];
  extras?: Record<string, unknown>;
}

/** A response sent as is: a JSON body (default) or text with its own content type. */
export interface FakeRaw {
  status?: number;
  json?: unknown;
  text?: string;
  contentType?: string;
  headers?: Record<string, string>;
}

export type FakeResponse = FakeRows | FakeRaw;

/** Answer a request, or return undefined to let the next route (or the defaults) answer it. */
export type RouteHandler = (url: URL, req: http.IncomingMessage) => FakeResponse | undefined | Promise<FakeResponse | undefined>;

export interface FakeNetic {
  /** Every request received, in order. Clear with `seen.length = 0`. */
  seen: Seen[];
  /** http://127.0.0.1:<port>, for NETIC_BASE_URL. */
  baseUrl: string;
  /** Add a route handler, tried before older routes and the defaults. */
  route(handler: RouteHandler): void;
  /** Requests in flight right now, and the most at once since the last `resetInFlight`. */
  readonly inFlight: number;
  readonly maxInFlight: number;
  resetInFlight(): void;
  close(): Promise<void>;
}

const DAY_MS = 86_400_000;

/** Utilization rows for every day in startDate..endDate: one group and its two units. */
export function utilizationRows(url: URL): FakeRow[] {
  const out: FakeRow[] = [];
  const end = url.searchParams.get("endDate") ?? "";
  for (let d = url.searchParams.get("startDate") ?? ""; d && d <= end; d = new Date(Date.parse(`${d}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10)) {
    out.push(
      { date: d, type: "group", name: "HVAC Service", businessUnitId: null, groups: [], percentBooked: 99, jobHours: 87.8, shiftHours: 102, nonJobHours: 13.1, availableHours: 88.9, jobs: 37 },
      { date: d, type: "business_unit", name: "HVAC Maintenance", businessUnitId: 2, groups: ["HVAC Service"], percentBooked: null, jobHours: 48.5, shiftHours: 0, nonJobHours: 0, availableHours: 0, jobs: 23 },
      { date: d, type: "business_unit", name: "HVAC Service", businessUnitId: 1, groups: ["HVAC Service"], percentBooked: 44, jobHours: 39.3, shiftHours: 102, nonJobHours: 13.1, availableHours: 88.9, jobs: 14 },
    );
  }
  return out;
}

/** Scheduler sessions: four leads in 2026-09-01..07, one earlier repeat, and two that are not leads. */
export function sessionRows(): FakeRow[] {
  const base = { status: "abandoned", customer_name: "", customer_phone_number: "", street_address: "", zip_code: "", job_type: "", utm_source: "", booked_job_id: "" };
  return [
    { ...base, id: "sA", session_created_at: "2026-09-01 08:00:00", last_step: "schedule", customer_name: "A", customer_phone_number: "555-555-0100", job_type: "AC Repair", utm_source: "google" },
    { ...base, id: "sB", session_created_at: "2026-09-02 10:00:00", last_step: "customer", customer_name: "B", customer_phone_number: "3145550111", job_type: "Drain" },
    { ...base, id: "sC", session_created_at: "2026-09-03 11:00:00", status: "completed", last_step: "booked", customer_name: "B", customer_phone_number: "(314) 555-0111", job_type: "Drain", booked_job_id: "J1" },
    { ...base, id: "sD", session_created_at: "2026-09-04 12:00:00", last_step: "confirmation", customer_name: "D", street_address: "1 Main St", zip_code: "63101", job_type: "AC Repair" },
    { ...base, id: "sE", session_created_at: "2026-09-05 12:00:00", last_step: "issue" },
    { ...base, id: "sF", session_created_at: "2026-08-20 09:00:00", last_step: "details", customer_name: "B", customer_phone_number: "3145550111" },
    { ...base, id: "sG", session_created_at: "2026-09-06 09:00:00", status: "completed", last_step: "booked", customer_name: "G" },
  ];
}

/** Inbound calls on 2026-09-10, matched by the transcript fixture in tools.test.ts. i1 and i2 share phone and minute. */
export function transcriptCallRows(): FakeRow[] {
  const base = { tenant: "Hoffmann STL", trade: "HVAC", reason: "r", subReason: "s" };
  return [
    { ...base, id: "i0", phoneNumber: "+15555550101", date: "09/10/2026 08:00", category: "Booked", serviceTitanCallId: "9001", callDurationTotal: "1:00" },
    { ...base, id: "i1", phoneNumber: "+15555550102", date: "09/10/2026 09:00", category: "Handled", serviceTitanCallId: "9002", callDurationTotal: "2:00" },
    { ...base, id: "i2", phoneNumber: "+15555550102", date: "09/10/2026 09:00", category: "Transferred", serviceTitanCallId: "9003", callDurationTotal: "0:30" },
    { ...base, id: "i3", phoneNumber: "+15555550104", date: "09/10/2026 10:00", category: "Handled", serviceTitanCallId: "9004", callDurationTotal: "0:05" },
    { ...base, id: "i4", phoneNumber: "+15555550105", date: "09/10/2026 11:00", category: "Handled", serviceTitanCallId: "9005", callDurationTotal: "1:00" },
  ];
}

/** Invented CSR calls: no scorecard, two scored calls, and a malformed analysis. Values are strings, as the API sends them. */
export function outboundRows(): FakeRow[] {
  const base = { call_type: "", call_reason: "", job_id: "", call_duration_seconds: "" };
  return [
    { ...base, id: "c1", call_placed_at: "2026-09-01T09:00:00-05:00", agent_name: "A", agent_id: "11", service_titan_call_id: "801", summary: "s", transcript: "very long transcript", analysis: "" },
    {
      ...base,
      id: "c2",
      call_placed_at: "2026-09-02T10:00:00-05:00",
      agent_name: "Agent Two",
      agent_id: "22",
      service_titan_call_id: "802",
      call_duration_seconds: "120",
      summary: "s",
      transcript: "Customer: Hello?\nCXR: Hi, this call is recorded. Calling about your furnace tune up.\nCustomer: Please book the tune up.",
      analysis: analysisJson({ score: 0.4, flagged: true, decision: 0.2 }),
    },
    {
      ...base,
      id: "c3",
      call_placed_at: "2026-09-03T11:00:00-05:00",
      agent_name: "Agent Two",
      agent_id: "22",
      service_titan_call_id: "803",
      call_duration_seconds: "60",
      summary: "s",
      transcript: "Customer: Who is this?\nCXR: Checking on your water heater estimate.\nCustomer: Not interested.",
      analysis: analysisJson({ score: 0.8, flagged: false, decision: 0.6 }),
    },
    { ...base, id: "c4", call_placed_at: "2026-09-04T12:00:00-05:00", agent_name: "Agent Three", agent_id: "33", service_titan_call_id: "804", summary: "s", transcript: "", analysis: "{malformed" },
  ];
}

/** The default dataset, by path. Utilization's envelope carries timeZone America/Denver. */
export function defaultResponse(url: URL): FakeRows {
  const pathname = url.pathname;
  if (pathname.endsWith("/utilization")) {
    const snapshot = url.searchParams.get("snapshotDate");
    return { rows: utilizationRows(url), extras: { timeZone: "America/Denver", snapshotAt: snapshot ? `${snapshot}T23:59:59.999-06:00` : null } };
  }
  if (pathname.endsWith("/scheduler/sessions")) return { rows: sessionRows() };
  if (pathname.endsWith("/interactions") && url.searchParams.get("createdOnOrAfter") === "2026-09-10") return { rows: transcriptCallRows() };
  if (pathname.endsWith("/interactions")) {
    return {
      rows: Array.from({ length: 1234 }, (_, i) => ({
        id: `i${i}`,
        tenant: "Hoffmann STL",
        date: "09/01/2026 09:42",
        category: i % 4 === 0 ? "Booked" : "Not Booked",
        leadSource: i % 2 === 0 ? "google-lsa" : null,
        phoneNumber: "+15555550100",
        trade: "HVAC",
        reason: "r",
      })),
    };
  }
  if (pathname.endsWith("/calls/outbound")) return { rows: outboundRows() };
  return { rows: [{ id: "r1", booked_at: "2026-09-01", referrer_email: "x@example.test", status: "Booked" }] };
}

/** One page of `rows` in the standard envelope, using the request's page and pageSize (default 1 and 100). */
export function pagedEnvelope(url: URL, rows: FakeRow[], extras: Record<string, unknown> = {}): Record<string, unknown> {
  const page = Number(url.searchParams.get("page") ?? 1);
  const pageSize = Number(url.searchParams.get("pageSize") ?? 100);
  const data = rows.slice((page - 1) * pageSize, page * pageSize);
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
  return { data, pagination: { page, pageSize, totalRecords: rows.length, totalPages, hasMore: page < totalPages }, ...extras };
}

function isRows(r: FakeResponse): r is FakeRows {
  return Array.isArray((r as FakeRows).rows);
}

export async function startFakeNetic(routes: RouteHandler[] = []): Promise<FakeNetic> {
  const seen: Seen[] = [];
  const handlers = [...routes].reverse();
  let inFlight = 0;
  let maxInFlight = 0;
  const server = http.createServer((req, res) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        inFlight -= 1;
      }
    };
    res.on("finish", finish);
    res.on("close", finish);
    const url = new URL(req.url ?? "/", "http://localhost");
    seen.push({ method: req.method ?? "", url, auth: req.headers.authorization });
    void (async () => {
      let answer: FakeResponse | undefined;
      for (const h of handlers) {
        answer = await h(url, req);
        if (answer) break;
      }
      answer ??= defaultResponse(url);
      if (isRows(answer)) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(pagedEnvelope(url, answer.rows, answer.extras)));
        return;
      }
      res.statusCode = answer.status ?? 200;
      for (const [k, v] of Object.entries(answer.headers ?? {})) res.setHeader(k, v);
      if (answer.text !== undefined) {
        res.setHeader("content-type", answer.contentType ?? "text/plain");
        res.end(answer.text);
      } else {
        res.setHeader("content-type", answer.contentType ?? "application/json");
        res.end(JSON.stringify(answer.json ?? {}));
      }
    })().catch((err: unknown) => {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: `fake handler failed: ${err instanceof Error ? err.message : String(err)}` }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    seen,
    baseUrl: `http://127.0.0.1:${port}`,
    route(handler) {
      handlers.unshift(handler);
    },
    get inFlight() {
      return inFlight;
    },
    get maxInFlight() {
      return maxInFlight;
    },
    resetInFlight() {
      maxInFlight = inFlight;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export interface ServerUnderTest {
  client: Client;
  close(): Promise<void>;
}

/**
 * Start the built server over stdio with NETIC_BASE_URL pointed at `fake`.
 * `env` adds the tenants, tokens, and folders; PATH and HOME are passed through.
 */
export async function startServerAgainst(fake: FakeNetic, env: Record<string, string>, name = "fake-netic-test"): Promise<ServerUnderTest> {
  if (!fs.existsSync(bundle)) throw new Error(`Build first: ${bundle} is missing (npm run build).`);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bundle],
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NETIC_BASE_URL: fake.baseUrl, ...env },
    cwd: root,
    stderr: "pipe",
  });
  const client = new Client({ name, version: "0.0.0" });
  await client.connect(transport);
  return { client, close: () => client.close() };
}
