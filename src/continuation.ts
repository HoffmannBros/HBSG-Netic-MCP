/**
 * Running totals for netic_search_call_transcripts across calls that each stop
 * at the time budget. The token carries the counts so far and a key of the
 * search it belongs to, so the caller never adds counts or group breakdowns by
 * hand, and a token cannot be applied to a different search by mistake. It is
 * opaque base64url JSON: no customer data, only counts and column values used
 * for grouping (category, reason, agent_name, and the like).
 */
import { createHash } from "node:crypto";
import { NeticRequestError } from "./client.js";

export interface RunningTotal {
  /** The first call's start date: the running total covers start..through. */
  start: string;
  /** The day the next call must start at. */
  next: string;
  matched: number;
  /** Calls with a transcript searched. */
  searched: number;
  /** Calls read from Netic (after where). */
  scanned: number;
  /** Calls the API reported for each call's range, first call only (the whole range). */
  totalRecords: number;
  /** Tool calls so far, including the one that issued the token. */
  calls: number;
  /** Seconds spent so far across calls. */
  seconds: number;
  groups: Array<{ values: string[]; count: number }>;
}

interface Payload extends RunningTotal {
  v: 1;
  key: string;
}

/** A stable key for everything that defines a search except its start date. */
export function searchKey(parts: Record<string, unknown>): string {
  const sorted = Object.fromEntries(Object.entries(parts).sort(([a], [b]) => a.localeCompare(b)));
  return createHash("sha256").update(JSON.stringify(sorted)).digest("base64url").slice(0, 16);
}

export function encodeToken(total: RunningTotal, key: string): string {
  const payload: Payload = { v: 1, key, ...total };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/**
 * The running total in a token, after checking it belongs to this search and
 * that the call starts where the last one stopped.
 */
export function decodeToken(token: string, key: string, start: string): RunningTotal {
  let payload: Payload;
  try {
    payload = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as Payload;
  } catch {
    throw new NeticRequestError("continue_token is not a token from netic_search_call_transcripts; pass continueWith.token from the previous result unchanged.");
  }
  if (!payload || payload.v !== 1 || typeof payload.key !== "string" || !Array.isArray(payload.groups)) {
    throw new NeticRequestError("continue_token is not a token from netic_search_call_transcripts; pass continueWith.token from the previous result unchanged.");
  }
  if (payload.key !== key) {
    throw new NeticRequestError(
      "continue_token belongs to a different search: tenant, source, query, match, regex, speaker, where, group_by, modality, agent_ids, and end must be the same as in the call that returned it. Start over without continue_token, or repeat that call's arguments.",
    );
  }
  if (payload.next !== start) {
    throw new NeticRequestError(`continue_token continues from ${payload.next}; call with start=${payload.next} (got start=${start}).`);
  }
  const { v: _v, key: _k, ...total } = payload;
  return total;
}
