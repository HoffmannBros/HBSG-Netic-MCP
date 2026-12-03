import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Row } from "../client.js";
import type { AppContext } from "../context.js";
import { REPORT_INFO, type Modality, type Report } from "../endpoints.js";
import { footer, markdownTable, textResult, warningLines } from "../format.js";
import { rangeNotes, singleRangePage, walkRange } from "../paging.js";
import { RowScan, columnWarnings, inlineColumns, modalityWarning, project, stripTranscripts, type Where } from "../rows.js";
import { localizeRows, tenantTimeZone } from "../timezone.js";
import { scorecardItems } from "../scorecard.js";
import { namePredicate, utilizationNotes, withBoardCell } from "../utilization.js";
import {
  READ_ONLY,
  agentIdsArg,
  endArg,
  fieldsArg,
  guarded,
  modalityArg,
  withModality,
  reportRequest,
  snapshotDateArg,
  snapshotTimeArg,
  startArg,
  tenantArg,
  whereArg,
} from "./common.js";

const maxRowsArg = z
  .number()
  .int()
  .min(1)
  .max(5000)
  .default(500)
  .describe("Rows to return inline, fetched across as many pages as needed. Default 500. For totals use netic_count; for everything use netic_export.");
const pageArg = z.number().int().min(1).optional().describe("Fetch only this page (1-based) instead of auto-paging. Pair with page_size.");
const pageSizeArg = z.number().int().min(1).max(5000).optional().describe("Rows per page when page is set, 1 to 5000. Default 100.");

interface CommonArgs {
  tenant: string;
  /** Optional only on text messages, where sent_at_or_after and sent_before can replace them. */
  start?: string | undefined;
  end?: string | undefined;
  fields?: string[] | undefined;
  where?: Where | undefined;
  max_rows: number;
  page?: number | undefined;
  page_size?: number | undefined;
  modality?: Modality | undefined;
  agent_ids?: Array<string | number> | undefined;
  /** Outbound calls: a boolean. Interactions: none, ai, or all. */
  include_transcript?: boolean | "none" | "ai" | "all" | undefined;
  include_summary?: boolean | undefined;
  activity_since?: string | undefined;
  include_scorecard?: boolean | undefined;
  snapshot_date?: string | undefined;
  snapshot_time?: string | undefined;
  sent_at_or_after?: string | undefined;
  sent_before?: string | undefined;
  local_times?: boolean | undefined;
}

/** Interaction columns the API adds only when asked, shown inline after the defaults when present. */
/** What the footer says about UTC timestamps, per report, when local_times is off. */
const TIMESTAMP_NOTE: Partial<Record<Report, string>> = {
  interactions: "date and dateTime are tenant local; updatedAt, lastActivityAt, and the last*MessageAt columns are UTC (Z); pass local_times=true for local",
  text_messages: "sent_at is UTC (Z) though the days asked for are local; pass local_times=true for local",
  outbound_calls: "timestamps ending in Z are UTC; pass local_times=true for local",
  scheduler_sessions: "timestamps ending in Z are UTC; pass local_times=true for local",
  scheduler_bookings: "timestamps ending in Z are UTC; pass local_times=true for local",
};

const localTimesArg = z
  .boolean()
  .default(false)
  .describe(
    "Convert every UTC timestamp (ending in Z) in the rows to the tenant's local time with its offset, e.g. 2026-12-01T16:48:58.590Z becomes 2026-12-01T10:48:58.590-06:00 in Chicago. Same instant, so sorting and comparisons still work. Default false (Netic's values as sent).",
  );

const ASKED_INTERACTION_COLUMNS = ["transcript", "postTransferTranscript", "callSummary", "callSummaryIncludesHumanLeg", "callSummaryUpdatedAt"];

