import { describe, expect, it } from "vitest";
import { DateError } from "../src/dates.js";
import { MAX_PAGE_SIZE, NeticApiError, NeticClient, NeticRequestError, SMS_CONSENT_PATH, assertAllowedPath, pageCapFor, type ClientOptions } from "../src/client.js";

interface Call {
  url: string;
  init: RequestInit;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function makeClient(handler: (url: string) => Response, overrides: Partial<ClientOptions> = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    return handler(url);
  }) as typeof fetch;
  const client = new NeticClient({
    tenant: "stl",
    token: "tok-123",
    baseUrl: "https://example.test",
    timeoutMs: 1000,
    fetchImpl,
    sleep: async () => {},
    ...overrides,
  });
  return { client, calls };
}

const envelope = (data: unknown[], extra: Partial<{ page: number; hasMore: boolean; totalRecords: number }> = {}) => ({
  data,
  pagination: { page: 1, pageSize: 100, totalRecords: data.length, totalPages: 1, hasMore: false, ...extra },
});

const range = { createdOnOrAfter: "2026-09-01", createdBefore: "2026-09-07" };

describe("assertAllowedPath", () => {
  it("allows the report endpoints", () => {
    expect(() => assertAllowedPath("/api/public/metrics/interactions")).not.toThrow();
    expect(() => assertAllowedPath("/api/public/metrics/bookings/technician-tgl")).not.toThrow();
  });

  it.each([
    "/api/public/metrics/web/leads",
    "/api/public/metrics/WEB/Leads",
    "/api/public/metrics/web",
    "/api/public/metrics/web/leads/",
    "/api/public/metrics/x/../web/leads",
    "/api/public/metrics//web/leads",
    "/api/public/metrics/%77eb/leads",
    "/api/public/metrics/interactions?x=/web/leads",
    "/api/public/metrics\\web\\leads",
    "/api/private/anything",
    "https://evil.test/api/public/metrics/interactions",
  ])("refuses %s", (path) => {
    expect(() => assertAllowedPath(path)).toThrow(NeticRequestError);
  });
});

