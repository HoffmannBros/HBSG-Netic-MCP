import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { RowSpool, sanitizeFilename } from "../csv.js";
import { NeticRequestError, type NeticClient, type Row } from "../client.js";
import type { AppContext } from "../context.js";
import { REPORT_INFO, TRANSCRIPT_COLUMNS } from "../endpoints.js";
import { footer, formatBytes, markdownTable, textResult, warningLines } from "../format.js";
import { rangeNotes, walkRange } from "../paging.js";
import { RowScan, columnWarnings, dropColumns, project, type ColumnSource } from "../rows.js";
import { utilizationNotes } from "../utilization.js";
import { TRANSCRIPT_FIELDS, TranscriptSourceError, apiTranscript, attachTranscripts, joinNotes, type JoinStats } from "../transcripts.js";
import { TRANSCRIPT_PAGE_CONCURRENCY, csvPathArg, withTranscripts } from "./transcripts.js";
import { LEADS_LABEL, LEADS_REPORT, checkContactsArg, collectLeads, repeatWindowArg, type FollowUpInfo } from "./leads.js";
import { SCORECARD_LABEL, SCORECARD_REPORT, walkScorecardItems } from "./scorecard.js";
import {
  READ_ONLY,
  agentIdsArg,
  endArg,
  fieldsArg,
  filenameArg,
  guarded,
  modalityArg,
  withModality,
  countReportArg,
  outputDirArg,
  reportRequest,
  resolveOutputDir,
  snapshotDateArg,
  snapshotTimeArg,
  startArg,
  tenantArg,
  whereArg,
  withExtension,
} from "./common.js";