async function runReport(ctx: AppContext, report: Report, args: CommonArgs, extraFilter?: (row: Row) => boolean) {
  const client = ctx.clientFor(args.tenant);
  const info = REPORT_INFO[report];
  const transcript = typeof args.include_transcript === "string" && args.include_transcript !== "none" ? args.include_transcript : undefined;
  const before = client.requestCount;
  const req = await reportRequest(client, report, { ...args, transcript, summary: args.include_summary, activity_since: args.activity_since });
  const params = req.params;
  const scan = new RowScan(report, { where: args.where, extra: extraFilter, watch: args.fields, modality: report === "interactions" ? args.modality : undefined });
  const result =
    args.page !== undefined
      ? await singleRangePage(client, report, params, req.walkStart, req.walkEnd, args.page, args.page_size ?? 100, scan.filter)
      : await walkRange(client, report, params, req.walkStart, req.walkEnd, {
          pageSize: Math.min(5000, Math.max(args.max_rows, 100)),
          maxRows: args.max_rows,
          filter: scan.filter,
        });
  const apiCalls = client.requestCount - before;
  const scored = args.include_scorecard ? result.rows.map((r) => ({ ...r, qa_items: scorecardItems(r.analysis) })) : result.rows;
  const stripped = stripTranscripts(scored, report, args.include_transcript === true);
  const boarded = report === "utilization" ? withBoardCell(stripped) : stripped;
  const zone = args.local_times ? await tenantTimeZone(client) : undefined;
  const rows = zone ? localizeRows(boarded, zone) : boarded;
  const picked = inlineColumns(rows, report, args.fields);
  const asked = report === "interactions" && !args.fields ? ASKED_INTERACTION_COLUMNS.filter((c) => picked.available.includes(c) && !picked.columns.includes(c)) : [];
  const columns = [...picked.columns, ...asked, ...(args.include_scorecard && !args.fields ? ["qa_items"] : [])];
  // When where kept nothing, the scanned rows still say which columns exist.
  const available = rows.length > 0 ? picked.available : scan.columns();
  const notes = report === "utilization" ? utilizationNotes(result.extras) : [];
  notes.push(...rangeNotes(result, info.maxRangeDays));
  const added = [...(report === "utilization" ? ["board"] : []), ...(args.include_scorecard ? ["qa_items"] : [])];
  const warnings = [...columnWarnings(scan, { fields: args.fields, where: args.where, added }), ...modalityWarning(scan.modalityMismatches, args.modality)];
  if (zone) notes.push(`timestamps converted from UTC to tenant local time (${zone}), same instants with the local offset`);
  else if (TIMESTAMP_NOTE[report]) notes.push(TIMESTAMP_NOTE[report]);
  const lines = [
    `${info.label} for tenant ${client.tenant}${args.modality ? ` (modality ${args.modality})` : ""}.`,
    markdownTable(rows, columns),
  ];
  if (available.length > columns.length) {
    lines.push(`Showing ${columns.length} of ${available.length} columns. All columns: ${available.join(", ")}.${args.fields ? "" : " Pass fields to choose."}`);
  }
  if (transcript) {
    lines.push(
      "Table cells are cut at 200 characters; structuredContent rows carry the whole transcript. To read whole transcripts for a few conversations, use netic_get_call_transcripts with ids (source=text for texts, inbound for calls).",
    );
  }
  if (report === "outbound_calls" && args.include_transcript !== true) {
    lines.push("Transcripts omitted; pass include_transcript=true to include them (large).");
  }
  lines.push(...warningLines(warnings));
  lines.push(
    footer({
      tenant: client.tenant,
      label: info.label,
      start: args.start ?? "",
      end: args.end ?? "",
      range: req.range,
      returned: rows.length,
      totalRecords: result.totalRecords,
      hasMore: result.hasMore,
      scanned: result.scanned,
      filtered: scan.filtered,
      apiCalls,
      moreHint:
        args.page !== undefined
          ? `Request page ${args.page + 1} for more, or use netic_count or netic_export.`
          : "This is a sample: use netic_count for totals or netic_export for every row.",
      notes,
    }),
  );
  // Claude's client shows the model only structuredContent when it is present,
  // so the rows, the column list, and the warnings must be here, not just in the text.
  return textResult(lines.join("\n\n"), {
    tenant: client.tenant,
    report,
    start: args.start,
    end: args.end,
    ...(req.window ?? {}),
    ...result.extras,
    returned: rows.length,
    totalRecords: result.totalRecords,
    scanned: result.scanned,
    hasMore: result.hasMore,
    columns,
    availableColumns: available,
    rows: rows.map((r) => project(r, columns)),
    notes,
    warnings,
    apiCalls,
  });
}

