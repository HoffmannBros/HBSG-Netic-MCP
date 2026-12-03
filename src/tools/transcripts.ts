import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { GroupCounter } from "../aggregate.js";
import { NeticRequestError, type NeticClient, type QueryParams, type Row } from "../client.js";
import { expandPathTokens } from "../config.js";
import type { AppContext } from "../context.js";
import { footer, textResult } from "../format.js";
import { neticTenantName } from "../leads.js";
import { addDays } from "../dates.js";
import type { Report } from "../endpoints.js";
import { walkRange } from "../paging.js";
import { RowScan, columnWarnings, project, type ColumnSource, type Where } from "../rows.js";
import {
  INBOUND_SPEAKERS,
  OUTBOUND_SPEAKERS,
  TEXT_SPEAKERS,
  TranscriptSourceError,
  apiStats,
  apiTranscript,
  attachTranscripts,
  buildMatcher,
  findDrilldownCsv,
  hasTranscript,
  joinNotes,
  loadDrilldown,
  postTransferText,
  searchableRow,
  seededShuffle,
  snippets,
  truncate,
  type JoinStats,
  type SpeakerLabels,
} from "../transcripts.js";
import { READ_ONLY, agentIdsArg, endArg, guarded, reportParams, startArg, tenantArg, whereArg } from "./common.js";

const LABEL = "inbound AI call transcripts";
const SUMMARY_LABEL = "inbound AI call summaries";
const OUTBOUND_LABEL = "outbound CSR call transcripts";

/** First local day with call summaries (live 2026-12-02: first summary 2026-11-18T06:36, none in October or 11-01 to 11-15). */
export const SUMMARIES_SINCE = "2026-11-18";

/** Call metadata shown beside a transcript or snippet. */
export const CALL_COLUMNS = [
  "id",
  "date",
  "phoneNumber",
  "leadStatus",
  "category",
  "reason",
  "subReason",
  "trade",
  "workType",
  "jobId",
  "callDurationTotal",
  "transferredTo",
  "postTransferOutcome",
  "serviceTitanCallId",
] as const;

/** Text conversation metadata shown beside a transcript or snippet. */
export const TEXT_COLUMNS = [
  "id",
  "date",
  "phoneNumber",
  "category",
  "reason",
  "subReason",
  "textStatus",
  "stoppedReason",
  "jobId",
  "lastActivityAt",
] as const;

/** The same for outbound CSR calls, including the derived scorecard columns. */
export const OUTBOUND_CALL_COLUMNS = [
  "id",
  "call_placed_at",
  "agent_name",
  "agent_id",
  "call_type",
  "call_reason",
  "call_duration_seconds",
  "job_id",
  "service_titan_call_id",
  "qa_score",
  "qa_is_booked",
  "qa_is_flagged",
] as const;

export const csvPathArg = z
  .string()
  .optional()
  .describe(
    "Fallback only: a Calls Drill Down CSV from the Netic dashboard to read transcripts from instead of the API. Omit it; the API supplies transcripts, and the newest drilldown_export*.csv for this tenant in the transcript folder (default Downloads) is read only when the API returns none. Supports ${HOME}, ${DOWNLOADS}, and the like.",
  );

const sourceArg = z
  .enum(["inbound", "outbound", "text"])
  .default("inbound")
  .describe(
    "inbound (default): calls to the Netic AI agent; speakers Agent (the AI) and User (the caller), plus the team's leg after a live transfer (postTransferTranscript, Speaker N turns). " +
      "text: text conversations with the Netic AI (modality inbound_text by default, or recapture_text); speakers Agent, User, and Human agent (the team). " +
      "outbound: human CSR calls placed from ServiceTitan; speakers CXR (the CSR) and Customer. All come from the API.",
  );

const modalityArg = z
  .enum(["inbound_text", "recapture_text"])
  .optional()
  .describe("source=text only: inbound_text (default, customers who texted in) or recapture_text (Netic texting back missed callers and abandoned leads).");

type Source = "inbound" | "outbound" | "text";

export interface CallsWithTranscripts {
  client: NeticClient;
  rows: Row[];
  stats: JoinStats;
  totalRecords: number;
  scanned: number;
  hasMore: boolean;
  apiCalls: number;
}

