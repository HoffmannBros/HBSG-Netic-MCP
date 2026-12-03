import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { NeticRequestError, type NeticClient, type QueryParams } from "../client.js";
import { expandPathTokens } from "../config.js";
import type { AppContext } from "../context.js";
import { MODALITIES, REPORT_INFO, REPORTS, type Modality, type Report } from "../endpoints.js";
import { errorResult } from "../format.js";
import { dayWindow, tenantTimeZone } from "../timezone.js";

export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

/** Friendly names for the known slugs. Anything else shows its slug. */
export const TENANT_LABELS: Record<string, string> = {
  stl: "Hoffmann STL",
  nash: "Hoffmann NSH",
  blue: "Blue Sky",
  ferg: "Ferguson STL",
};

export function tenantArg(ctx: AppContext) {
  const names = ctx.tenantNames();
  const known = names.length > 0 ? `Configured: ${names.map((n) => (TENANT_LABELS[n] ? `${n} (${TENANT_LABELS[n]})` : n)).join(", ")}.` : "No tenants are configured yet.";
  return z
    .string()
    .min(1)
    .describe(`Netic tenant name. Required; there is no default. Ask the user which brand if they did not say. ${known}`);
}

export const startArg = z
  .string()
  .describe("Start date, YYYY-MM-DD, inclusive, tenant local time (createdOnOrAfter; startDate on utilization).");
export const endArg = z
  .string()
  .describe(
    "End date, YYYY-MM-DD, INCLUSIVE, tenant local time (createdBefore, which despite the name includes the day; endDate on utilization). For one day, end = start.",
  );

export const snapshotDateArg = z
  .string()
  .optional()
  .describe(
    "Utilization only. Point in time, as in the Utilization Board: rebuild the board as it stood at this moment (YYYY-MM-DD, tenant local, not in the future). Jobs, shifts, and bookings created, cancelled, or edited afterwards are left out. Alone it means the end of that day (the board's \"Use end of day\"). Omit for Live.",
  );
export const snapshotTimeArg = z
  .string()
  .optional()
  .describe("Utilization only. Time of the snapshot, HH:mm 24-hour, tenant local (MDT for Blue Sky, CDT for the others). Needs snapshot_date.");

/** Accepted spellings: the API's modalities plus "text", the transcript tools' source name, for inbound_text. */
export const MODALITY_INPUTS = [...MODALITIES, "text"] as const;
export type ModalityInput = (typeof MODALITY_INPUTS)[number];

export const modalityArg = z
  .enum(MODALITY_INPUTS)
  .describe(
    "Which interactions (this parameter is modality; there is no source parameter here): call (inbound calls to the AI agent), inbound_text (customers who texted in, including Google LSA message leads and web-form text-me leads; text is accepted as the same), or recapture_text (Netic texting back missed callers and abandoned leads).",
  );

/** The API modality for a modality argument: text means inbound_text. */
export function normalizeModality(m: ModalityInput): Modality;
export function normalizeModality(m: ModalityInput | undefined): Modality | undefined;
export function normalizeModality(m: ModalityInput | undefined): Modality | undefined {
  return m === "text" ? "inbound_text" : m;
}

/** Args with modality normalized (text to inbound_text), for handlers. */
export function withModality<T extends { modality?: ModalityInput | undefined }>(args: T): Omit<T, "modality"> & { modality?: Modality | undefined } {
  return { ...args, modality: normalizeModality(args.modality) };
}

export const reportArg = z
  .enum(REPORTS)
  .describe(
    "interactions (needs modality), scheduler_sessions, scheduler_bookings, tgl_bookings, referrer_bookings, outbound_calls, utilization (Utilization Board: % booked per business unit or group per day), or text_messages (one row per SMS sent or received: sent_at, sender customer, ai, or human_agent, agent_name, customer_phone, assistant_phone, interaction_id).",
  );