describe("NeticClient", () => {
  it("sends a bearer GET with the params and returns the envelope", async () => {
    const { client, calls } = makeClient(() => jsonResponse(envelope([{ id: "a" }])));
    const page = await client.getPage("/api/public/metrics/bookings/referrer", { ...range, page: 1, pageSize: 50 });
    expect(page.data).toEqual([{ id: "a" }]);
    expect(calls[0]?.url).toBe(
      "https://example.test/api/public/metrics/bookings/referrer?createdOnOrAfter=2026-09-01&createdBefore=2026-09-07&page=1&pageSize=50",
    );
    expect(calls[0]?.init.method).toBe("GET");
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe("Bearer tok-123");
  });

  it("refuses every method but GET without sending anything", async () => {
    const { client, calls } = makeClient(() => jsonResponse({}));
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      await expect(client.request(method, "/api/public/metrics/interactions", range)).rejects.toThrow(/GET only/);
    }
    expect(calls).toHaveLength(0);
  });

  it("never sends a request to web/leads", async () => {
    const { client, calls } = makeClient(() => jsonResponse({}));
    await expect(client.get("/api/public/metrics/web/leads")).rejects.toThrow(/web-leads/);
    expect(calls).toHaveLength(0);
  });

  it("forces format=json on outbound calls", async () => {
    const { client, calls } = makeClient(() => jsonResponse(envelope([])));
    await client.getPage("/api/public/metrics/calls/outbound", { ...range, format: "csv", agentId: "1,2" });
    const url = new URL(calls[0]?.url ?? "");
    expect(url.searchParams.get("format")).toBe("json");
    expect(url.searchParams.get("agentId")).toBe("1,2");
  });

  it.each([
    [{ createdOnOrAfter: "2026-09-01" }, /createdBefore/],
    [{ createdBefore: "2026-09-01" }, /createdOnOrAfter/],
    [{ createdOnOrAfter: "2026-02-30", createdBefore: "2026-03-01" }, /not a real date/],
    [{ createdOnOrAfter: "09/01/2026", createdBefore: "2026-09-02" }, /not a real date/],
    [{ createdOnOrAfter: "2026-09-08", createdBefore: "2026-09-07" }, /before start/],
  ])("refuses a bad range %j before sending", async (params, pattern) => {
    const { client, calls } = makeClient(() => jsonResponse(envelope([])));
    const err = await client.get("/api/public/metrics/bookings/scheduler", params).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DateError);
    expect((err as Error).message).toMatch(pattern);
    expect(calls).toHaveLength(0);
  });

  it("accepts a single-day range, since both bounds are inclusive", async () => {
    const { client } = makeClient(() => jsonResponse(envelope([])));
    await expect(client.get("/api/public/metrics/bookings/scheduler", { createdOnOrAfter: "2026-09-01", createdBefore: "2026-09-01" })).resolves.toBeTruthy();
  });

  it.each([0, 5001, 2.5, "abc"])("refuses pageSize %s", async (pageSize) => {
    const { client, calls } = makeClient(() => jsonResponse(envelope([])));
    await expect(client.get("/api/public/metrics/bookings/scheduler", { ...range, pageSize })).rejects.toThrow(/pageSize/);
    expect(calls).toHaveLength(0);
  });

  it("requires a valid modality on interactions", async () => {
    const { client, calls } = makeClient(() => jsonResponse(envelope([])));
    await expect(client.get("/api/public/metrics/interactions", range)).rejects.toThrow(/modality/);
    await expect(client.get("/api/public/metrics/interactions", { ...range, modality: "email" })).rejects.toThrow(/modality/);
    expect(calls).toHaveLength(0);
    await client.get("/api/public/metrics/interactions", { ...range, modality: "call" });
    expect(calls).toHaveLength(1);
  });

  it("surfaces a 400 with Netic's details and hint", async () => {
    const { client } = makeClient(() =>
      jsonResponse(
        { error: "Invalid query parameters", details: [{ field: "createdOnOrAfter", message: "Required" }], hint: "Use YYYY-MM-DD" },
        400,
      ),
    );
    const err = (await client.get("/api/public/metrics/bookings/referrer", range).catch((e: unknown) => e)) as NeticApiError;
    expect(err).toBeInstanceOf(NeticApiError);
    expect(err.status).toBe(400);
    expect(err.message).toContain("createdOnOrAfter: Required");
    expect(err.message).toContain("Use YYYY-MM-DD");
  });

  it("names the tenant on a 401 and never echoes the token", async () => {
    const { client } = makeClient(() => jsonResponse({ error: "Unauthorized" }, 401));
    const err = (await client.get("/api/public/metrics/bookings/referrer", range).catch((e: unknown) => e)) as NeticApiError;
    expect(err.message).toMatch(/tenant "stl"/);
    expect(err.message).toMatch(/NETIC_TENANT_STL_TOKEN/);
    expect(err.message).not.toContain("tok-123");
  });

  it("retries a 503 and then succeeds", async () => {
    let n = 0;
    const { client, calls } = makeClient(() => (++n === 1 ? jsonResponse({ error: "busy" }, 503) : jsonResponse(envelope([]))));
    await client.get("/api/public/metrics/bookings/referrer", range);
    expect(calls).toHaveLength(2);
  });

  it("retries a 500 on scheduler bookings, which times out server-side, then gives the hint", async () => {
    const { client, calls } = makeClient(() => jsonResponse({ error: "Failed to fetch scheduler booked jobs" }, 500));
    const err = (await client.get("/api/public/metrics/bookings/scheduler", range).catch((e: unknown) => e)) as NeticApiError;
    expect(calls).toHaveLength(3);
    expect(err.message).toMatch(/already retried/);
    expect(err.message).toMatch(/scheduler_sessions/);
  });

  it("does not retry a utilization 500, and says the typed tools split and how to halve by hand", async () => {
    const { client, calls } = makeClient(() => jsonResponse({ error: "Failed to fetch utilization" }, 500));
    const err = (await client.get("/api/public/metrics/utilization", { startDate: "2026-09-10", endDate: "2026-09-23" }).catch((e: unknown) => e)) as NeticApiError;
    expect(calls).toHaveLength(1);
    expect(err.status).toBe(500);
    expect(err.message).toMatch(/some multi-day windows/);
    expect(err.message).toMatch(/netic_get_utilization, netic_count, and netic_export split/);
    expect(err.message).toMatch(/netic_api_call or page, halve the date range/);
  });

  it("does not retry a 500 elsewhere", async () => {
    const { client, calls } = makeClient(() => jsonResponse({ error: "boom" }, 500));
    await expect(client.get("/api/public/metrics/bookings/referrer", range)).rejects.toThrow(/500/);
    expect(calls).toHaveLength(1);
  });

  it("rejects a non-JSON success, such as a CSV body", async () => {
    const { client } = makeClient(() => new Response("id,tenant\n1,x", { status: 200, headers: { "content-type": "text/csv" } }));
    await expect(client.get("/api/public/metrics/bookings/referrer", range)).rejects.toThrow(/Expected JSON/);
  });

  it("rejects a body that is not the envelope", async () => {
    const { client } = makeClient(() => jsonResponse([{ id: 1 }]));
    await expect(client.getPage("/api/public/metrics/bookings/referrer", range)).rejects.toThrow(/envelope/);
  });
});