/** A walk the time budget stopped before the end of the range. */
export interface PartialRange {
  /** Calls read and kept (before any where filter): every call on start..coveredThrough. */
  read: number;
  totalRecords: number;
  /** Last whole day read. Undefined when not even one whole day was read, or rows were not in date order. */
  coveredThrough?: string | undefined;
  /** The start date to pass to continue. Undefined when rows were not in date order. */
  resumeStart?: string | undefined;
  seconds: number;
}

interface CallSet extends CallsWithTranscripts {
  label: string;
  speakers: SpeakerLabels;
  /** Columns of every scanned call, for unknown-column warnings. */
  scan: ColumnSource;
  /** Footer notes on where the text came from. */
  notes: string[];
  meta(row: Row): Row;
  heading(row: Row): string;
  /** Whether an id from the caller names this call. */
  idOf(row: Row): string[];
  /** Set when the time budget ended the walk early. */
  partial?: PartialRange | undefined;
  /** "call" or "conversation", for notes. */
  noun: string;
}

/**
 * Attach transcripts to interaction rows already fetched. A transcript the
 * API sent (include_transcript=ai|all) wins; the Calls Drill Down CSV is read
 * only when no row has one: `csvPath` if given, else the newest export for
 * the tenant in the transcript folder. Refuses a CSV for another tenant.
 */
export async function withTranscripts(ctx: AppContext, client: NeticClient, rows: Row[], csvPath: string | undefined): Promise<{ rows: Row[]; stats: JoinStats }> {
  if (rows.length === 0 || rows.some((r) => apiTranscript(r) !== undefined)) return attachTranscripts(rows, undefined);
  const tenantName = typeof rows[0]!.tenant === "string" && rows[0]!.tenant ? rows[0]!.tenant : neticTenantName(client.tenant);
  let file: string;
  if (csvPath) {
    file = expandPathTokens(csvPath);
  } else {
    try {
      file = await findDrilldownCsv(ctx.config.transcriptDir, tenantName);
    } catch (err) {
      if (err instanceof TranscriptSourceError) {
        throw new TranscriptSourceError(`The API returned no transcript for any of the ${rows.length} call(s) in this range, and there is no CSV fallback. ${err.message}`);
      }
      throw err;
    }
  }
  const drilldown = await loadDrilldown(file);
  if (drilldown.tenant.trim().toLowerCase() !== tenantName.trim().toLowerCase()) {
    throw new TranscriptSourceError(`${file} is a ${drilldown.tenant} export, but tenant ${client.tenant} is ${tenantName}. Export the Calls Drill Down for ${tenantName}.`);
  }
  const joined = attachTranscripts(rows, drilldown);
  joined.stats.csvReason = csvPath ? "csv_path" : "no_api_transcripts";
  return joined;
}

interface CollectArgs {
  tenant: string;
  start: string;
  end: string;
  where?: Where | undefined;
  csv_path?: string | undefined;
  source?: Source | undefined;
  modality?: "inbound_text" | "recapture_text" | undefined;
  agent_ids?: Array<string | number> | undefined;
  group_by?: string[] | undefined;
  summaries_only?: boolean | undefined;
}

const WALK = { pageSize: 5000, maxRows: 1_000_000 } as const;

/**
 * Transcript pages (100 calls each) in flight at once. Live 2026-12-02 on
 * stl: 24 pages at 8 in flight took 31 s with no 429 or 5xx; 8 pages at 4 in
 * flight took 16 s, so 8 reads about 1.5 times as fast.
 */
export const TRANSCRIPT_PAGE_CONCURRENCY = 8;

/**
 * Time budget for one tool call's walk: no new page after this, and nothing
 * waited for after 1.2 times this. Claude's client drops a tool call at 60 s
 * with no result, so a walk must return before then. NETIC_TRANSCRIPT_BUDGET_MS
 * overrides it (tests).
 */
const DEFAULT_BUDGET_MS = 40_000;

