import { setTimeout as sleepFor } from "node:timers/promises";
import { DateError, inclusiveDays, instantWindowViolation, isIsoDate, isIsoInstant, latestDateAnywhere, rangeViolation } from "./dates.js";
import {
  ACTIVITY_SINCE_MAX_DAYS,
  CREATED_DATE_PARAMS,
  INTERACTIONS_PATH,
  MODALITIES,
  PATH_PREFIX,
  REPORT_INFO,
  SMS_CONSENT_PATH,
  TEXT_MESSAGES_PATH,
  TEXT_MODALITIES,
  UTILIZATION_PATH,
  type ReportInfo,
} from "./endpoints.js";

export { SMS_CONSENT_PATH };

export type QueryParams = Record<string, string | number | boolean | undefined>;
export type Row = Record<string, unknown>;

export interface Pagination {
  page: number;
  pageSize: number;
  totalRecords: number;
  totalPages: number;
  hasMore: boolean;
}

/**
 * Every report endpoint answers with this envelope. Utilization adds
 * `timeZone` and `snapshotAt` beside it.
 */
export interface Envelope<T = Row> {
  data: T[];
  pagination: Pagination;
  [extra: string]: unknown;
}

export const MAX_PAGE_SIZE = 5000;
/** Interactions with include_transcript=ai|all (live 2026-12-02: 101 is a 400 naming maxPageSize 100). */
export const TRANSCRIPT_PAGE_CAP = 100;
/** Interactions with include_summary=true and no transcript (spec v1.4.0). */
export const SUMMARY_PAGE_CAP = 1000;

const INCLUDE_TRANSCRIPT_VALUES = ["ai", "all"] as const;

function paramText(value: string | number | boolean | undefined): string | undefined {
  return value === undefined ? undefined : String(value);
}

/** What sets the page cap for this request, or undefined when it is MAX_PAGE_SIZE. */
function pageCapReason(path: string, params: QueryParams): { cap: number; param: string } | undefined {
  if (path !== INTERACTIONS_PATH) return undefined;
  const transcript = paramText(params.include_transcript);
  if (transcript === "ai" || transcript === "all") return { cap: TRANSCRIPT_PAGE_CAP, param: `include_transcript=${transcript}` };
  if (paramText(params.include_summary) === "true") return { cap: SUMMARY_PAGE_CAP, param: "include_summary=true" };
  return undefined;
}

/**
 * Largest pageSize the API accepts for this request: 100 on interactions with
 * include_transcript ai or all, 1000 with include_summary=true alone, else
 * MAX_PAGE_SIZE. Walkers clamp to it, so callers may ask for more.
 */
export function pageCapFor(path: string, params: QueryParams): number {
  return pageCapReason(path, params)?.cap ?? MAX_PAGE_SIZE;
}

const INFO_BY_PATH = new Map<string, ReportInfo>(Object.values(REPORT_INFO).map((r) => [r.path, r]));
const OUTBOUND_PATH = REPORT_INFO.outbound_calls.path;
const SCHEDULER_BOOKINGS_PATH = REPORT_INFO.scheduler_bookings.path;

export class NeticApiError extends Error {
  override name = "NeticApiError";
  constructor(
    readonly status: number,
    readonly apiError: string,
    readonly tenant: string,
    readonly path: string,
    readonly hint: string,
    readonly details: Array<{ field?: string; message?: string }> = [],
    readonly apiHint?: string,
  ) {
    const parts = [`Netic API ${status} for tenant ${tenant} on ${path}: ${apiError}`];
    if (details.length > 0) {
      parts.push(`Details: ${details.map((d) => `${d.field ?? "?"}: ${d.message ?? "?"}`).join("; ")}.`);
    }
    if (apiHint) parts.push(`Netic hint: ${apiHint}`);
    if (hint) parts.push(hint);
    super(parts.join(" "));
  }
}