export function registerExportTools(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    "netic_export",
    {
      title: "Export a Netic report to a file",
      description:
        "Pull every page of a report for the date range into a CSV or JSON file in the export folder, and return the path, row count, columns, and a short preview. Use this for full or large pulls instead of netic_get_*. CSV is UTF-8 with a BOM for Excel. Existing files are never overwritten. Dates are YYYY-MM-DD, both inclusive, tenant local time. Utilization ranges over 31 days are split into several requests automatically. report=text_messages writes one row per SMS (sent_at, sender, agent_name, customer_phone, assistant_phone, interaction_id). Interactions take include_transcripts (the API's AI transcript and, on calls, postTransferTranscript) and include_summary. Outbound calls carry the derived qa_* scorecard columns; report=outbound_scorecard_items writes one row per applicable scorecard item. The result lists notes and warnings (e.g. a fields or where name no row has); read warnings before trusting the file.",
      inputSchema: {
        tenant: tenantArg(ctx),
        report: countReportArg,
        modality: modalityArg.optional().describe("Required when report is interactions: call, inbound_text, or recapture_text."),
        start: startArg,
        end: endArg,
        format: z.enum(["csv", "json"]).default("csv").describe("csv (default) or json (an array of row objects)."),
        fields: fieldsArg.describe("Columns to write, in order. Omit to write every column."),
        where: whereArg,
        agent_ids: agentIdsArg,
        snapshot_date: snapshotDateArg,
        snapshot_time: snapshotTimeArg,
        check_contacts: checkContactsArg.describe("scheduler_leads only: " + (checkContactsArg.description ?? "")),
        repeat_window_days: repeatWindowArg.describe("scheduler_leads only: " + (repeatWindowArg.description ?? "")),
        include_transcript: z.boolean().default(true).describe("Outbound calls only: write the transcript and analysis columns. Default true, since they go to a file."),
        include_transcripts: z
          .boolean()
          .default(false)
          .describe(
            "Interactions only, any modality: fetch with include_transcript=all and write transcript (the AI conversation), postTransferTranscript (calls: the team's leg after a live transfer), transcriptChars, agentTurns, userTurns, and firstUserLine. Netic pages transcripts 100 rows at a time, so a month takes a while. Calls with no API transcript in the whole range fall back to the dashboard's Calls Drill Down CSV. Default false.",
          ),
        include_summary: z
          .boolean()
          .default(false)
          .describe("Interactions only: add callSummary, callSummaryIncludesHumanLeg, and callSummaryUpdatedAt (summaries exist only from about 2026-11-18). Default false."),
        csv_path: csvPathArg.describe("With include_transcripts and modality=call, a fallback used only when no call in the range has an API transcript: " + (csvPathArg.description ?? "")),
        max_rows: z.number().int().min(1).max(2_000_000).default(1_000_000).describe("Safety cap on rows written. Default 1000000."),
        filename: filenameArg,
        output_dir: outputDirArg,
        bom: z.boolean().default(true).describe("CSV only: prefix a UTF-8 BOM so Excel on Windows opens it correctly. Default true."),
      },
      annotations: READ_ONLY,
    },
    guarded(async (input) => {
      const args = withModality(input);
      const client = ctx.clientFor(args.tenant);
      const dir = resolveOutputDir(ctx, args.output_dir);
      const spool = await RowSpool.create({ dir, initialColumns: args.fields ?? [] });
      const dropTranscripts = args.report === "outbound_calls" && !args.include_transcript;
      const joinTranscripts = args.include_transcripts === true;
      if (joinTranscripts && args.report !== "interactions") {
        throw new NeticRequestError("include_transcripts works only with report=interactions and modality=call, inbound_text, or recapture_text.");
      }
      if (args.include_summary && args.report !== "interactions") {
        throw new NeticRequestError("include_summary works only with report=interactions.");
      }
      if (args.csv_path && !(joinTranscripts && args.modality === "call")) {
        throw new NeticRequestError("csv_path applies only with include_transcripts=true, report=interactions, and modality=call.");
      }
      const preview: Array<Record<string, unknown>> = [];
      const write = async (rows: Row[]) => {
        for (const raw of rows) {
          const trimmed = dropTranscripts ? dropColumns(raw, TRANSCRIPT_COLUMNS) : raw;
          const row = args.fields ? project(trimmed, args.fields) : trimmed;
          if (preview.length < 5) preview.push(row);
          await spool.push(row);
        }
      };
      let label: string;
      let result: { totalRecords: number; hasMore: boolean; scanned: number; extras: Record<string, unknown> };
      let apiCalls: number;
      let notes: string[];
      let followUp: FollowUpInfo | undefined;
      let source: ColumnSource;
      let range: string | undefined;
      try {
        if (args.report === LEADS_REPORT) {
          const leads = await collectLeads(client, args);
          const kept = leads.rows.slice(0, args.max_rows);
          await write(kept);
          label = LEADS_LABEL;
          result = { totalRecords: leads.totalRecords, hasMore: kept.length < leads.rows.length, scanned: leads.scanned, extras: {} };
          apiCalls = leads.apiCalls;
          notes = leads.notes;
          followUp = leads.followUp;
          source = leads.source;
        } else if (args.report === SCORECARD_REPORT) {
          const items = await walkScorecardItems(client, args, write);
          label = SCORECARD_LABEL;
          result = items.walked;
          apiCalls = items.apiCalls;
          notes = [`${items.items} applicable scorecard item(s) from ${items.walked.scanned} call(s); max_rows caps the calls read`];
          source = items.source;
        } else {
          const info = REPORT_INFO[args.report];
          const before = client.requestCount;
          const req = await reportRequest(client, args.report, {
            ...args,
            transcript: joinTranscripts ? "all" : undefined,
            summary: args.include_summary,
          });
          range = req.range;
          const scan = new RowScan(args.report, { where: args.where, watch: args.fields });
          const walked = await walkRange(client, args.report, req.params, req.walkStart, req.walkEnd, {
            pageSize: 5000,
            maxRows: args.max_rows,
            filter: scan.filter,
            onRows: joinTranscripts ? undefined : write,
            concurrency: joinTranscripts ? TRANSCRIPT_PAGE_CONCURRENCY : undefined,
          });
          let joinedNotes: string[] = [];
          if (joinTranscripts) {
            const joined = await joinExportTranscripts(ctx, client, walked.rows, args.modality, args.csv_path);
            await write(joined.rows.map((r) => ({ ...r, ...Object.fromEntries(TRANSCRIPT_FIELDS.map((f) => [f, r[f] ?? ""])) })));
            joinedNotes = [...joinNotes(joined.stats), ...joined.notes];
          }
          result = walked;
          label = info.label;
          apiCalls = client.requestCount - before;
          notes = [...(args.report === "utilization" ? utilizationNotes(walked.extras) : []), ...rangeNotes(walked, info.maxRangeDays), ...joinedNotes];
          source = scan;
        }
      } catch (err) {
        await spool.discard();
        throw err;
      }
      const name =
        args.filename ??
        `netic_${client.tenant}_${args.report}${args.modality ? `_${args.modality}` : ""}_${args.start}_${args.end}`;
      const out = await spool.finalize(withExtension(sanitizeFilename(name), args.format), { format: args.format, bom: args.bom });
      const warnings = columnWarnings(source, { fields: args.fields, where: args.where, added: joinTranscripts ? TRANSCRIPT_FIELDS : [] });
      const previewColumns = out.columns.filter((c) => !(TRANSCRIPT_COLUMNS as readonly string[]).includes(c) && c !== "firstUserLine").slice(0, 10);
      const text = [
        `Wrote ${out.rows} ${label} row(s) for tenant ${client.tenant} to ${out.path} (${formatBytes(out.bytes)}).`,
        `Columns (${out.columns.length}): ${out.columns.join(", ")}`,
        ...warningLines(warnings),
        out.rows > 0 ? `Preview:\n\n${markdownTable(preview, previewColumns, 80)}` : "",
        footer({
          tenant: client.tenant,
          label,
          start: args.start,
          end: args.end,
          range,
          returned: out.rows,
          totalRecords: result.totalRecords,
          hasMore: result.hasMore,
          scanned: result.scanned,
          filtered: args.where !== undefined || args.report === LEADS_REPORT || args.report === SCORECARD_REPORT,
          apiCalls,
          moreHint: "The max_rows cap was hit, so the file is partial. Raise max_rows or split the dates.",
          notes,
        }),
      ]
        .filter(Boolean)
        .join("\n\n");
      return textResult(text, {
        tenant: client.tenant,
        report: args.report,
        path: out.path,
        rows: out.rows,
        columns: out.columns,
        bytes: out.bytes,
        ...result.extras,
        preview: preview.map((r) => project(r, previewColumns)),
        ...(followUp ? { followUp } : {}),
        totalRecords: result.totalRecords,
        hasMore: result.hasMore,
        notes,
        warnings,
        apiCalls,
      });
    }),
  );
}

/**
 * Transcripts for exported interactions, fetched with include_transcript=all.
 * Rows with an API transcript are used as is. Only calls fall back to the
 * Calls Drill Down CSV (withTranscripts), and only when no row in the range
 * has one; a CSV that cannot be found then leaves the file without
 * transcripts and says why, unless csv_path named it.
 */
async function joinExportTranscripts(
  ctx: AppContext,
  client: NeticClient,
  rows: Row[],
  modality: string | undefined,
  csvPath: string | undefined,
): Promise<{ rows: Row[]; stats: JoinStats; notes: string[] }> {
  if (modality !== "call" || rows.some((r) => apiTranscript(r) !== undefined)) return { ...attachTranscripts(rows, undefined), notes: [] };
  try {
    return { ...(await withTranscripts(ctx, client, rows, csvPath)), notes: [] };
  } catch (err) {
    if (csvPath || !(err instanceof TranscriptSourceError)) throw err;
    return { ...attachTranscripts(rows, undefined), notes: [`no call in the range has an API transcript, and no Calls Drill Down CSV was used: ${err.message}`] };
  }
}