function budgetMs(): number {
  const v = Number(process.env.NETIC_TRANSCRIPT_BUDGET_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_BUDGET_MS;
}

/** A row's local day, YYYY-MM-DD: interactions' `date` (MM/dd/yyyy HH:mm) or outbound `call_placed_at`. */
function dayOf(row: Row): string | undefined {
  if (typeof row.date === "string") {
    const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(row.date);
    if (m) return `${m[3]}-${m[1]}-${m[2]}`;
  }
  if (typeof row.call_placed_at === "string") {
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(row.call_placed_at);
    if (m) return m[1];
  }
  return undefined;
}

/**
 * Rows of a walk that stopped early, cut back to whole days. Netic returns
 * rows oldest first (live 2026-12-02, stl: every row of 32 transcript pages),
 * so only the last row's day can be cut short: drop it and resume from it.
 * Rows not in day order are kept as they are, with no resume date.
 */
export function trimToWholeDays(rows: Row[]): { rows: Row[]; coveredThrough?: string; resumeStart?: string } {
  if (rows.length === 0) return { rows };
  const days = rows.map(dayOf);
  if (days.some((d, i) => d === undefined || (i > 0 && days[i - 1]! > d))) return { rows };
  const last = days[days.length - 1]!;
  const cut = days.indexOf(last);
  if (cut === 0) return { rows, resumeStart: last };
  return { rows: rows.slice(0, cut), coveredThrough: addDays(last, -1), resumeStart: last };
}

interface Walked {
  rows: Row[];
  scanned: number;
  totalRecords: number;
  hasMore: boolean;
  partial?: PartialRange | undefined;
}

/**
 * Walk a report within the tool call's time budget, then apply the scan
 * filter. On a timeout the rows are cut back to whole days (see
 * trimToWholeDays), so counts cover start..coveredThrough exactly.
 */
async function walkCalls(
  client: NeticClient,
  report: Report,
  params: QueryParams,
  args: { start: string; end: string },
  scan: RowScan,
  started: number,
  concurrency?: number,
): Promise<Walked> {
  const budget = budgetMs();
  const walked = await walkRange(client, report, params, args.start, args.end, {
    ...WALK,
    concurrency,
    deadline: started + budget,
    hardDeadline: started + Math.round(budget * 1.2),
  });
  let rows = walked.rows;
  let partial: PartialRange | undefined;
  if (walked.timedOut) {
    const t = trimToWholeDays(rows);
    rows = t.rows;
    partial = {
      read: rows.length,
      totalRecords: walked.totalRecords,
      coveredThrough: t.coveredThrough,
      resumeStart: t.resumeStart ?? (rows.length === 0 ? args.start : undefined),
      seconds: Math.round((Date.now() - started) / 1000),
    };
  }
  return { rows: rows.filter(scan.filter), scanned: rows.length, totalRecords: walked.totalRecords, hasMore: walked.hasMore, partial };
}

/** structuredContent fields for a walk: timedOut always; with it, what was covered and what to pass to continue. */
function partialFields(p: PartialRange | undefined, end: string): Record<string, unknown> {
  if (!p) return { timedOut: false };
  return {
    timedOut: true,
    read: p.read,
    coveredThrough: p.coveredThrough ?? null,
    continueWith: p.resumeStart ? { start: p.resumeStart, end } : null,
  };
}

/** What a partial walk covers, in words. */
function coverage(p: PartialRange, start: string, noun: string): string {
  if (p.coveredThrough) return `${start} to ${p.coveredThrough}`;
  if (p.read === 0) return `no ${noun}s`;
  if (p.resumeStart) return `part of ${p.resumeStart} only`;
  return `the first ${p.read} ${noun}(s) Netic returned`;
}

/** The warning and the note a partial walk adds to structuredContent. */
export function partialMessages(p: PartialRange, start: string, end: string, noun: string): { warning: string; note: string; headline: string } {
  const covered = coverage(p, start, noun);
  const headline = `Partial result: the time budget ran out after ${p.seconds} s, so this covers ${covered} (${p.read} of ${p.totalRecords} ${noun}(s) in ${start} to ${end}), not the whole range.`;
  const warning = `Time budget reached: read ${p.read} of ${p.totalRecords} ${noun}(s) in ${start} to ${end}; counts and results cover ${covered} only.`;
  const resume =
    p.resumeStart && p.coveredThrough
      ? `To continue, call again with start=${p.resumeStart} and end=${end} and add the results to these, or split the rest into shorter ranges.`
      : p.resumeStart
        ? `Netic was too slow to read even one whole day in time; try again with start=${p.resumeStart} and end=${p.resumeStart}, or later.`
        : "Rows did not come back in date order, so there is no resume date; narrow the range instead.";
  const note = `range not finished: the walk stopped at its time budget (Claude drops a tool call after 60 s) after ${p.read} of ${p.totalRecords} ${noun}(s) (${covered}). ${resume} To classify many inbound calls from ${SUMMARIES_SINCE} on, netic_get_call_transcripts with summaries_only=true is far faster.`;
  return { warning, note, headline };
}

/** Notes for a summaries-only fetch: coverage, and the start date summaries exist from. */
export function summaryNotes(rows: Row[], start: string): string[] {
  const without = rows.filter((r) => typeof r.callSummary !== "string" || r.callSummary.trim() === "").length;
  const notes = [`call summaries from the API on ${rows.length - without} of ${rows.length} call(s)`];
  if (start < SUMMARIES_SINCE) {
    notes.push(`Netic call summaries start ${SUMMARIES_SINCE}; calls before then have none (${without} of ${rows.length} call(s) in this range have no summary)`);
  }
  return notes;
}

/**
 * Every call (or text conversation) of the source in the range, optionally
 * filtered, with transcripts in `transcript`: inbound calls and texts from the
 * API (include_transcript=all; inbound calls fall back to the Drill Down CSV
 * when the API sends none or csv_path is given), outbound as the API sent them.
 * With summaries_only, inbound calls carry callSummary instead.
 */
async function collectCalls(ctx: AppContext, args: CollectArgs): Promise<CallSet> {
  const started = Date.now();
  const client = ctx.clientFor(args.tenant);
  const source = args.source ?? "inbound";
  const before = client.requestCount;
  if (args.modality && source !== "text") throw new NeticRequestError("modality applies only to source=text.");
  if (args.summaries_only && source !== "inbound") throw new NeticRequestError("summaries_only applies only to source=inbound (Netic summarizes inbound AI calls).");
  if (args.agent_ids && source !== "outbound") throw new NeticRequestError("agent_ids applies only to source=outbound.");
  if (source === "outbound") {
    if (args.csv_path) throw new NeticRequestError("csv_path applies only to source=inbound; outbound transcripts come from the API.");
    const scan = new RowScan("outbound_calls", { where: args.where, watch: args.group_by });
    const walked = await walkCalls(client, "outbound_calls", reportParams("outbound_calls", args), args, scan, started);
    const stats = apiStats(walked.rows);
    return {
      client,
      noun: "call",
      partial: walked.partial,
      rows: walked.rows,
      stats,
      notes: joinNotes(stats),
      totalRecords: walked.totalRecords,
      scanned: walked.scanned,
      hasMore: walked.hasMore,
      apiCalls: client.requestCount - before,
      label: OUTBOUND_LABEL,
      speakers: OUTBOUND_SPEAKERS,
      scan,
      meta: (row) => project(row, [...OUTBOUND_CALL_COLUMNS]),
      heading: (r) => `${r.call_placed_at} · ${r.agent_name} · qa_score ${r.qa_score ?? "none"}${r.qa_is_flagged === true ? " (flagged)" : ""} · id ${r.id}`,
      idOf: (r) => [String(r.id ?? ""), String(r.service_titan_call_id ?? "")],
    };
  }
  const scan = new RowScan("interactions", { where: args.where, watch: args.group_by });
  const dates = { createdOnOrAfter: args.start, createdBefore: args.end };
  if (source === "text") {
    if (args.csv_path) throw new NeticRequestError("csv_path applies only to source=inbound calls; text transcripts come from the API.");
    const modality = args.modality ?? "inbound_text";
    const walked = await walkCalls(client, "interactions", { modality, ...dates, include_transcript: "all" }, args, scan, started, TRANSCRIPT_PAGE_CONCURRENCY);
    const joined = attachTranscripts(walked.rows, undefined);
    return {
      client,
      noun: "conversation",
      partial: walked.partial,
      rows: joined.rows,
      stats: joined.stats,
      notes: joinNotes(joined.stats, "conversation"),
      totalRecords: walked.totalRecords,
      scanned: walked.scanned,
      hasMore: walked.hasMore,
      apiCalls: client.requestCount - before,
      label: modality === "recapture_text" ? "recapture text conversation transcripts" : "inbound text conversation transcripts",
      speakers: TEXT_SPEAKERS,
      scan,
      meta: (row) => project(row, [...TEXT_COLUMNS]),
      heading: (r) => `${r.date} · ${r.category} · ${r.reason} / ${r.subReason} · ${r.textStatus ?? "no status"} · id ${r.id}`,
      idOf: (r) => [String(r.id ?? "")],
    };
  }
  const common = {
    client,
    noun: "call",
    scan,
    speakers: INBOUND_SPEAKERS,
    meta: (row: Row) => project(row, [...CALL_COLUMNS]),
    heading: (r: Row) => `${r.date} · ${r.category} · ${r.reason} / ${r.subReason} · id ${r.id}`,
    idOf: (r: Row) => [String(r.id ?? ""), String(r.serviceTitanCallId ?? "")],
  };
  if (args.summaries_only) {
    if (args.csv_path) throw new NeticRequestError("csv_path does not apply with summaries_only; summaries come from the API.");
    const walked = await walkCalls(client, "interactions", { modality: "call", ...dates, include_summary: "true" }, args, scan, started);
    return {
      ...common,
      partial: walked.partial,
      rows: walked.rows,
      stats: apiStats([]),
      notes: summaryNotes(walked.rows, args.start),
      totalRecords: walked.totalRecords,
      scanned: walked.scanned,
      hasMore: walked.hasMore,
      apiCalls: client.requestCount - before,
      label: SUMMARY_LABEL,
    };
  }
  // An explicit csv_path means "read this CSV": skip the API transcripts (and their 100-row pages).
  const params: QueryParams = { modality: "call", ...dates, ...(args.csv_path ? {} : { include_transcript: "all" }) };
  const walked = await walkCalls(client, "interactions", params, args, scan, started, args.csv_path ? undefined : TRANSCRIPT_PAGE_CONCURRENCY);
  const joined = await withTranscripts(ctx, client, walked.rows, args.csv_path);
  return {
    ...common,
    partial: walked.partial,
    rows: joined.rows,
    stats: joined.stats,
    notes: joinNotes(joined.stats),
    totalRecords: walked.totalRecords,
    scanned: walked.scanned,
    hasMore: walked.hasMore,
    apiCalls: client.requestCount - before,
    label: LABEL,
  };
}

export function registerTranscriptTools(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    "netic_search_call_transcripts",
    {
      title: "Search Netic call transcripts",
      description:
        "Search what was said on calls, and count the matching calls by any call column. Returns the number of matching calls, grouped counts over every match, and up to max_results calls with their outcome columns and short snippets around each hit. Use it for \"how many calls mention X, by outcome\" and for finding examples; follow up with netic_get_call_transcripts (by id, same source) to read whole calls. " +
        "source=inbound (default) searches calls to the Netic AI agent (speaker agent = the AI, user = the caller, team = the team's leg after a live transfer); group_by takes interaction columns such as category or reason. " +
        "source=text searches text conversations with the Netic AI (modality inbound_text or recapture_text; speaker team = Human agent turns); group_by takes interaction columns such as category or textStatus. " +
        "source=outbound searches human CSR calls placed from ServiceTitan, straight from the API (speaker agent = the CSR, shown as CXR; user = the customer); group_by defaults to agent_name and takes outbound columns including the qa_* scorecard columns, e.g. [\"agent_name\",\"qa_is_flagged\"]. " +
        "The footer says where transcripts came from and how many calls had none; warnings name any where or group_by column no call has. Dates are YYYY-MM-DD, both inclusive, tenant local time. Transcripts contain customer names, phones, and addresses.",
      inputSchema: {
        tenant: tenantArg(ctx),
        start: startArg,
        end: endArg,
        source: sourceArg,
        query: z
          .string()
          .min(1)
          .describe('Words to find, case-insensitive; quote a phrase to keep it together, e.g. membership "tune up". With regex=true, one JavaScript regular expression.'),
        match: z.enum(["any", "all"]).default("any").describe("any (default): a call matches if it has any term. all: it must have every term (anywhere in the call)."),
        regex: z.boolean().default(false).describe("Treat query as a regular expression (case-insensitive)."),
        speaker: z
          .enum(["any", "agent", "user", "team"])
          .default("any")
          .describe(
            "Search only the customer's side (user: the caller or texter, or Customer on outbound), only the AI agent's (agent; the CSR, CXR, on outbound), only the human team's (team: an inbound call's leg after a live transfer, or Human agent turns in a text; not for outbound), or everything (any, default, including the post-transfer leg).",
          ),
        where: whereArg,
        group_by: z
          .array(z.string().min(1))
          .min(1)
          .max(3)
          .optional()
          .describe('Columns to count matches by, e.g. ["category"] or ["reason","subReason"] (inbound, default ["category"]) or ["agent_name"] (outbound, the default).'),
        modality: modalityArg,
        agent_ids: agentIdsArg.describe("source=outbound only: restrict to these ServiceTitan agent (CSR) ids."),
        max_results: z.number().int().min(0).max(500).default(50).describe("Matching calls to list, oldest first. Default 50; counts always cover every match."),
        snippets_per_call: z.number().int().min(1).max(5).default(2).describe("Snippets per call. Default 2."),
        snippet_chars: z.number().int().min(40).max(600).default(160).describe("Approximate snippet width in characters. Default 160."),
        csv_path: csvPathArg.describe("source=inbound only. " + (csvPathArg.description ?? "")),
      },
      annotations: READ_ONLY,
    },
    guarded(async (args) => {
      if (args.speaker === "team" && args.source === "outbound") throw new NeticRequestError("speaker=team applies to source=inbound and text; on outbound the CSR is agent.");
      const calls = await collectCalls(ctx, args);
      const matcher = buildMatcher(args.query, { match: args.match, regex: args.regex });
      const groupBy = args.group_by ?? (args.source === "outbound" ? ["agent_name"] : ["category"]);
      const counter = new GroupCounter(groupBy);
      const results: Row[] = [];
      let searched = 0;
      for (const row of calls.rows) {
        if (!hasTranscript(row)) continue;
        searched += 1;
        const parts = searchableRow(row, args.speaker, calls.speakers);
        if (!matcher.matches(parts.map((p) => p.text))) continue;
        counter.add(row);
        if (results.length < args.max_results) {
          const extra = args.source === "outbound" ? {} : { firstUserLine: row.firstUserLine };
          results.push({ ...calls.meta(row), ...extra, snippets: snippets(parts, matcher, args.snippet_chars, args.snippets_per_call), heading: calls.heading(row) });
        }
      }
      const groups = counter.groups();
      const notes = [...calls.notes];
      const warnings = columnWarnings(calls.scan, { where: args.where, groupBy });
      const partial = calls.partial ? partialMessages(calls.partial, args.start, args.end, calls.noun) : undefined;
      if (partial) {
        warnings.unshift(partial.warning);
        notes.push(partial.note);
      }
      const lines = [
        partial?.headline ?? "",
        `${counter.total} of ${searched} call(s) with a transcript${partial ? " read so far" : ""} match ${args.regex ? `/${args.query}/` : `"${args.query}"`} (${args.match}, speaker ${args.speaker}).`,
        counter.total > 0 ? `By ${counter.fields.join(", ")}:\n${groups.slice(0, 30).map((g) => `- ${g.values.join(" / ")}: ${g.count}`).join("\n")}` : "",
        ...results.map((r) => `${r.heading}\n${(r.snippets as string[]).map((s) => `  > ${s}`).join("\n")}`),
        counter.total > results.length ? `Listed ${results.length} of ${counter.total} matches; raise max_results or narrow with where.` : "",
        ...warnings.map((w) => `Warning: ${w}`),
        footer({
          tenant: calls.client.tenant,
          label: calls.label,
          start: args.start,
          end: args.end,
          returned: results.length,
          totalRecords: calls.totalRecords,
          hasMore: calls.hasMore,
          scanned: calls.scanned,
          filtered: true,
          apiCalls: calls.apiCalls,
          notes,
        }),
      ];
      return textResult(lines.filter(Boolean).join("\n\n"), {
        tenant: calls.client.tenant,
        source: args.source,
        query: args.query,
        matched: counter.total,
        searched,
        groupBy: counter.fields,
        groups,
        results: results.map(({ heading: _h, ...r }) => r),
        transcripts: calls.stats,
        ...partialFields(calls.partial, args.end),
        notes,
        warnings,
        totalRecords: calls.totalRecords,
        apiCalls: calls.apiCalls,
      });
    }),
  );

  server.registerTool(
    "netic_get_call_transcripts",
    {
      title: "Read Netic call transcripts",
      description:
        "Return whole call transcripts (or call summaries) with each call's outcome columns, in batches sized to fit the context, for reading or classifying calls. Pick calls by ids (interaction id or ServiceTitan call id, e.g. from netic_search_call_transcripts), or by where plus sample. " +
        "To classify many calls, go batch by batch: pass the returned next_offset as offset until it is null, and tally as you go; do not ask for everything at once. Long transcripts keep their start and end with […] between. " +
        "summaries_only=true is the cheap way to classify many inbound calls: Netic's own short call summary per call instead of the transcript (summaries exist from " +
        SUMMARIES_SINCE +
        "). " +
        "source=inbound (default): calls to the Netic AI agent, Agent/User turns, then the team's leg after a live transfer (postTransferTranscript, Speaker N turns) as a second block. " +
        "source=text: text conversations with the Netic AI (modality inbound_text or recapture_text), Agent/User/Human agent turns, with textStatus and stoppedReason beside each. " +
        "source=outbound: human CSR calls from ServiceTitan, CXR (the CSR) and Customer turns, with the qa_* scorecard columns beside each call. All come from the API. " +
        "Dates are YYYY-MM-DD, both inclusive, tenant local time. Transcripts contain customer names, phones, and addresses.",
      inputSchema: {
        tenant: tenantArg(ctx),
        start: startArg,
        end: endArg,
        source: sourceArg,
        modality: modalityArg,
        summaries_only: z
          .boolean()
          .default(false)
          .describe(
            `source=inbound only: return Netic's call summary (callSummary, and callSummaryIncludesHumanLeg) instead of the transcript. Much smaller and faster, so batches hold many more calls; calls without a summary are skipped. Summaries exist only from ${SUMMARIES_SINCE}.`,
          ),
        ids: z.array(z.string().min(1)).min(1).max(200).optional().describe("Call ids or ServiceTitan call ids to return. Other filters still apply."),
        where: whereArg,
        agent_ids: agentIdsArg.describe("source=outbound only: restrict to these ServiceTitan agent (CSR) ids."),
        sample: z.enum(["first", "random"]).default("first").describe("first (default): oldest first. random: a seeded shuffle, so offset pages through the same order."),
        seed: z.number().int().default(1).describe("Seed for sample=random. Default 1; keep it fixed while paging."),
        offset: z.number().int().min(0).default(0).describe("Skip this many selected calls; pass next_offset from the last batch."),
        limit: z.number().int().min(1).max(200).default(25).describe("Most calls per batch. Default 25."),
        max_chars_per_call: z
          .number()
          .int()
          .min(200)
          .max(20_000)
          .default(4000)
          .describe("Truncate each transcript (and, separately, its post-transfer leg) to about this many characters. Default 4000 (the median inbound call is under 1000)."),
        max_total_chars: z.number().int().min(1000).max(200_000).default(60_000).describe("Stop the batch before transcripts pass this many characters. Default 60000."),
        csv_path: csvPathArg.describe("source=inbound only. " + (csvPathArg.description ?? "")),
      },
      annotations: READ_ONLY,
    },
    guarded(async (args) => {
      const calls = await collectCalls(ctx, args);
      const summaries = args.summaries_only;
      const summaryOf = (r: Row) => (typeof r.callSummary === "string" ? r.callSummary : "");
      let selected = calls.rows.filter((r) => (summaries ? summaryOf(r).trim() !== "" : hasTranscript(r)));
      if (args.ids) {
        const wanted = new Set(args.ids.map((s) => s.trim()));
        selected = selected.filter((r) => calls.idOf(r).some((id) => wanted.has(id)));
      }
      if (args.sample === "random") selected = seededShuffle(selected, args.seed);
      const batch: Row[] = [];
      const blocks: string[] = [];
      let chars = 0;
      let i = args.offset;
      for (; i < selected.length && batch.length < args.limit; i += 1) {
        const row = selected[i]!;
        if (summaries) {
          const t = truncate(summaryOf(row), args.max_chars_per_call);
          if (batch.length > 0 && chars + t.text.length > args.max_total_chars) break;
          chars += t.text.length;
          batch.push({ ...calls.meta(row), callSummaryIncludesHumanLeg: row.callSummaryIncludesHumanLeg ?? null, truncated: t.truncated, callSummary: t.text });
          blocks.push(`### ${calls.heading(row)}\n${t.text}`);
          continue;
        }
        const main = typeof row.transcript === "string" ? row.transcript : "";
        const t = truncate(main, args.max_chars_per_call);
        const postText = postTransferText(row);
        const p = postText !== undefined ? truncate(postText, args.max_chars_per_call) : undefined;
        const size = t.text.length + (p?.text.length ?? 0);
        if (batch.length > 0 && chars + size > args.max_total_chars) break;
        chars += size;
        batch.push({
          ...calls.meta(row),
          transcriptChars: row.transcriptChars ?? main.length,
          truncated: t.truncated || p?.truncated === true,
          transcript: t.text,
          ...(p ? { postTransferTranscript: p.text } : {}),
        });
        blocks.push(`### ${calls.heading(row)}\n${t.text}${p ? `\n\n#### After the live transfer (team leg)\n${p.text}` : ""}`);
      }
      const nextOffset = i < selected.length ? i : null;
      const notes = [...calls.notes];
      const warnings = columnWarnings(calls.scan, { where: args.where });
      const kind = summaries ? "summary" : "transcript";
      const partial = calls.partial ? partialMessages(calls.partial, args.start, args.end, calls.noun) : undefined;
      if (partial) {
        warnings.unshift(partial.warning);
        notes.push(partial.note);
      }
      if (args.ids && selected.length < args.ids.length) {
        warnings.push(
          `${args.ids.length - selected.length} of the ${args.ids.length} ids matched no ${args.source} call with a ${kind} in ${partial ? "the part of " : ""}${args.start} to ${args.end}${partial ? " read before the time budget ran out" : ""}.`,
        );
      }
      const last = partial ? " That is the last batch of the calls read so far; the range is not finished." : " That is the last batch.";
      const text = [
        partial?.headline ?? "",
        `Calls ${args.offset + 1} to ${args.offset + batch.length} of ${selected.length} selected (${chars} ${kind} characters).${nextOffset !== null ? ` Next batch: offset=${nextOffset}.` : last}`,
        ...blocks,
        ...warnings.map((w) => `Warning: ${w}`),
        footer({
          tenant: calls.client.tenant,
          label: calls.label,
          start: args.start,
          end: args.end,
          returned: batch.length,
          totalRecords: calls.totalRecords,
          hasMore: nextOffset !== null || calls.hasMore,
          scanned: calls.scanned,
          filtered: true,
          apiCalls: calls.apiCalls,
          moreHint: nextOffset !== null ? `Call again with offset=${nextOffset}.` : undefined,
          notes,
        }),
      ]
        .filter(Boolean)
        .join("\n\n");
      return textResult(text, {
        tenant: calls.client.tenant,
        source: args.source,
        summariesOnly: summaries,
        selected: selected.length,
        offset: args.offset,
        returned: batch.length,
        next_offset: nextOffset,
        [summaries ? "summaryCharacters" : "transcriptCharacters"]: chars,
        calls: batch,
        ...(summaries ? {} : { transcripts: calls.stats }),
        ...partialFields(calls.partial, args.end),
        notes,
        warnings,
        totalRecords: calls.totalRecords,
        apiCalls: calls.apiCalls,
      });
    }),
  );
}
