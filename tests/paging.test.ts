import { describe, expect, it } from "vitest";
import { NeticApiError, NeticClient, type Row } from "../src/client.js";
import { addDays, inclusiveDays } from "../src/dates.js";
import { rangeNotes, walkCursor, walkPages, walkRange, type WalkResult } from "../src/paging.js";

// Invented utilization rows: two business units per day.
function rowsFor(start: string, end: string): Row[] {
  const out: Row[] = [];
  for (let d = start; d <= end; d = addDays(d, 1)) {
    for (const name of ["Unit A", "Unit B"]) out.push({ date: d, type: "business_unit", name, businessUnitId: name === "Unit A" ? 1 : 2, jobs: 1 });
  }
  return out;
}

interface Req {
  start: string;
  end: string;
  page: number;
}

/** A fake utilization API that pages rowsFor(start, end) and fails where `fails` says, with that status. */
function splitClient(fails: (w: Req) => number | undefined) {
  const requests: Req[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const req = { start: url.searchParams.get("startDate") ?? "", end: url.searchParams.get("endDate") ?? "", page: Number(url.searchParams.get("page")) };
    requests.push(req);
    const status = fails(req);
    if (status !== undefined) {
      return new Response(JSON.stringify({ error: "Failed to fetch utilization" }), { status, headers: { "content-type": "application/json" } });
    }
    const pageSize = Number(url.searchParams.get("pageSize"));
    const all = rowsFor(req.start, req.end);
    const data = all.slice((req.page - 1) * pageSize, req.page * pageSize);
    const body = {
      data,
      pagination: { page: req.page, pageSize, totalRecords: all.length, totalPages: Math.ceil(all.length / pageSize), hasMore: req.page * pageSize < all.length },
      timeZone: "America/Chicago",
      snapshotAt: null,
    };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const client = new NeticClient({ tenant: "stl", token: "t", baseUrl: "https://example.test", timeoutMs: 1000, fetchImpl, sleep: async () => {} });
  return { client, requests };
}

const keyOf = (r: Row) => `${String(r.date)}|${String(r.name)}`;
const longerThan = (days: number, status = 500) => (w: Req) => (inclusiveDays(w.start, w.end) > days ? status : undefined);

describe("walkRange splits a utilization window after a server error", () => {
  it("walks a 14-day window that 500s as two 7-day halves, in order", async () => {
    const { client, requests } = splitClient(longerThan(7));
    const r = await walkRange(client, "utilization", {}, "2026-09-10", "2026-09-23", { pageSize: 5000, maxRows: Infinity });
    expect(requests.map((q) => [q.start, q.end])).toEqual([
      ["2026-09-10", "2026-09-23"],
      ["2026-09-10", "2026-09-16"],
      ["2026-09-17", "2026-09-23"],
    ]);
    expect(r.rows.map(keyOf)).toEqual(rowsFor("2026-09-10", "2026-09-23").map(keyOf));
    expect(r).toMatchObject({ matched: 28, scanned: 28, totalRecords: 28, pages: 2, hasMore: false, chunks: 2, chunksPlanned: 2, splitAfterError: 1, repeatsDropped: 0, duplicates: 0 });
    expect(r.extras).toEqual({ timeZone: "America/Chicago", snapshotAt: null });
    expect(rangeNotes(r, 31)).toEqual(["Netic returned a server error for 1 window(s); each was split into shorter windows and retried"]);
  });

  it("recurses until the windows pass, within and across the 31-day chunks", async () => {
    const { client, requests } = splitClient(longerThan(8));
    const r = await walkRange(client, "utilization", {}, "2026-08-01", "2026-09-14", { pageSize: 5000, maxRows: Infinity });
    const passed = requests.filter((q) => inclusiveDays(q.start, q.end) <= 8).map((q) => [q.start, q.end]);
    expect(passed).toEqual([
      ["2026-08-01", "2026-08-08"],
      ["2026-08-09", "2026-08-16"],
      ["2026-08-17", "2026-08-24"],
      ["2026-08-25", "2026-08-31"],
      ["2026-09-01", "2026-09-07"],
      ["2026-09-08", "2026-09-14"],
    ]);
    expect(r.rows.map(keyOf)).toEqual(rowsFor("2026-08-01", "2026-09-14").map(keyOf));
    expect(r).toMatchObject({ matched: 90, totalRecords: 90, chunks: 6, chunksPlanned: 6, splitAfterError: 4, duplicates: 0 });
    expect(rangeNotes(r, 31)).toEqual([
      "range split into 2 requests of up to 31 days",
      "Netic returned a server error for 4 window(s); each was split into shorter windows and retried",
    ]);
  });

  it("throws the original error naming the day when a single day still fails, and probes no further", async () => {
    const { client, requests } = splitClient((w) => (w.start <= "2026-09-15" && w.end >= "2026-09-15" ? 500 : undefined));
    const err = (await walkRange(client, "utilization", {}, "2026-09-10", "2026-09-23", { pageSize: 5000, maxRows: Infinity }).catch((e: unknown) => e)) as NeticApiError;
    expect(err).toBeInstanceOf(NeticApiError);
    expect(err.status).toBe(500);
    expect(err.message).toMatch(/Failed to fetch utilization/);
    expect(err.message).toMatch(/single day 2026-09-15, after 4 longer window\(s\) failed and were split; it cannot be split further/);
    expect(requests.at(-1)).toMatchObject({ start: "2026-09-15", end: "2026-09-15" });
    expect(requests.some((q) => q.start > "2026-09-15")).toBe(false);
  });

  it("never streams a row twice when a window fails after its first page", async () => {
    const { client } = splitClient((w) => (inclusiveDays(w.start, w.end) > 7 && w.page >= 2 ? 500 : undefined));
    const streamed: Row[] = [];
    const r = await walkRange(client, "utilization", {}, "2026-09-10", "2026-09-23", {
      pageSize: 5,
      maxRows: Infinity,
      onRows: (rows) => {
        streamed.push(...rows);
      },
    });
    expect(streamed.map(keyOf)).toEqual(rowsFor("2026-09-10", "2026-09-23").map(keyOf));
    expect(new Set(streamed.map(keyOf)).size).toBe(28);
    expect(r.rows).toEqual([]);
    expect(r).toMatchObject({ matched: 28, scanned: 28, totalRecords: 28, pages: 6, splitAfterError: 1, repeatsDropped: 5, duplicates: 0 });
    expect(rangeNotes(r, 31)).toEqual([
      "Netic returned a server error for 1 window(s); each was split into shorter windows and retried; 5 row(s) returned before an error were not repeated",
    ]);
  });

  it("keeps rows from a failed window's earlier pages, once, without onRows", async () => {
    const { client } = splitClient((w) => (inclusiveDays(w.start, w.end) > 7 && w.page >= 2 ? 500 : undefined));
    const r = await walkRange(client, "utilization", {}, "2026-09-10", "2026-09-23", { pageSize: 5, maxRows: Infinity });
    expect(r.rows.map(keyOf)).toEqual(rowsFor("2026-09-10", "2026-09-23").map(keyOf));
    expect(r.matched).toBe(28);
  });

  it("stops at maxRows partway through the split windows", async () => {
    const { client, requests } = splitClient(longerThan(7));
    const r = await walkRange(client, "utilization", {}, "2026-09-10", "2026-09-23", { pageSize: 5000, maxRows: 16 });
    expect(r.rows.map(keyOf)).toEqual(rowsFor("2026-09-10", "2026-09-17").map(keyOf));
    expect(r).toMatchObject({ matched: 16, hasMore: true, chunks: 2, chunksPlanned: 2 });
    expect(requests).toHaveLength(3);

    const early = splitClient(longerThan(7));
    const e = await walkRange(early.client, "utilization", {}, "2026-09-10", "2026-09-23", { pageSize: 5000, maxRows: 14 });
    expect(early.requests).toHaveLength(2);
    expect(e).toMatchObject({ matched: 14, hasMore: true, chunks: 1, chunksPlanned: 2, totalRecords: 14 });
    expect(rangeNotes(e, 31)[0]).toMatch(/stopped after 1, so totalRecords covers only those/);
  });

  it("splits a 502 after the client's retries, but not a 503", async () => {
    const bad = splitClient(longerThan(7, 502));
    const r = await walkRange(bad.client, "utilization", {}, "2026-09-10", "2026-09-23", { pageSize: 5000, maxRows: Infinity });
    expect(bad.requests).toHaveLength(5);
    expect(r).toMatchObject({ matched: 28, splitAfterError: 1 });

    const down = splitClient(longerThan(7, 503));
    await expect(walkRange(down.client, "utilization", {}, "2026-09-10", "2026-09-23", { pageSize: 5000, maxRows: Infinity })).rejects.toThrow(/503/);
    expect(down.requests).toHaveLength(3);
  });

  it.each([400, 401])("does not split a %s", async (status) => {
    const { client, requests } = splitClient(() => status);
    await expect(walkRange(client, "utilization", {}, "2026-09-10", "2026-09-23", { pageSize: 5000, maxRows: Infinity })).rejects.toThrow(new RegExp(`Netic API ${status}`));
    expect(requests).toHaveLength(1);
  });

  it("does not split a report without a per-request range limit", async () => {
    const requests: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      requests.push(String(input));
      return new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const client = new NeticClient({ tenant: "stl", token: "t", baseUrl: "https://example.test", timeoutMs: 1000, fetchImpl, sleep: async () => {} });
    await expect(
      walkRange(client, "interactions", { modality: "call", createdOnOrAfter: "2026-09-10", createdBefore: "2026-09-23" }, "2026-09-10", "2026-09-23", {
        pageSize: 5000,
        maxRows: Infinity,
      }),
    ).rejects.toThrow(/500/);
    expect(requests).toHaveLength(1);
  });
});

const INTERACTIONS = "/api/public/metrics/interactions";
const callParams = { modality: "call", createdOnOrAfter: "2026-11-01", createdBefore: "2026-11-30" };

/**
 * A fake interactions API over `total` invented rows. Later pages answer
 * sooner, so a concurrent walk sees them complete out of order. Tracks the
 * most requests in flight at once.
 */
function pagedClient(total: number, opts: { failPage?: number; delay?: (page: number) => number } = {}) {
  const requests: Array<{ page: number; pageSize: number }> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const page = Number(url.searchParams.get("page"));
    const pageSize = Number(url.searchParams.get("pageSize"));
    requests.push({ page, pageSize });
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise((r) => setTimeout(r, opts.delay ? opts.delay(page) : Math.max(1, 20 - page * 2)));
      if (page === opts.failPage) {
        return new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "content-type": "application/json" } });
      }
      const all = Array.from({ length: total }, (_, i) => ({ id: `r${i}`, odd: i % 2 === 1 ? "yes" : "no" }));
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const body = {
        data: all.slice((page - 1) * pageSize, page * pageSize),
        pagination: { page, pageSize, totalRecords: total, totalPages, hasMore: page < totalPages },
      };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    } finally {
      inFlight -= 1;
    }
  }) as typeof fetch;
  const client = new NeticClient({ tenant: "nash", token: "t", baseUrl: "https://example.test", timeoutMs: 5000, fetchImpl, sleep: async () => {} });
  return { client, requests, maxInFlight: () => maxInFlight };
}

