import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import fsp from "node:fs/promises";
import { z } from "zod";
import { SUMMARY_PAGE_CAP, TRANSCRIPT_PAGE_CAP, isEnvelope } from "../client.js";
import type { AppContext } from "../context.js";
import { sanitizeFilename, uniquePath } from "../csv.js";
import { ACTIVITY_SINCE_MAX_DAYS, INTERACTIONS_PATH, PATH_PREFIX, REPORT_INFO, SMS_CONSENT_PATH, TEXT_MESSAGES_PATH, UTILIZATION_PATH } from "../endpoints.js";
import { formatBytes, textResult } from "../format.js";
import { READ_ONLY, guarded, outputDirArg, resolveOutputDir, tenantArg, withExtension } from "./common.js";

const SPEC_PATHS = Object.values(REPORT_INFO)
  .filter((r) => r.path !== UTILIZATION_PATH && r.dateKind === "date")
  .map((r) => r.path)
  .join(", ");

/** Inline JSON cap, in characters, for responses that are not the row envelope. */
const BODY_CAP = 20_000;

export function registerRawTools(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    "netic_api_call",
    {
      title: "Call the Netic API directly",
      description:
        `Escape hatch for anything the typed tools do not cover. GET only; the path must start with ${PATH_PREFIX} or be exactly ${SMS_CONSENT_PATH}, and web/leads (which submits real leads) is refused. Params use the API's own names. ` +
        `${SPEC_PATHS}: createdOnOrAfter and createdBefore (YYYY-MM-DD, both inclusive), page, pageSize (1 to 5000); interactions also need modality, outbound calls take agentId and always get format=json. ` +
        `${INTERACTIONS_PATH} also takes include_transcript (ai or all; pageSize at most ${TRANSCRIPT_PAGE_CAP}), include_summary (true; pageSize at most ${SUMMARY_PAGE_CAP} without a transcript), and activitySince (inbound_text or recapture_text only, ISO 8601 with an offset or Z; the creation window may then span at most ${ACTIVITY_SINCE_MAX_DAYS} days). ` +
        `${TEXT_MESSAGES_PATH}: sentAtOrAfter and sentBefore, ISO 8601 timestamps with an offset or Z (a bare date is refused), half-open [sentAtOrAfter, sentBefore); page, pageSize; always gets format=json. ` +
        `${UTILIZATION_PATH}: startDate and endDate (YYYY-MM-DD, both inclusive, at most 31 days per request), snapshotDate (YYYY-MM-DD, not in the future; alone means the end of that day), snapshotTime (HH:mm, needs snapshotDate), page, pageSize. ` +
        `${SMS_CONSENT_PATH}: SMS consent per phone, cursor-paged: updatedSince (ISO 8601), phoneNumber (E.164), serviceTitanCustomerId, cursor (the previous page's nextCursor), limit (1 to 5000). ` +
        "No auto-paging; data rows are capped by max_items, and save_as writes the full response to a JSON file.",
      inputSchema: {
        tenant: tenantArg(ctx),
        path: z.string().min(1).describe(`Request path starting with ${PATH_PREFIX}, or exactly ${SMS_CONSENT_PATH}.`),
        params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("Query parameters, by the API's names."),
        max_items: z.number().int().min(1).max(5000).default(50).describe("Maximum data rows to return inline. Default 50."),
        save_as: z.string().optional().describe("File name to save the full JSON response into the export folder."),
        output_dir: outputDirArg,
      },
      annotations: READ_ONLY,
    },
    guarded(async ({ tenant, path, params, max_items, save_as, output_dir }) => {
      const client = ctx.clientFor(tenant);
      const before = client.requestCount;
      const data = await client.get<unknown>(path, params ?? {});
      const apiCalls = client.requestCount - before;
      let savedPath: string | undefined;
      let savedBytes = 0;
      if (save_as) {
        const dir = resolveOutputDir(ctx, output_dir);
        await fsp.mkdir(dir, { recursive: true });
        savedPath = await uniquePath(dir, withExtension(sanitizeFilename(save_as), "json"));
        const body = JSON.stringify(data, null, 2);
        await fsp.writeFile(savedPath, body, "utf8");
        savedBytes = Buffer.byteLength(body);
      }
      const saved = savedPath ? `Saved full response to ${savedPath} (${formatBytes(savedBytes)}).` : "";
      if (isEnvelope(data)) {
        const shown = data.data.slice(0, max_items);
        const p = data.pagination;
        const cursor = p as unknown as { limit?: unknown; nextCursor?: unknown };
        const cursored = p.page === undefined && (cursor.nextCursor !== undefined || cursor.limit !== undefined);
        const pageLine = cursored
          ? `---\ntenant ${client.tenant} · limit ${String(cursor.limit)} · hasMore: ${p.hasMore}${p.hasMore ? ` · next cursor ${String(cursor.nextCursor)}` : ""}`
          : `---\ntenant ${client.tenant} · page ${p.page} of ${p.totalPages} · pageSize ${p.pageSize} · totalRecords ${p.totalRecords} · hasMore: ${p.hasMore}`;
        const text = [
          `${data.data.length} row(s) on this page from ${path} for tenant ${client.tenant}${shown.length < data.data.length ? `, showing ${shown.length}` : ""}. ${apiCalls} API call(s).`,
          saved,
          "```json",
          JSON.stringify(shown, null, 2),
          "```",
          pageLine,
        ]
          .filter(Boolean)
          .join("\n\n");
        const { data: _rows, pagination: _p, ...extras } = data;
        const warnings: string[] = [];
        if (shown.length < data.data.length) warnings.push(`Only ${shown.length} of the ${data.data.length} rows on this page are returned (max_items); raise max_items or use save_as.`);
        if (p.hasMore) {
          warnings.push(
            cursored
              ? `More rows follow; this tool does not auto-page. Pass cursor=${String(cursor.nextCursor)} for the next page.`
              : `This is page ${p.page} of ${p.totalPages} (${p.totalRecords} rows in all); this tool does not auto-page, so use netic_count or netic_export for totals.`,
          );
        }
        return textResult(text, { tenant: client.tenant, path, ...extras, pagination: p, returned: shown.length, rows: shown, savedPath, warnings, apiCalls });
      }
      const json = JSON.stringify(data, null, 2);
      const truncated = json.length > BODY_CAP;
      const text = [
        `Response from ${path} for tenant ${client.tenant}. ${apiCalls} API call(s).${truncated ? ` Truncated to ${BODY_CAP} characters; use save_as for all of it.` : ""}`,
        saved,
        "```json",
        json.slice(0, BODY_CAP),
        "```",
      ]
        .filter(Boolean)
        .join("\n\n");
      const warnings = truncated ? [`The response is over ${BODY_CAP} characters, so the body is left out here; use save_as to get all of it.`] : [];
      return textResult(text, { tenant: client.tenant, path, ...(truncated ? { truncated: true } : { body: data }), savedPath, warnings, apiCalls });
    }),
  );
}