/** Refused locally: a request the MCP must never send, or one the API is certain to reject. */
export class NeticRequestError extends Error {
  override name = "NeticRequestError";
}

export class NeticConfigError extends Error {
  override name = "NeticConfigError";
}

/**
 * The same tenant token authorizes `/api/public/metrics/web/leads`, which
 * submits real leads. Everything under `web` is refused, as is anything
 * outside the metrics prefix (except exactly SMS_CONSENT_PATH) or anything
 * that could be normalized into a different path by the URL parser.
 */
export function assertAllowedPath(path: string): void {
  if (path === SMS_CONSENT_PATH) return;
  if (!path.startsWith(PATH_PREFIX)) {
    throw new NeticRequestError(`Path must start with ${PATH_PREFIX} (or be exactly ${SMS_CONSENT_PATH}); got "${path}".`);
  }
  if (/[?#%\\]/.test(path) || path.includes("//") || /(^|\/)\.\.?(\/|$)/.test(path)) {
    throw new NeticRequestError(`Path "${path}" contains characters that are not allowed. Pass query parameters separately.`);
  }
  if (/\/web(\/|$)/i.test(path)) {
    throw new NeticRequestError(
      "Refused: /api/public/metrics/web/* is the web-leads endpoint, which submits real leads. This MCP is read-only and never calls it.",
    );
  }
}

function hintFor(status: number, tenant: string, path: string, params: QueryParams = {}): string {
  switch (status) {
    case 401:
      return `The token for tenant "${tenant}" was rejected. Check it in Claude Desktop under Settings, Extensions, Netic, or in .env as NETIC_TENANT_${tenant.toUpperCase().replace(/-/g, "_")}_TOKEN.`;
    case 400:
      if (path === UTILIZATION_PATH) {
        return "Check startDate and endDate (YYYY-MM-DD, both inclusive, at most 31 days), snapshotDate (not in the future), snapshotTime (HH:mm, needs snapshotDate), page, and pageSize (1 to 5000).";
      }
      if (path === TEXT_MESSAGES_PATH) {
        return "Check sentAtOrAfter and sentBefore: ISO 8601 timestamps with an offset or Z (e.g. 2026-11-01T00:00:00-05:00), a half-open window [sentAtOrAfter, sentBefore) with sentBefore later; a bare date is rejected. Also page and pageSize (1 to 5000).";
      }
      if (path === SMS_CONSENT_PATH) {
        return "Check updatedSince (ISO 8601 timestamp), phoneNumber (E.164, e.g. +15555550100), serviceTitanCustomerId (an integer), cursor (from the previous page's pagination.nextCursor), and limit (1 to 5000).";
      }
      if (path === INTERACTIONS_PATH && params.activitySince !== undefined) {
        return `activitySince works only with modality inbound_text or recapture_text, must be an ISO 8601 timestamp with an offset or Z, and needs a creation window (createdOnOrAfter to createdBefore, inclusive) of at most ${ACTIVITY_SINCE_MAX_DAYS} days. Narrow the window or drop activitySince.`;
      }
      if (path === INTERACTIONS_PATH) {
        return `Check the dates (YYYY-MM-DD, both inclusive), modality, page, and pageSize (1 to 5000; at most ${TRANSCRIPT_PAGE_CAP} with include_transcript=ai or all, ${SUMMARY_PAGE_CAP} with include_summary=true).`;
      }
      return "Check the dates (YYYY-MM-DD, both inclusive), modality, page, and pageSize (1 to 5000).";
    case 404:
      return "That path does not exist. The report endpoints are listed in netic_api_call's description.";
    case 429:
      return "Netic is rate limiting. Wait a minute and retry with fewer, larger pages.";
    case 500:
      if (path === SCHEDULER_BOOKINGS_PATH) {
        return "Netic's scheduler-bookings export runs 9 to 16 seconds per request whatever the range, and Netic returns 500 past about 15 seconds; it was already retried. Try again in a minute, or use scheduler_sessions (booked sessions carry booked_job_id) as a stand-in.";
      }
      if (path === UTILIZATION_PATH) {
        // Live 2026-11-05 and 2026-11-11: some multi-day windows 500 every time while each half returns 200.
        return "Netic's utilization endpoint returns 500 for some multi-day windows even though each shorter part succeeds, and a plain retry gets the same 500. netic_get_utilization, netic_count, and netic_export split such windows in half and retry automatically (not with an explicit page); with netic_api_call or page, halve the date range and retry each half.";
      }
      return "Netic had a server error. Retry, or use a shorter date range.";
    case 502:
    case 503:
    case 504:
      return "Netic had a server error. Retry, or use a shorter date range.";
    default:
      return "";
  }
}

async function parseErrorBody(res: Response): Promise<{ error: string; details: Array<{ field?: string; message?: string }>; hint?: string }> {
  const text = await res.text().catch(() => "");
  try {
    const parsed = JSON.parse(text) as { error?: unknown; message?: unknown; details?: unknown; hint?: unknown };
    const error = [parsed.error, parsed.message].filter((v): v is string => typeof v === "string" && v !== "").join(": ");
    const details = Array.isArray(parsed.details) ? (parsed.details as Array<{ field?: string; message?: string }>) : [];
    const out: { error: string; details: Array<{ field?: string; message?: string }>; hint?: string } = {
      error: error || res.statusText || `HTTP ${res.status}`,
      details,
    };
    if (typeof parsed.hint === "string") out.hint = parsed.hint;
    return out;
  } catch {
    return { error: text.trim().slice(0, 500) || res.statusText || `HTTP ${res.status}`, details: [] };
  }
}

function intParam(value: string | number | boolean | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) ? n : Number.NaN;
}

