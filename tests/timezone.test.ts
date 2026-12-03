import { describe, expect, it } from "vitest";
import { NeticClient, NeticRequestError } from "../src/client.js";
import { DateError } from "../src/dates.js";
import { dayWindow, localMidnight, tenantTimeZone, toLocalInstant } from "../src/timezone.js";

describe("dayWindow", () => {
  it("gives Chicago's 2026-11-01 across the fall-back change: CDT start, CST end", () => {
    expect(dayWindow("America/Chicago", "2026-11-01", "2026-11-01")).toEqual({
      sentAtOrAfter: "2026-11-01T00:00:00-05:00",
      sentBefore: "2026-11-02T00:00:00-06:00",
    });
  });

  it("gives a Denver month", () => {
    expect(dayWindow("America/Denver", "2026-07-01", "2026-07-31")).toEqual({
      sentAtOrAfter: "2026-07-01T00:00:00-06:00",
      sentBefore: "2026-08-01T00:00:00-06:00",
    });
    expect(dayWindow("America/Denver", "2026-12-01", "2026-12-01")).toEqual({
      sentAtOrAfter: "2026-12-01T00:00:00-07:00",
      sentBefore: "2026-12-02T00:00:00-07:00",
    });
  });

  it("handles spring forward (2026-03-08): CST start, CDT end", () => {
    expect(dayWindow("America/Chicago", "2026-03-08", "2026-03-08")).toEqual({
      sentAtOrAfter: "2026-03-08T00:00:00-06:00",
      sentBefore: "2026-03-09T00:00:00-05:00",
    });
    expect(dayWindow("America/Denver", "2026-03-01", "2026-03-31")).toEqual({
      sentAtOrAfter: "2026-03-01T00:00:00-07:00",
      sentBefore: "2026-04-01T00:00:00-06:00",
    });
  });

  it("gives instants that are exactly local midnight", () => {
    const w = dayWindow("America/Chicago", "2026-11-01", "2026-11-01");
    expect(Date.parse(w.sentBefore) - Date.parse(w.sentAtOrAfter)).toBe(25 * 3_600_000);
    expect(localMidnight("UTC", "2026-11-01")).toBe("2026-11-01T00:00:00+00:00");
    expect(localMidnight("Asia/Kolkata", "2026-11-01")).toBe("2026-11-01T00:00:00+05:30");
  });

  it("refuses a bad range or zone", () => {
    expect(() => dayWindow("America/Chicago", "2026-11-02", "2026-11-01")).toThrow(DateError);
    expect(() => dayWindow("America/Chicago", "2026-11-31", "2026-12-01")).toThrow(DateError);
    expect(() => dayWindow("Mars/Base", "2026-11-01", "2026-11-01")).toThrow(/not an IANA time zone/);
  });
});

function utilizationClient(answer: () => Response) {
  const urls: URL[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    urls.push(new URL(String(input)));
    return answer();
  }) as typeof fetch;
  const client = new NeticClient({ tenant: "nash", token: "t", baseUrl: "https://example.test", timeoutMs: 1000, fetchImpl, sleep: async () => {}, maxAttempts: 1 });
  return { client, urls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const envelope = (timeZone: unknown) => json({ data: [], pagination: { page: 1, pageSize: 1, totalRecords: 0, totalPages: 1, hasMore: false }, timeZone, snapshotAt: null });

describe("tenantTimeZone", () => {
  it("reads timeZone from one utilization request and caches it per client", async () => {
    const { client, urls } = utilizationClient(() => envelope("America/Chicago"));
    const [a, b] = await Promise.all([tenantTimeZone(client), tenantTimeZone(client)]);
    expect(await tenantTimeZone(client)).toBe("America/Chicago");
    expect([a, b]).toEqual(["America/Chicago", "America/Chicago"]);
    expect(urls).toHaveLength(1);
    const today = new Date().toISOString().slice(0, 10);
    expect(urls[0]?.pathname).toBe("/api/public/metrics/utilization");
    expect(urls[0]?.searchParams.get("startDate")).toBe(today);
    expect(urls[0]?.searchParams.get("endDate")).toBe(today);
    expect(urls[0]?.searchParams.get("pageSize")).toBe("1");

    const other = utilizationClient(() => envelope("America/Denver"));
    expect(await tenantTimeZone(other.client)).toBe("America/Denver");
    expect(other.urls).toHaveLength(1);
  });

  it("throws a NeticRequestError that says to pass timestamps, and asks again next time", async () => {
    let fail = true;
    const { client, urls } = utilizationClient(() => (fail ? json({ error: "boom" }, 500) : envelope("America/Chicago")));
    const err = await tenantTimeZone(client).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NeticRequestError);
    expect((err as Error).message).toMatch(/Pass explicit timestamps with an offset/);
    fail = false;
    expect(await tenantTimeZone(client)).toBe("America/Chicago");
    expect(urls).toHaveLength(2);
  });

  it("refuses an envelope without a usable timeZone", async () => {
    const { client } = utilizationClient(() => envelope(undefined));
    await expect(tenantTimeZone(client)).rejects.toThrow(/no usable time zone/);
  });
});

describe("toLocalInstant", () => {
  it("rewrites a UTC instant to local wall time with the offset in force", () => {
    expect(toLocalInstant("2026-12-01T16:48:58.590Z", "America/Denver")).toBe("2026-12-01T09:48:58.590-07:00");
    expect(toLocalInstant("2026-07-01T12:00:00Z", "America/Chicago")).toBe("2026-07-01T07:00:00-05:00");
    expect(toLocalInstant("2026-11-01T07:30:00+00:00", "America/Chicago")).toBe("2026-11-01T01:30:00-06:00");
  });

  it("leaves dates, local times with an offset, and non-strings alone", () => {
    expect(toLocalInstant("2026-12-01", "America/Chicago")).toBe("2026-12-01");
    expect(toLocalInstant("2026-12-01T09:48:48.108-07:00", "America/Chicago")).toBe("2026-12-01T09:48:48.108-07:00");
    expect(toLocalInstant("12/01/2026 09:48", "America/Chicago")).toBe("12/01/2026 09:48");
    expect(toLocalInstant(42, "America/Chicago")).toBe(42);
    expect(toLocalInstant(null, "America/Chicago")).toBe(null);
  });
});