const summary = (r: WalkResult) => ({ ids: r.rows.map((x) => x.id), matched: r.matched, scanned: r.scanned, totalRecords: r.totalRecords, pages: r.pages, hasMore: r.hasMore });

describe("walkPages clamps pageSize to the page cap", () => {
  it("sends pageSize 100 when asked for 5000 with include_transcript=ai", async () => {
    const { client, requests } = pagedClient(250);
    const r = await walkPages(client, INTERACTIONS, { ...callParams, include_transcript: "ai" }, { pageSize: 5000, maxRows: Infinity });
    expect(requests.map((q) => q.pageSize)).toEqual([100, 100, 100]);
    expect(r.matched).toBe(250);
  });

  it("sends pageSize 1000 with include_summary=true alone, and 5000 without either", async () => {
    const withSummary = pagedClient(10);
    await walkPages(withSummary.client, INTERACTIONS, { ...callParams, include_summary: true }, { pageSize: 5000, maxRows: Infinity });
    expect(withSummary.requests[0]?.pageSize).toBe(1000);
    const plain = pagedClient(10);
    await walkPages(plain.client, INTERACTIONS, callParams, { pageSize: 5000, maxRows: Infinity });
    expect(plain.requests[0]?.pageSize).toBe(5000);
  });
});

describe("walkPages with concurrency", () => {
  // 650 rows at pageSize 100: 7 pages, the last one half full.
  const walk = (concurrency: number, extra: { maxRows?: number; filter?: (r: Row) => boolean; onRows?: (rows: Row[]) => void } = {}) => {
    const fake = pagedClient(650);
    const result = walkPages(fake.client, INTERACTIONS, { ...callParams, include_transcript: "all" }, { pageSize: 100, maxRows: Infinity, concurrency, ...extra });
    return { fake, result };
  };

  it("returns the same rows in the same order, hasMore, scanned, and totalRecords as a sequential walk", async () => {
    const seq = walk(1);
    const par = walk(4);
    const [s, p] = await Promise.all([seq.result, par.result]);
    expect(summary(p)).toEqual(summary(s));
    expect(s).toMatchObject({ matched: 650, scanned: 650, totalRecords: 650, pages: 7, hasMore: false });
    expect(seq.fake.maxInFlight()).toBe(1);
    expect(par.fake.maxInFlight()).toBe(4);
    expect(par.fake.requests).toHaveLength(7);
  });

  it("never has more than concurrency requests in flight", async () => {
    for (const c of [2, 3, 6]) {
      const { fake, result } = walk(c);
      expect((await result).matched).toBe(650);
      expect(fake.maxInFlight()).toBe(c);
    }
  });

  it("defaults to 4 in flight at pageSize 1000 or less, and to 1 above", async () => {
    const small = pagedClient(650);
    await walkPages(small.client, INTERACTIONS, callParams, { pageSize: 100, maxRows: Infinity });
    expect(small.maxInFlight()).toBe(4);
    const big = pagedClient(12_000);
    await walkPages(big.client, INTERACTIONS, callParams, { pageSize: 5000, maxRows: Infinity });
    expect(big.maxInFlight()).toBe(1);
    expect(big.requests).toHaveLength(3);
  });

  it("stops early at maxRows, with the same result as a sequential walk", async () => {
    const seq = walk(1, { maxRows: 250 });
    const par = walk(4, { maxRows: 250 });
    const [s, p] = await Promise.all([seq.result, par.result]);
    expect(summary(p)).toEqual(summary(s));
    expect(p).toMatchObject({ matched: 250, scanned: 300, hasMore: true, pages: 3 });
    // 250 rows are certain once pages 1 to 3 are issued, so no later page is requested.
    expect(par.fake.requests.map((q) => q.page).sort()).toEqual([1, 2, 3]);
  });

  it("stops at a maxRows that ends exactly on a page boundary", async () => {
    const par = walk(4, { maxRows: 200 });
    const p = await par.result;
    expect(p).toMatchObject({ matched: 200, hasMore: true, pages: 2 });
    expect(par.fake.requests.map((q) => q.page).sort()).toEqual([1, 2]);
  });

  it("matches a sequential walk with a filter and maxRows, streaming in page order", async () => {
    const odd = (r: Row) => r.odd === "yes";
    const streamed: unknown[] = [];
    const seq = walk(1, { maxRows: 180, filter: odd });
    const par = walk(4, { maxRows: 180, filter: odd, onRows: (rows) => void streamed.push(...rows.map((r) => r.id)) });
    const [s, p] = await Promise.all([seq.result, par.result]);
    expect(streamed).toEqual(s.rows.map((r) => r.id));
    expect({ ...summary(p), ids: undefined }).toEqual({ ...summary(s), ids: undefined });
    expect(p).toMatchObject({ matched: 180, hasMore: true, pages: 4, scanned: 400 });
  });

  it("throws a failed page after keeping the pages before it, like a sequential walk", async () => {
    const fake = pagedClient(650, { failPage: 3 });
    const kept: unknown[] = [];
    const err = await walkPages(fake.client, INTERACTIONS, { ...callParams, include_transcript: "ai" }, {
      pageSize: 100,
      maxRows: Infinity,
      concurrency: 4,
      onRows: (rows) => void kept.push(...rows.map((r) => r.id)),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NeticApiError);
    expect(kept).toHaveLength(200);
  });
});

describe("walkPages with a time budget", () => {
  const transcripts = { ...callParams, include_transcript: "all" };
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `r${i}`);

  it("stops issuing pages at the deadline, takes the pages in flight, and returns contiguous rows", async () => {
    // 30 pages of 20 ms each; a 70 ms budget covers a few rounds of 4.
    const fake = pagedClient(3000, { delay: () => 20 });
    const r = await walkPages(fake.client, INTERACTIONS, transcripts, { pageSize: 100, maxRows: Infinity, concurrency: 4, deadline: Date.now() + 70 });
    expect(r.timedOut).toBe(true);
    expect(r.hasMore).toBe(true);
    expect(r.pages).toBeGreaterThan(1);
    expect(r.pages).toBeLessThan(30);
    expect(r.nextPage).toBe(r.pages + 1);
    expect(r.rows.map((x) => x.id)).toEqual(ids(r.pages * 100));
    expect(r.totalRecords).toBe(3000);
    // Every page requested was taken: nothing in flight was dropped, nothing past it was asked for.
    expect(fake.requests.map((q) => q.page).sort((a, b) => a - b)).toEqual(Array.from({ length: r.pages }, (_, i) => i + 1));
  });

  it("is not timed out when the walk finishes before the deadline", async () => {
    const fake = pagedClient(650);
    const r = await walkPages(fake.client, INTERACTIONS, transcripts, { pageSize: 100, maxRows: Infinity, concurrency: 4, deadline: Date.now() + 60_000 });
    expect(r).toMatchObject({ timedOut: false, hasMore: false, matched: 650 });
    expect(r.nextPage).toBeUndefined();
  });

  it("past hardDeadline drops a slow page and every page after it, even ones that arrived", async () => {
    // Page 3 hangs; pages 4 and 5 arrive quickly but come after the gap.
    const fake = pagedClient(1000, { delay: (page) => (page === 3 ? 2000 : 5) });
    const now = Date.now();
    const kept: unknown[] = [];
    const r = await walkPages(fake.client, INTERACTIONS, transcripts, {
      pageSize: 100,
      maxRows: Infinity,
      concurrency: 4,
      deadline: now + 10_000,
      hardDeadline: now + 150,
      onRows: (rows) => void kept.push(...rows.map((x) => x.id)),
    });
    expect(Date.now() - now).toBeLessThan(1500);
    expect(r).toMatchObject({ timedOut: true, hasMore: true, pages: 2, nextPage: 3, scanned: 200 });
    expect(kept).toEqual(ids(200));
    expect(fake.requests.map((q) => q.page)).toEqual(expect.arrayContaining([4, 5]));
  });

  it("walkRange reports where to resume", async () => {
    const fake = pagedClient(3000, { delay: () => 20 });
    const r = await walkRange(fake.client, "interactions", transcripts, "2026-11-01", "2026-11-30", {
      pageSize: 100,
      maxRows: Infinity,
      concurrency: 4,
      deadline: Date.now() + 70,
    });
    expect(r.timedOut).toBe(true);
    expect(r.hasMore).toBe(true);
    expect(r.resumeAt).toEqual({ start: "2026-11-01", end: "2026-11-30", page: r.pages + 1 });
    expect(r.rows).toHaveLength(r.pages * 100);
  });
});