const INTERACTIONS = "/api/public/metrics/interactions";
const TEXT_MESSAGES = "/api/public/metrics/texts/messages";

describe("sms-consent path allowance", () => {
  it("allows exactly /api/public/sms-consent", () => {
    expect(SMS_CONSENT_PATH).toBe("/api/public/sms-consent");
    expect(() => assertAllowedPath("/api/public/sms-consent")).not.toThrow();
  });

  it.each([
    "/api/public/sms-consent/x",
    "/api/public/sms-consent/",
    "/api/public/sms-consentx",
    "/api/public/other",
    "/api/public/metrics/web/leads",
    "/api/public/sms-consent?x=1",
  ])("refuses %s", (path) => {
    expect(() => assertAllowedPath(path)).toThrow(NeticRequestError);
  });

  it("sends a GET to sms-consent and refuses a limit over 5000", async () => {
    const { client, calls } = makeClient(() => jsonResponse({ data: [], pagination: { limit: 5, hasMore: false, nextCursor: null } }));
    await client.get(SMS_CONSENT_PATH, { limit: 5 });
    expect(new URL(calls[0]?.url ?? "").pathname).toBe("/api/public/sms-consent");
    expect(calls[0]?.init.method).toBe("GET");
    await expect(client.get(SMS_CONSENT_PATH, { limit: 5001 })).rejects.toThrow(/limit/);
    expect(calls).toHaveLength(1);
  });
});

describe("page caps on interactions", () => {
  it("pageCapFor gives 100 with transcripts, 1000 with summary only, else 5000", () => {
    expect(pageCapFor(INTERACTIONS, { include_transcript: "ai" })).toBe(100);
    expect(pageCapFor(INTERACTIONS, { include_transcript: "all", include_summary: "true" })).toBe(100);
    expect(pageCapFor(INTERACTIONS, { include_summary: "true" })).toBe(1000);
    expect(pageCapFor(INTERACTIONS, { include_summary: true })).toBe(1000);
    expect(pageCapFor(INTERACTIONS, { include_summary: "false" })).toBe(MAX_PAGE_SIZE);
    expect(pageCapFor(INTERACTIONS, {})).toBe(5000);
    expect(pageCapFor("/api/public/metrics/calls/outbound", { include_transcript: "ai" })).toBe(5000);
  });

  it("refuses pageSize 101 with transcripts and 1001 with summary only, naming the cap and the param", async () => {
    const { client, calls } = makeClient(() => jsonResponse(envelope([])));
    const base = { ...range, modality: "call" };
    await expect(client.get(INTERACTIONS, { ...base, include_transcript: "ai", pageSize: 101 })).rejects.toThrow(/cap of 100 that include_transcript=ai sets/);
    await expect(client.get(INTERACTIONS, { ...base, include_summary: "true", pageSize: 1001 })).rejects.toThrow(/cap of 1000 that include_summary=true sets/);
    await expect(client.get(INTERACTIONS, { ...base, include_summary: true, include_transcript: "all", pageSize: 101 })).rejects.toThrow(NeticRequestError);
    expect(calls).toHaveLength(0);
    await client.get(INTERACTIONS, { ...base, include_transcript: "all", pageSize: 100 });
    await client.get(INTERACTIONS, { ...base, include_summary: true, pageSize: 1000 });
    expect(calls).toHaveLength(2);
    expect(new URL(calls[1]?.url ?? "").searchParams.get("include_summary")).toBe("true");
  });

  it("refuses include_transcript other than ai or all, and include_summary other than true or false", async () => {
    const { client, calls } = makeClient(() => jsonResponse(envelope([])));
    const base = { ...range, modality: "call" };
    await expect(client.get(INTERACTIONS, { ...base, include_transcript: "none" })).rejects.toThrow(/include_transcript must be ai or all/);
    await expect(client.get(INTERACTIONS, { ...base, include_summary: "yes" })).rejects.toThrow(/include_summary must be true or false/);
    expect(calls).toHaveLength(0);
    await client.get(INTERACTIONS, { ...base, include_summary: false });
    expect(new URL(calls[0]?.url ?? "").searchParams.get("include_summary")).toBe("false");
  });
});