export function isEnvelope(value: unknown): value is Envelope {
  if (!value || typeof value !== "object") return false;
  const v = value as { data?: unknown; pagination?: unknown };
  return Array.isArray(v.data) && !!v.pagination && typeof v.pagination === "object";
}

export interface ClientOptions {
  tenant: string;
  token: string;
  baseUrl: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
}

/** One client per tenant. GET only. */
export class NeticClient {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxAttempts: number;
  /** Requests actually sent during this process, including retries. */
  requestCount = 0;

  constructor(private readonly opts: ClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => sleepFor(ms));
    this.maxAttempts = opts.maxAttempts ?? 3;
  }

  get tenant(): string {
    return this.opts.tenant;
  }

  buildUrl(path: string, params: QueryParams = {}): string {
    const base = new URL(`${this.opts.baseUrl}/`);
    const url = new URL(path, base);
    if (url.origin !== base.origin || url.pathname !== path) {
      throw new NeticRequestError(`Path "${path}" does not resolve to itself under ${base.origin}.`);
    }
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue;
      url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  /**
   * Reject a request the API is certain to refuse, before it is sent. Also
   * forces `format=json` on outbound calls and texts/messages, which default
   * to CSV, and stringifies a boolean include_summary.
   */
  preflight(path: string, params: QueryParams): QueryParams {
    assertAllowedPath(path);
    const out: QueryParams = { ...params };
    const info = INFO_BY_PATH.get(path);
    const names = info?.dateParams ?? CREATED_DATE_PARAMS;
    const start = paramText(out[names.start]);
    const end = paramText(out[names.end]);
    if (info?.dateKind === "timestamp") {
      const violation = instantWindowViolation(start, end, names);
      if (violation) throw new DateError(violation);
    } else if (info || start !== undefined || end !== undefined) {
      const violation = rangeViolation(start, end, names);
      if (violation) throw new DateError(violation);
      if (info?.maxRangeDays && start !== undefined && end !== undefined && inclusiveDays(start, end) > info.maxRangeDays) {
        throw new DateError(
          `${info.label} allow at most ${info.maxRangeDays} days per request (inclusive); ${start} to ${end} is ${inclusiveDays(start, end)}. The typed tools split longer ranges automatically.`,
        );
      }
    }
    if (path === UTILIZATION_PATH) checkSnapshot(out);
    if (path === INTERACTIONS_PATH) checkInteractionParams(out);
    else if (out.activitySince !== undefined) {
      throw new NeticRequestError("activitySince applies only to interactions with modality inbound_text or recapture_text.");
    }
    const page = intParam(out.page);
    if (page !== undefined && !(page >= 1)) throw new NeticRequestError(`page must be an integer of 1 or more; got ${String(out.page)}.`);
    const pageSize = intParam(out.pageSize);
    if (pageSize !== undefined && !(pageSize >= 1 && pageSize <= MAX_PAGE_SIZE)) {
      throw new NeticRequestError(`pageSize must be an integer from 1 to ${MAX_PAGE_SIZE}; got ${String(out.pageSize)}.`);
    }
    const capped = pageCapReason(path, out);
    if (capped && pageSize !== undefined && pageSize > capped.cap) {
      throw new NeticRequestError(`pageSize ${pageSize} is over the cap of ${capped.cap} that ${capped.param} sets; use pageSize ${capped.cap} or less.`);
    }
    if (path === SMS_CONSENT_PATH) {
      const limit = intParam(out.limit);
      if (limit !== undefined && !(limit >= 1 && limit <= MAX_PAGE_SIZE)) {
        throw new NeticRequestError(`limit must be an integer from 1 to ${MAX_PAGE_SIZE}; got ${String(out.limit)}.`);
      }
    }
    if (path === OUTBOUND_PATH || path === TEXT_MESSAGES_PATH) out.format = "json";
    return out;
  }

  /** The only way a request leaves this process. Anything but GET throws. */
  async request<T = unknown>(method: string, path: string, params: QueryParams = {}): Promise<T> {
    if (method.toUpperCase() !== "GET") {
      throw new NeticRequestError(`Refused ${method}: the Netic MCP is GET only.`);
    }
    const finalParams = this.preflight(path, params);
    const url = this.buildUrl(path, finalParams);
    let attempt = 0;
    for (;;) {
      attempt += 1;
      this.requestCount += 1;
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method: "GET",
          headers: { Authorization: `Bearer ${this.opts.token}`, Accept: "application/json" },
          signal: AbortSignal.timeout(this.opts.timeoutMs),
        });
      } catch (err) {
        if (attempt < this.maxAttempts) {
          await this.sleep(backoffMs(attempt));
          continue;
        }
        const reason = err instanceof Error ? err.message : String(err);
        throw new NeticApiError(0, `Network error: ${reason}`, this.tenant, path, "Check the connection and retry.");
      }

      if (res.ok) {
        const type = res.headers.get("content-type") ?? "";
        if (!/json/i.test(type)) {
          const body = (await res.text().catch(() => "")).slice(0, 200);
          throw new NeticApiError(res.status, `Expected JSON but got ${type || "no content type"}: ${body}`, this.tenant, path, "");
        }
        return (await res.json()) as T;
      }

      const body = await parseErrorBody(res);
      const retryAfterRaw = res.headers.get("retry-after");
      const retryAfter = retryAfterRaw && /^\d+$/.test(retryAfterRaw) ? Number(retryAfterRaw) : undefined;
      const error = new NeticApiError(res.status, body.error, this.tenant, path, hintFor(res.status, this.tenant, path, finalParams), body.details, body.hint);
      if (res.status === 429 && attempt === 1 && retryAfter !== undefined && retryAfter <= 60) {
        await this.sleep(retryAfter * 1000);
        continue;
      }
      // Scheduler bookings 500 when Netic's own ~15 s query timeout trips, and
      // a retry often lands (live 2026-09-25). Other 500s are not retried.
      const transient = res.status === 502 || res.status === 503 || res.status === 504 || (res.status === 500 && path === SCHEDULER_BOOKINGS_PATH);
      if (transient && attempt < this.maxAttempts) {
        await this.sleep(retryAfter !== undefined ? retryAfter * 1000 : backoffMs(attempt));
        continue;
      }
      throw error;
    }
  }

  get<T = unknown>(path: string, params: QueryParams = {}): Promise<T> {
    return this.request<T>("GET", path, params);
  }

  /** GET one page of a report endpoint and check the envelope. */
  async getPage(path: string, params: QueryParams): Promise<Envelope> {
    const body = await this.get<unknown>(path, params);
    if (!isEnvelope(body)) {
      throw new NeticApiError(200, "Response is not the {data, pagination} envelope the spec promises.", this.tenant, path, "");
    }
    return body;
  }
}

