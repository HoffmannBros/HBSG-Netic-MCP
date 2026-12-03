import { NeticRequestError, type NeticClient } from "./client.js";
import { DateError, addDays, rangeViolation } from "./dates.js";
import { UTILIZATION_PATH } from "./endpoints.js";

/**
 * Tenant time zones, read from the utilization envelope's `timeZone`, which is
 * the only place the API states one (live 2026-09-25 and 2026-12-02: blue is
 * America/Denver; stl, nash, and ferg America/Chicago). Not hardcoded, so a
 * new tenant needs no code change. One request per client per process.
 */
const zones = new WeakMap<NeticClient, Promise<string>>();

function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || value === "") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** The tenant's IANA time zone, cached per client. Throws NeticRequestError when it cannot be learned. */
export function tenantTimeZone(client: NeticClient): Promise<string> {
  const cached = zones.get(client);
  if (cached) return cached;
  const today = new Date().toISOString().slice(0, 10);
  const lookup = (async () => {
    let zone: unknown;
    try {
      const env = await client.getPage(UTILIZATION_PATH, { startDate: today, endDate: today, pageSize: 1 });
      zone = env.timeZone;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new NeticRequestError(
        `Could not learn tenant ${client.tenant}'s time zone from the utilization endpoint (${reason}). Pass explicit timestamps with an offset instead, e.g. 2026-11-01T00:00:00-05:00.`,
      );
    }
    if (!isTimeZone(zone)) {
      throw new NeticRequestError(
        `The utilization endpoint gave no usable time zone for tenant ${client.tenant}. Pass explicit timestamps with an offset instead, e.g. 2026-11-01T00:00:00-05:00.`,
      );
    }
    return zone;
  })();
  zones.set(client, lookup);
  // A failure is not cached: the next call asks again.
  lookup.catch(() => {
    if (zones.get(client) === lookup) zones.delete(client);
  });
  return lookup;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Minutes the zone is ahead of UTC at this instant (Chicago in November: -360). */
function offsetMinutes(timeZone: string, instant: number): number {
  const parts = Object.fromEntries(formatterFor(timeZone).formatToParts(new Date(instant)).map((p) => [p.type, p.value]));
  const wall = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  return Math.round((wall - Math.floor(instant / 1000) * 1000) / 60_000);
}

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/**
 * Local midnight starting `date` (YYYY-MM-DD) in `timeZone`, as an ISO string
 * with the offset in force at that instant. Where midnight does not exist (a
 * zone that springs forward at 00:00), the first instant of the day.
 */
export function localMidnight(timeZone: string, date: string): string {
  const wall = Date.parse(`${date}T00:00:00Z`);
  let offset = offsetMinutes(timeZone, wall);
  let instant = wall - offset * 60_000;
  const second = offsetMinutes(timeZone, instant);
  if (second !== offset) {
    const retry = wall - second * 60_000;
    // Use the later offset only if it maps back to this midnight; otherwise midnight is skipped.
    if (offsetMinutes(timeZone, retry) === second) {
      offset = second;
      instant = retry;
    } else {
      offset = second;
    }
  }
  const local = new Date(instant + offset * 60_000).toISOString().slice(0, 19);
  return `${local}${formatOffset(offset)}`;
}

/**
 * An inclusive YYYY-MM-DD range in the tenant's local time as the half-open
 * timestamp window texts/messages takes: local midnight of `start` to local
 * midnight of the day after `end`, each with its own offset (DST safe).
 */
export function dayWindow(timeZone: string, start: string, end: string): { sentAtOrAfter: string; sentBefore: string } {
  const violation = rangeViolation(start, end, { start: "start", end: "end" });
  if (violation) throw new DateError(violation);
  if (!isTimeZone(timeZone)) throw new DateError(`"${timeZone}" is not an IANA time zone.`);
  return { sentAtOrAfter: localMidnight(timeZone, start), sentBefore: localMidnight(timeZone, addDays(end, 1)) };
}

/** A UTC instant string such as 2026-12-01T16:48:58.590Z or +00:00 (not a date, not a local time with another offset). */
const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|\+00:00)$/;

/**
 * The same instant as local wall time in `timeZone` with its offset, e.g.
 * 2026-12-01T16:48:58.590Z in America/Denver is 2026-12-01T09:48:58.590-07:00.
 * Anything that is not a UTC instant string comes back unchanged.
 */
export function toLocalInstant(value: unknown, timeZone: string): unknown {
  if (typeof value !== "string" || !UTC_INSTANT.test(value)) return value;
  const instant = Date.parse(value);
  if (Number.isNaN(instant)) return value;
  const offset = offsetMinutes(timeZone, instant);
  const iso = new Date(instant + offset * 60_000).toISOString();
  const frac = /\.(\d+)(Z|\+00:00)$/.exec(value);
  const wall = frac ? iso.slice(0, 23) : iso.slice(0, 19);
  return `${wall}${formatOffset(offset)}`;
}

/** Rewrite every top-level UTC instant in each row to tenant-local time (same instant, local offset). */
export function localizeRows<T extends Record<string, unknown>>(rows: T[], timeZone: string): T[] {
  return rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) out[k] = toLocalInstant(v, timeZone);
    return out as T;
  });
}