/** Count and export also take the derived scheduler_leads and outbound_scorecard_items reports. */
export const countReportArg = z
  .enum([...REPORTS, "scheduler_leads", "outbound_scorecard_items"])
  .describe(
    "interactions (needs modality), scheduler_sessions, scheduler_bookings, tgl_bookings, referrer_bookings, outbound_calls (human CSR calls, with the derived qa_* scorecard columns), utilization (Utilization Board: % booked per business unit or group per day), text_messages (one row per SMS sent or received: sent_at, sender customer, ai, or human_agent, agent_name for human_agent, customer_phone, assistant_phone, interaction_id; test conversations excluded), scheduler_leads (the dashboard's online scheduler leads export: identified sessions with bounce follow-up flags, as in netic_get_scheduler_leads; columns such as Booked, Furthest Stage Reached, Service, UTM Source, recovered), or outbound_scorecard_items (one row per applicable QA scorecard item of each outbound CSR call: call_placed_at, agent_name, agent_id, service_titan_call_id, job_id, section, item, score 0 to 1 or blank, reason).",
  );

export const fieldsArg = z
  .array(z.string().min(1))
  .min(1)
  .optional()
  .describe("Columns to return, in order. Omit for a sensible default set; the result lists every available column.");

export const whereArg = z
  .record(z.string(), z.union([z.string(), z.array(z.string())]))
  .optional()
  .describe(
    'Client-side equality filter by column, case-insensitive. An array matches any value; "" matches blank. Columns combine with AND, e.g. {"category":"Booked","trade":["HVAC","Plumbing"]}.',
  );

export const agentIdsArg = z
  .array(z.union([z.string().regex(/^\d+$/), z.number().int().positive()]))
  .optional()
  .describe("Outbound calls only: restrict to these ServiceTitan agent (CSR) ids.");

export const outputDirArg = z
  .string()
  .optional()
  .describe("Folder to write into. Defaults to the configured export folder. Supports ${HOME}, ${DOCUMENTS}, ${DESKTOP}, ${DOWNLOADS}.");

export const filenameArg = z
  .string()
  .optional()
  .describe("File name (extension optional). Defaults to a descriptive name. Existing files are never overwritten; a numeric suffix is added.");

export interface ReportArgs {
  start: string;
  end: string;
  modality?: Modality | undefined;
  agent_ids?: Array<string | number> | undefined;
  snapshot_date?: string | undefined;
  snapshot_time?: string | undefined;
  /** Interactions only: include_transcript ai or all (omitted for none). */
  transcript?: "ai" | "all" | undefined;
  /** Interactions only: include_summary=true. */
  summary?: boolean | undefined;
  /** Interactions with a text modality only: activitySince, ISO with an offset. */
  activity_since?: string | undefined;
}

/**
 * Query parameters for a report, in the API's own names. Date params carry
 * start and end as given; for a timestamp report (text_messages) use
 * reportRequest, which turns them into the half-open window.
 */
export function reportParams(report: Report, args: ReportArgs): QueryParams {
  const names = REPORT_INFO[report].dateParams;
  const params: QueryParams = { [names.start]: args.start, [names.end]: args.end };
  if (report === "interactions") {
    if (!args.modality) throw new NeticRequestError(`modality is required for interactions: ${MODALITIES.join(", ")}.`);
    params.modality = args.modality;
  }
  if (report === "outbound_calls" && args.agent_ids && args.agent_ids.length > 0) {
    params.agentId = args.agent_ids.map(String).join(",");
  }
  if (report === "utilization") {
    if (args.snapshot_date) params.snapshotDate = args.snapshot_date;
    if (args.snapshot_time) params.snapshotTime = args.snapshot_time;
  } else if (args.snapshot_date || args.snapshot_time) {
    throw new NeticRequestError("snapshot_date and snapshot_time apply only to the utilization report.");
  }
  if (report === "interactions") {
    if (args.transcript) params.include_transcript = args.transcript;
    if (args.summary) params.include_summary = "true";
    if (args.activity_since) params.activitySince = args.activity_since;
  } else if (args.transcript || args.summary || args.activity_since) {
    throw new NeticRequestError("include_transcript, include_summary, and activity_since apply only to the interactions report.");
  }
  return params;
}