/**
 * Interactions: modality, include_transcript, include_summary (a boolean is
 * stringified in place), and activitySince (spec v1.4.0, live 2026-12-02).
 * Dates were already checked as an inclusive range.
 */
function checkInteractionParams(params: QueryParams): void {
  const modality = paramText(params.modality);
  if (!modality || !(MODALITIES as readonly string[]).includes(modality)) {
    throw new NeticRequestError(`modality is required on interactions and must be one of ${MODALITIES.join(", ")}.`);
  }
  const transcript = paramText(params.include_transcript);
  if (transcript !== undefined && !(INCLUDE_TRANSCRIPT_VALUES as readonly string[]).includes(transcript)) {
    throw new NeticRequestError(`include_transcript must be ai or all (omit it for no transcript); got "${transcript}".`);
  }
  if (typeof params.include_summary === "boolean") params.include_summary = String(params.include_summary);
  const summary = paramText(params.include_summary);
  if (summary !== undefined && summary !== "true" && summary !== "false") {
    throw new NeticRequestError(`include_summary must be true or false; got "${summary}".`);
  }
  const since = paramText(params.activitySince);
  if (since === undefined) return;
  if (!(TEXT_MODALITIES as readonly string[]).includes(modality)) {
    throw new NeticRequestError(`activitySince works only with modality ${TEXT_MODALITIES.join(" or ")}; got ${modality}.`);
  }
  if (!isIsoInstant(since)) {
    throw new DateError(`activitySince "${since}" must be an ISO 8601 timestamp with an offset or Z, e.g. 2026-11-20T15:00:00Z.`);
  }
  const start = paramText(params.createdOnOrAfter);
  const end = paramText(params.createdBefore);
  if (start !== undefined && end !== undefined && inclusiveDays(start, end) > ACTIVITY_SINCE_MAX_DAYS) {
    throw new DateError(
      `With activitySince the creation window may span at most ${ACTIVITY_SINCE_MAX_DAYS} days (inclusive); ${start} to ${end} is ${inclusiveDays(start, end)}. Move createdOnOrAfter later.`,
    );
  }
}

/** snapshotDate and snapshotTime on utilization, as the API validates them (live 2026-09-25). */
function checkSnapshot(params: QueryParams): void {
  const date = params.snapshotDate === undefined ? undefined : String(params.snapshotDate);
  const time = params.snapshotTime === undefined ? undefined : String(params.snapshotTime);
  if (time !== undefined && date === undefined) {
    throw new DateError("snapshotTime needs snapshotDate. Omit both for the live board, or pass the date alone for the end of that day.");
  }
  if (time !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new DateError(`snapshotTime "${time}" must be HH:mm on a 24-hour clock, e.g. 08:00 or 16:30, in the tenant's local time.`);
  }
  if (date !== undefined) {
    if (!isIsoDate(date)) throw new DateError(`snapshotDate "${date}" is not a real date in YYYY-MM-DD form.`);
    if (date > latestDateAnywhere()) throw new DateError(`snapshotDate ${date} is in the future. A snapshot is the board as it stood at a past moment.`);
  }
}

function backoffMs(attempt: number): number {
  return Math.min(8000, 500 * 2 ** (attempt - 1));
}
