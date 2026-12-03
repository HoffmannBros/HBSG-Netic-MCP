import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { NeticRequestError, SMS_CONSENT_PATH, type QueryParams } from "../client.js";
import { CONSENT_COLUMNS, projectConsent, summarizeConsent } from "../consent.js";
import type { AppContext } from "../context.js";
import { footer, markdownTable, textResult } from "../format.js";
import { walkCursor } from "../paging.js";
import { READ_ONLY, guarded, tenantArg } from "./common.js";

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

const ABSENT_NOTE =
  "Only phones with an opt-in or opt-out event are listed. A phone that is not listed has no consent record: that is not consent, so treat its promotional status as unknown.";
const ELIGIBLE_NOTE =
  "campaignEligible = globalSmsStatus subscribed, promotionalSmsStatus opted_in, and fsmDoNotText not true (Netic's campaign rule; promotional unknown is not consent).";

export function registerConsentTools(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    "netic_get_sms_consent",
    {
      title: "Get Netic SMS consent",
      description:
        "Netic's SMS consent ledger: one row per customer phone that has an opt-in or opt-out event, with globalSmsStatus (subscribed, or opted_out: send no SMS at all), promotionalSmsStatus (opted_in, opted_out, or unknown), fsmDoNotText (ServiceTitan's own Do Not Text flag; null when unknown), the last consent event's type and source (e.g. text, online_scheduler, cxr_booking, service_titan, manual_dashboard), and updatedAt. " +
        "Each row also carries campaignEligible: true only when global is subscribed, promotional is opted_in, and fsmDoNotText is not true; promotional unknown is not consent. " +
        "Phones with no consent event are absent, so a phone that is not listed does not mean consented. " +
        "Look up one phone with phone_number (E.164, e.g. +15555550100) or a ServiceTitan customer with service_titan_customer_id. Without them it reads the whole ledger (a few thousand rows, a few seconds) and returns counts by globalSmsStatus, promotionalSmsStatus, and fsmDoNotText plus the campaignEligible count over every row; updated_since limits it to rows changed since an instant. " +
        "Counts include crossTab (rows per globalSmsStatus x promotionalSmsStatus x fsmDoNotText, each marked campaignEligible) and promotionalOptedInNotEligible (promotional opted_in but excluded, split by global opted_out and fsmDoNotText true). " +
        "Rows inline are capped by max_rows; the counts always cover every row read. For aggregate questions pass counts_only=true (or max_rows=0) so no phone numbers come back.",
      inputSchema: {
        tenant: tenantArg(ctx),
        phone_number: z
          .string()
          .regex(/^\+[1-9]\d{6,14}$/, "phone_number must be E.164, e.g. +15555550100")
          .optional()
          .describe("Customer phone in E.164 format, e.g. +15555550100."),
        service_titan_customer_id: z
          .union([z.number().int().positive(), z.string().regex(/^\d+$/)])
          .optional()
          .describe("ServiceTitan customer id: every consent row for that customer's phones."),
        updated_since: z
          .string()
          .optional()
          .describe("ISO 8601 instant with an offset or Z, e.g. 2026-11-01T00:00:00-06:00. Only rows whose updatedAt is at or after it."),
        max_rows: z
          .number()
          .int()
          .min(0)
          .max(5000)
          .default(50)
          .describe("Rows to return inline. Default 50; 0 returns counts only, with no phone numbers or customer ids. Counts cover every row read regardless."),
        counts_only: z
          .boolean()
          .default(false)
          .describe("Return only the counts (same as max_rows=0): no rows, so no phone numbers or customer ids. Use it for aggregate questions."),
      },
      annotations: READ_ONLY,
    },
    guarded(async (args) => {
      const client = ctx.clientFor(args.tenant);
      const params: QueryParams = {};
      if (args.phone_number) params.phoneNumber = args.phone_number;
      if (args.service_titan_customer_id !== undefined) params.serviceTitanCustomerId = String(args.service_titan_customer_id);
      if (args.updated_since !== undefined) {
        if (!ISO_INSTANT.test(args.updated_since) || Number.isNaN(Date.parse(args.updated_since))) {
          throw new NeticRequestError(`updated_since must be an ISO 8601 instant with an offset or Z, e.g. 2026-11-01T00:00:00Z; got "${args.updated_since}".`);
        }
        params.updatedSince = args.updated_since;
      }
      const lookup = params.phoneNumber !== undefined || params.serviceTitanCustomerId !== undefined;

      // Every page is read so the counts cover the whole ledger (live 2026-12-02: about 7 to 8 thousand rows, two pages, under 5 s).
      const walk = await walkCursor(client, SMS_CONSENT_PATH, params, { limit: 5000, maxRows: Infinity });
      const summary = summarizeConsent(walk.rows);
      const maxRows = args.counts_only ? 0 : (args.max_rows ?? 50);
      const rows = walk.rows.slice(0, maxRows).map(projectConsent);
      const hasMore = walk.rows.length > rows.length;
      const columns = [...CONSENT_COLUMNS];
      const gap = summary.promotionalOptedInNotEligible;

      const notes = [ELIGIBLE_NOTE];
      if (lookup && walk.rows.length === 0) {
        notes.unshift("No consent record for this lookup. Netic has no opt-in or opt-out event for it; that does not mean consented, so treat promotional consent as unknown.");
      } else {
        notes.push(ABSENT_NOTE);
      }
      const filters: Record<string, string> = {};
      if (params.phoneNumber !== undefined) filters.phoneNumber = String(params.phoneNumber);
      if (params.serviceTitanCustomerId !== undefined) filters.serviceTitanCustomerId = String(params.serviceTitanCustomerId);
      if (params.updatedSince !== undefined) filters.updatedSince = String(params.updatedSince);
      const scope = Object.keys(filters).length > 0 ? Object.entries(filters).map(([k, v]) => `${k}=${v}`).join(", ") : "whole ledger";

      const fmt = (c: Record<string, number>) => Object.entries(c).map(([k, v]) => `${k} ${v}`).join(", ") || "none";
      const text = [
        `SMS consent rows: ${summary.rows} (${scope}). campaignEligible: ${summary.campaignEligible}.`,
        `globalSmsStatus: ${fmt(summary.globalSmsStatus)}. promotionalSmsStatus: ${fmt(summary.promotionalSmsStatus)}. fsmDoNotText: ${fmt(summary.fsmDoNotText)}.`,
        `Promotional opted_in but not campaignEligible: ${gap.rows} (global opted_out ${gap.globalOptedOut}, fsmDoNotText true ${gap.fsmDoNotText}; a row can have both).`,
        "",
        `Cross-tab (global / promotional / fsmDoNotText: rows):\n${summary.crossTab.map((c) => `- ${c.globalSmsStatus} / ${c.promotionalSmsStatus} / ${c.fsmDoNotText}: ${c.rows}${c.campaignEligible ? " (eligible)" : ""}`).join("\n")}`,
        "",
        maxRows === 0 ? "Counts only: no rows returned." : markdownTable(rows, columns),
        "",
        "Warnings: none.",
        "",
        footer({
          tenant: client.tenant,
          label: "SMS consent",
          start: "",
          end: "",
          range: scope,
          returned: rows.length,
          totalRecords: summary.rows,
          hasMore,
          moreHint: maxRows === 0 ? "Counts only; every row was counted." : "Every row was counted; raise max_rows (up to 5000) to see more inline, or look up one phone_number.",
          apiCalls: walk.pages,
          notes,
        }),
      ].join("\n");

      return textResult(text, {
        tenant: client.tenant,
        filters,
        rows,
        columns,
        returned: rows.length,
        totalRows: summary.rows,
        hasMore,
        pages: walk.pages,
        counts: {
          globalSmsStatus: summary.globalSmsStatus,
          promotionalSmsStatus: summary.promotionalSmsStatus,
          fsmDoNotText: summary.fsmDoNotText,
        },
        campaignEligible: summary.campaignEligible,
        promotionalOptedInNotEligible: gap,
        crossTab: summary.crossTab,
        countsOnly: maxRows === 0,
        warnings: [],
        notes,
      });
    }),
  );
}