describe("walkCursor", () => {
  /** A fake sms-consent API over `total` invented rows, cursor-paged. */
  function cursorClient(total = 7) {
    const requests: URLSearchParams[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      requests.push(url.searchParams);
      const limit = Number(url.searchParams.get("limit"));
      const from = url.searchParams.get("cursor") ? Number(url.searchParams.get("cursor")?.slice(1)) : 0;
      const data = Array.from({ length: Math.max(0, Math.min(limit, total - from)) }, (_, i) => ({ phoneNumber: `+1555555${String(from + i).padStart(4, "0")}` }));
      const hasMore = from + limit < total;
      const body = { data, pagination: { limit, hasMore, nextCursor: hasMore ? `c${from + limit}` : null } };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const client = new NeticClient({ tenant: "nash", token: "t", baseUrl: "https://example.test", timeoutMs: 1000, fetchImpl, sleep: async () => {} });
    return { client, requests };
  }

  it("follows nextCursor until hasMore is false", async () => {
    const { client, requests } = cursorClient();
    const r = await walkCursor(client, "/api/public/sms-consent", {}, { limit: 3, maxRows: Infinity });
    expect(r).toMatchObject({ hasMore: false, scanned: 7, pages: 3 });
    expect(r.rows).toHaveLength(7);
    expect(requests.map((q) => q.get("cursor"))).toEqual([null, "c3", "c6"]);
    expect(requests.every((q) => q.get("limit") === "3")).toBe(true);
  });

  it("honors maxRows mid-page and on a page boundary", async () => {
    const mid = cursorClient();
    const r = await walkCursor(mid.client, "/api/public/sms-consent", { updatedSince: "2026-11-01T00:00:00Z" }, { limit: 3, maxRows: 4 });
    expect(r).toMatchObject({ hasMore: true, scanned: 6, pages: 2 });
    expect(r.rows).toHaveLength(4);
    expect(mid.requests[0]?.get("updatedSince")).toBe("2026-11-01T00:00:00Z");

    const edge = cursorClient();
    const e = await walkCursor(edge.client, "/api/public/sms-consent", {}, { limit: 3, maxRows: 6 });
    expect(e).toMatchObject({ hasMore: true, scanned: 6, pages: 2 });

    const all = cursorClient(6);
    const a = await walkCursor(all.client, "/api/public/sms-consent", {}, { limit: 3, maxRows: 6 });
    expect(a).toMatchObject({ hasMore: false, scanned: 6, pages: 2 });
  });
});