const DESCRIPTIONS: Record<Exclude<Report, "interactions" | "scheduler_sessions" | "outbound_calls" | "utilization" | "text_messages">, { name: string; title: string; description: string }> = {
  scheduler_bookings: {
    name: "netic_get_scheduler_bookings",
    title: "Get Netic online scheduler bookings",
    description:
      "Jobs booked through the Netic online scheduler widget, with UTMs, click ids, landing page, and the booked job id. Columns differ by booking provider (ServiceTitan tenants carry service_titan_job_id and job_type_id; session-based tenants carry customer and address fields).",
  },
  tgl_bookings: {
    name: "netic_get_tgl_bookings",
    title: "Get Netic technician TGL bookings",
    description:
      "Technician 'turn the lead' bookings. Columns differ by provider (ServiceTitan: booked_at, job_id, technician_name, business units; Cargas: date, outcome_type, service_type, advisor_name). Tenants without TGL return no rows.",
  },
  referrer_bookings: {
    name: "netic_get_referrer_bookings",
    title: "Get Netic referrer (RGL) bookings",
    description: "Referral-generated-lead bookings attributed to a referrer email, with the ServiceTitan job id and status. Tenants without RGL return no rows.",
  },
};

const SUFFIX =
  " Dates are YYYY-MM-DD, both inclusive, tenant local time; timestamps ending in Z are UTC unless local_times=true. Auto-pages up to max_rows; the footer shows rows returned of totalRecords and hasMore, so check it before treating the rows as complete. " +
  "The result lists availableColumns (every column the rows have; no need to fetch a row to learn them) and warnings: read warnings before trusting the rows, since an unknown fields or where name is reported there rather than as an error.";