describe("activitySince", () => {
  const texts = { modality: "inbound_text", createdOnOrAfter: "2026-10-17", createdBefore: "2026-11-30" };

  it("is sent with a text modality, an offset, and a window of 45 days", async () => {
    const { client, calls } = makeClient(() => jsonResponse(envelope([])));
    await client.get(INTERACTIONS, { ...texts, activitySince: "2026-11-20T15:00:00Z" });
    await client.get(INTERACTIONS, { ...texts, modality: "recapture_text", activitySince: "2026-11-20T09:00:00-06:00" });
    expect(calls).toHaveLength(2);
    expect(new URL(calls[0]?.url ?? "").searchParams.get("activitySince")).toBe("2026-11-20T15:00:00Z");
  });

  it.each([
    [{ ...texts, modality: "call", activitySince: "2026-11-20T15:00:00Z" }, /only with modality inbound_text or recapture_text/],
    [{ ...texts, activitySince: "2026-11-20T15:00:00" }, /offset or Z/],
    [{ ...texts, activitySince: "2026-11-20" }, /offset or Z/],
    [{ ...texts, createdOnOrAfter: "2026-10-16", activitySince: "2026-11-20T15:00:00Z" }, /at most 45 days.*is 46/],
  ])("refuses %j before sending", async (params, pattern) => {
    const { client, calls } = makeClient(() => jsonResponse(envelope([])));
    await expect(client.get(INTERACTIONS, params)).rejects.toThrow(pattern);
    expect(calls).toHaveLength(0);
  });

  it("refuses an over-45-day window as a DateError", async () => {
    const { client } = makeClient(() => jsonResponse(envelope([])));
    const err = await client.get(INTERACTIONS, { ...texts, createdOnOrAfter: "2026-10-01", activitySince: "2026-11-20T15:00:00Z" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DateError);
  });

  it("is refused outside interactions", async () => {
    const { client, calls } = makeClient(() => jsonResponse(envelope([])));
    await expect(client.get("/api/public/metrics/bookings/referrer", { ...range, activitySince: "2026-11-20T15:00:00Z" })).rejects.toThrow(/activitySince/);
    expect(calls).toHaveLength(0);
  });

  it("gives a hint naming the 45-day window when the API answers 400", async () => {
    const { client } = makeClient(() => jsonResponse({ error: "Date range too large", maxWindowDays: 45 }, 400));
    const err = (await client.get(INTERACTIONS, { ...texts, activitySince: "2026-11-20T15:00:00Z" }).catch((e: unknown) => e)) as NeticApiError;
    expect(err).toBeInstanceOf(NeticApiError);
    expect(err.message).toMatch(/Date range too large/);
    expect(err.message).toMatch(/at most 45 days/);
  });
});

describe("texts/messages", () => {
  const window = { sentAtOrAfter: "2026-11-01T00:00:00-05:00", sentBefore: "2026-11-02T00:00:00-06:00" };

  it("forces format=json and passes the timestamps through", async () => {
    const { client, calls } = makeClient(() => jsonResponse(envelope([])));
    await client.getPage(TEXT_MESSAGES, { ...window, format: "csv", pageSize: 5000 });
    const url = new URL(calls[0]?.url ?? "");
    expect(url.searchParams.get("format")).toBe("json");
    expect(url.searchParams.get("sentAtOrAfter")).toBe(window.sentAtOrAfter);
    expect(url.searchParams.get("sentBefore")).toBe(window.sentBefore);
  });

  it.each([
    [{ sentAtOrAfter: "2026-11-01", sentBefore: "2026-11-02T00:00:00Z" }, /sentAtOrAfter "2026-11-01" must be an ISO 8601 timestamp/],
    [{ sentAtOrAfter: "2026-11-01T00:00:00Z", sentBefore: "2026-11-02T00:00:00" }, /sentBefore .* must be an ISO 8601 timestamp/],
    [{ sentAtOrAfter: "2026-11-02T00:00:00Z", sentBefore: "2026-11-01T00:00:00Z" }, /must be later than sentAtOrAfter/],
    [{ sentAtOrAfter: "2026-11-01T06:00:00Z", sentBefore: "2026-11-01T00:00:00-06:00" }, /must be later than sentAtOrAfter/],
    [{ sentBefore: "2026-11-02T00:00:00Z" }, /sentAtOrAfter \(start\) is required/],
  ])("refuses %j before sending", async (params, pattern) => {
    const { client, calls } = makeClient(() => jsonResponse(envelope([])));
    const err = await client.get(TEXT_MESSAGES, params).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DateError);
    expect((err as Error).message).toMatch(pattern);
    expect(calls).toHaveLength(0);
  });

  it("gives a timestamp hint on a 400", async () => {
    const { client } = makeClient(() => jsonResponse({ error: "Invalid datetime" }, 400));
    const err = (await client.get(TEXT_MESSAGES, window).catch((e: unknown) => e)) as NeticApiError;
    expect(err.message).toMatch(/ISO 8601 timestamps with an offset or Z/);
    expect(err.message).toMatch(/half-open/);
  });
});