export interface TimestampOverrides {
  /** ISO 8601 with an offset or Z; replaces the start of the window. */
  sent_at_or_after?: string | undefined;
  /** ISO 8601 with an offset or Z, exclusive; replaces the end of the window. */
  sent_before?: string | undefined;
}

export interface ReportRequest {
  params: QueryParams;
  /** What walkRange gets as start and end: the dates, or for a timestamp report the window's instants. */
  walkStart: string;
  walkEnd: string;
  /** Footer range text for a timestamp report; undefined for date reports. */
  range?: string | undefined;
  /** The window sent, for a timestamp report. */
  window?: { sentAtOrAfter: string; sentBefore: string } | undefined;
}

/**
 * reportParams plus the range to walk. A timestamp report (text_messages)
 * takes the tools' inclusive local dates as local midnight of start up to
 * local midnight after end, in the tenant's time zone, or explicit ISO
 * overrides. Its window goes to walkRange as is: such a report has no
 * maxRangeDays, so it is never split or halved by days.
 */
export async function reportRequest(
  client: NeticClient,
  report: Report,
  args: Omit<ReportArgs, "start" | "end"> & TimestampOverrides & { start?: string | undefined; end?: string | undefined },
): Promise<ReportRequest> {
  const info = REPORT_INFO[report];
  if (info.dateKind !== "timestamp") {
    if (args.sent_at_or_after || args.sent_before) throw new NeticRequestError("sent_at_or_after and sent_before apply only to text messages.");
    if (args.start === undefined || args.end === undefined) throw new NeticRequestError("start and end are required (YYYY-MM-DD, both inclusive).");
    const params = reportParams(report, { ...args, start: args.start, end: args.end });
    return { params, walkStart: args.start, walkEnd: args.end };
  }
  let from = args.sent_at_or_after;
  let to = args.sent_before;
  if (from === undefined || to === undefined) {
    const startDate = args.start ?? (from === undefined ? undefined : args.end);
    const endDate = args.end ?? (to === undefined ? undefined : args.start);
    if (from === undefined && args.start === undefined) throw new NeticRequestError("start (YYYY-MM-DD) or sent_at_or_after (ISO with an offset) is required.");
    if (to === undefined && args.end === undefined) throw new NeticRequestError("end (YYYY-MM-DD, inclusive) or sent_before (ISO with an offset, exclusive) is required.");
    const zone = await tenantTimeZone(client);
    const w = dayWindow(zone, startDate ?? endDate!, endDate ?? startDate!);
    from ??= w.sentAtOrAfter;
    to ??= w.sentBefore;
  }
  const params = reportParams(report, { ...args, start: from, end: to });
  params[info.dateParams.start] = from;
  params[info.dateParams.end] = to;
  return {
    params,
    walkStart: from,
    walkEnd: to,
    range: `sent at or after ${from}, before ${to}`,
    window: { sentAtOrAfter: from, sentBefore: to },
  };
}

export function resolveOutputDir(ctx: AppContext, override?: string): string {
  return override && override.trim() ? expandPathTokens(override) : ctx.config.outputDir;
}

export function withExtension(name: string, ext: string): string {
  return name.toLowerCase().endsWith(`.${ext}`) ? name : `${name}.${ext}`;
}

/** Wrap a handler so thrown errors become isError results with useful text. */
export function guarded<A>(fn: (args: A) => Promise<CallToolResult>): (args: A) => Promise<CallToolResult> {
  return async (args) => {
    try {
      return await fn(args);
    } catch (err) {
      return errorResult(err);
    }
  };
}