export function registerReportTools(server: McpServer, ctx: AppContext): void {
  const base = {
    tenant: tenantArg(ctx),
    start: startArg,
    end: endArg,
    fields: fieldsArg,
    where: whereArg,
    max_rows: maxRowsArg,
    page: pageArg,
    page_size: pageSizeArg,
    local_times: localTimesArg,
  };

  server.registerTool(
    "netic_get_interactions",
    {
      title: "Get Netic inbound interactions",
      description:
        "Inbound interactions handled by Netic for one modality: calls, inbound texts, or recapture texts. One row per interaction with phone, date (MM/dd/yyyy HH:mm local), leadStatus, category (e.g. Booked), reason, trade, workType, triagedJobType, leadSource, click ids and UTMs, and ServiceTitan call and campaign ids. " +
        "Text rows also carry textStatus, stoppedReason, lastActivityAt, the last Netic, team, and customer message times, and the derived handoffTeamReplied (handed_off texts only: true when a team member replied after the handoff, i.e. lastTeamMessageAt is set; Netic leaves transferredTo, transferAnswered, and postTransferTranscript blank on texts). " +
        "Text conversations include Google LSA message leads (leadSource Google LSA ...) and web-form text-me leads: their customer turns are in the transcript but are not SMS, so netic_get_text_messages has no customer messages for them. A few text rows carry modality \"Call\" from Netic; a warning counts them. phoneNumber is not in the default columns; ask for it in fields. " +
        "include_transcript=ai adds transcript (the AI conversation; Agent:/User: lines on calls); all also adds postTransferTranscript (the team's leg after a live transfer). Transcripts are very large: keep max_rows small (10 to 50), and Netic pages them 100 rows at a time. " +
        "include_summary=true adds callSummary, callSummaryIncludesHumanLeg, and callSummaryUpdatedAt (calls; summaries exist only from about 2026-11-18). " +
        "activity_since (text modalities only) keeps conversations with any message at or after that instant; the date range is then still the creation window, at most 45 days. " +
        "To read or search many transcripts use netic_search_call_transcripts or netic_get_call_transcripts." +
        SUFFIX,
      inputSchema: {
        ...base,
        modality: modalityArg,
        include_transcript: z
          .enum(["none", "ai", "all"])
          .default("none")
          .describe("none (default), ai (the AI conversation as transcript), or all (also postTransferTranscript, the team's leg after a transfer). Large: keep max_rows small."),
        include_summary: z.boolean().default(false).describe("Add callSummary, callSummaryIncludesHumanLeg, and callSummaryUpdatedAt. Default false."),
        activity_since: z
          .string()
          .optional()
          .describe("inbound_text and recapture_text only: keep conversations with activity at or after this ISO 8601 instant with an offset or Z, e.g. 2026-11-20T15:00:00-06:00. The start..end creation window may then span at most 45 days."),
      },
      annotations: READ_ONLY,
    },
    guarded(async (args) => runReport(ctx, "interactions", withModality(args))),
  );

  server.registerTool(
    "netic_get_text_messages",
    {
      title: "Get Netic SMS messages",
      description:
        "One row per SMS message, sent or received, across Netic text conversations: sent_at, sender, agent_name, customer_phone, assistant_phone, and interaction_id (the inbound text interaction it belongs to). " +
        "sender is customer (the customer wrote it), ai (Netic sent it, including automated and campaign sends), or human_agent (a team member replied; agent_name says who). Test conversations are excluded. " +
        'Join to a text interaction with where {"interaction_id":"<interaction id>"} from its creation day through its lastActivityAt day: only SMS is here, so Google LSA message conversations (leadSource Google LSA ...) and web-form submissions have no customer messages here, though their transcript shows User turns. ' +
        'Filter with where, e.g. {"sender":"human_agent"}. For counts (e.g. messages by sender and agent_name) use netic_count report=text_messages; for every row use netic_export report=text_messages. ' +
        "start and end are YYYY-MM-DD, both inclusive, in the tenant's local time; they are sent as the half-open window from local midnight of start to local midnight after end. sent_at_or_after and sent_before (ISO 8601 with an offset or Z) replace either bound. " +
        "Auto-pages up to max_rows; the footer shows rows returned of totalRecords and hasMore. The result lists availableColumns and warnings: read warnings before trusting the rows.",
      inputSchema: {
        tenant: tenantArg(ctx),
        start: startArg.optional().describe("Start date, YYYY-MM-DD, inclusive, tenant local time. Required unless sent_at_or_after is given."),
        end: endArg.optional().describe("End date, YYYY-MM-DD, INCLUSIVE, tenant local time; for one day, end = start. Required unless sent_before is given."),
        sent_at_or_after: z
          .string()
          .optional()
          .describe("Instead of start: messages sent at or after this ISO 8601 instant with an offset or Z, e.g. 2026-11-01T08:00:00-05:00."),
        sent_before: z.string().optional().describe("Instead of end: messages sent before this ISO 8601 instant (exclusive), with an offset or Z."),
        fields: fieldsArg,
        where: whereArg,
        max_rows: maxRowsArg,
        page: pageArg,
        page_size: pageSizeArg,
        local_times: localTimesArg,
      },
      annotations: READ_ONLY,
    },
    guarded(async (args) => runReport(ctx, "text_messages", args)),
  );

  server.registerTool(
    "netic_get_scheduler_sessions",
    {
      title: "Get Netic online scheduler sessions",
      description:
        "Online scheduler sessions, booked and abandoned: status (completed or abandoned), last_step (location, issue, details, customer, schedule, confirmation, booked), booked_from (rwg or website), blocker_type and blocker_detail (rejected zip), marketing_source, UTMs and click ids, and the customer's issue_description. Every value is a string." +
        SUFFIX,
      inputSchema: {
        ...base,
        status: z.string().optional().describe("Keep only this status, e.g. completed or abandoned. Filtered client-side."),
        last_step: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe("Keep only sessions whose last_step is this value or one of these, e.g. [\"schedule\",\"confirmation\"]. Filtered client-side."),
      },
      annotations: READ_ONLY,
    },
    guarded(async ({ status, last_step, ...args }) => {
      const where: Where = { ...(args.where ?? {}) };
      if (status) where.status = status;
      if (last_step) where.last_step = last_step;
      return runReport(ctx, "scheduler_sessions", { ...args, where: Object.keys(where).length > 0 ? where : undefined });
    }),
  );

  for (const report of ["scheduler_bookings", "tgl_bookings", "referrer_bookings"] as const) {
    const d = DESCRIPTIONS[report];
    server.registerTool(
      d.name,
      { title: d.title, description: d.description + SUFFIX, inputSchema: base, annotations: READ_ONLY },
      guarded(async (args) => runReport(ctx, report, args)),
    );
  }

  server.registerTool(
    "netic_get_outbound_calls",
    {
      title: "Get Netic outbound CSR calls",
      description:
        "Outbound calls placed by human CSRs in ServiceTitan (not the Netic AI agent's inbound calls), with AI summary, call type and reason, agent, duration, any booked job id, and Netic's QA scorecard for the call. " +
        "Scorecard columns, derived from the analysis column on every row even when transcripts are omitted: qa_score (aggregate_score, 0 to 1: Netic's AI grade of how well the CSR handled the call against sections such as Recorded Line / All Parties Aware, Full Understanding, Equipment Options, Options Were Reviewed), qa_is_lead, qa_is_booked, qa_is_flagged, qa_is_excused (true, false, or blank when the call has no scorecard), qa_scored_items and qa_na_items (items scored and not applicable). They work in fields and where, e.g. where {\"qa_is_flagged\":\"true\"}. " +
        "include_scorecard=true adds qa_items, each applicable item as {section, item, score, reason}, for reading a few calls. For averages by CSR use netic_count aggregate=avg value=qa_score group_by [\"agent_name\"]; for the items CSRs miss most use netic_count report=outbound_scorecard_items. Transcripts are omitted unless include_transcript=true, because they are very large; netic_search_call_transcripts source=outbound searches them." +
        SUFFIX,
      inputSchema: {
        ...base,
        agent_ids: agentIdsArg,
        include_transcript: z.boolean().default(false).describe("Include the transcript and raw analysis columns. Default false; keep max_rows small if true. The qa_* columns are there either way."),
        include_scorecard: z
          .boolean()
          .default(false)
          .describe("Add qa_items: each applicable scorecard item as {section, item, score, reason}. Default false; keep max_rows small, since each call has about ten items."),
      },
      annotations: READ_ONLY,
    },
    guarded(async (args) => runReport(ctx, "outbound_calls", args)),
  );

  server.registerTool(
    "netic_get_utilization",
    {
      title: "Get the Netic Utilization Board",
      description:
        "The Netic Utilization Board (Utilization > Board in the dashboard): how booked each business unit and group is, one row per unit or group per day. " +
        "percentBooked = job hours / available hours, rounded, where available = shift hours - non-job hours. Over 100% means overbooked and is shown as-is (217% happens). " +
        `The board cell is "N jobs · X%" (the board column here). percentBooked null is the board's "No shifts": no shift hours that day, even if jobs exist; 0% means shifts but nothing booked or no time left after non-job hours. ` +
        "Groups (type=group) roll up business units that share technicians, e.g. Blue Sky's HVAC Service group = the HVAC Service and HVAC Maintenance units; a member unit's groups column names its group. Group rows are not additive with their members, so never add a group to its units. " +
        "Live (default) is the board as it stands now, for any dates including past and future days. snapshot_date (and optionally snapshot_time) is the board's Point in time: the board as it stood at that moment, before later bookings, cancellations, and edits. " +
        "Dates are YYYY-MM-DD, both inclusive, tenant local time (America/Denver for Blue Sky, America/Chicago for the others). Netic allows 31 days per request; longer ranges are split automatically. For totals across days (e.g. weekly % booked per unit) use netic_count with aggregate=sum. The result lists availableColumns and warnings; read warnings before trusting the rows.",
      inputSchema: {
        tenant: tenantArg(ctx),
        start: startArg,
        end: endArg,
        snapshot_date: snapshotDateArg,
        snapshot_time: snapshotTimeArg,
        type: z.enum(["group", "business_unit"]).optional().describe("Keep only group rows or only business_unit rows. Filtered client-side."),
        name: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe('Keep only these business unit or group names, case-insensitive, surrounding spaces ignored, e.g. "HVAC Service" or ["Drains","Plumbing Service"].'),
        fields: fieldsArg,
        where: whereArg,
        max_rows: maxRowsArg,
        page: pageArg,
        page_size: pageSizeArg,
      },
      annotations: READ_ONLY,
    },
    guarded(async ({ type, name, ...args }) => {
      const where: Where = { ...(args.where ?? {}) };
      if (type) where.type = type;
      return runReport(ctx, "utilization", { ...args, where: Object.keys(where).length > 0 ? where : undefined }, namePredicate(name));
    }),
  );
}
