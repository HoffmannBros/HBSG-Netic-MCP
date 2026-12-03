import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createContext } from "./context.js";
import { withSchemaCompat } from "./schema-compat.js";
import { registerAggregateTools } from "./tools/aggregate.js";
import { registerConsentTools } from "./tools/consent.js";
import { registerExportTools } from "./tools/export.js";
import { registerLeadTools } from "./tools/leads.js";
import { registerRawTools } from "./tools/raw.js";
import { registerReportTools } from "./tools/reports.js";
import { registerTenantTools } from "./tools/tenants.js";
import { registerTranscriptTools } from "./tools/transcripts.js";
import { SERVER_NAME, VERSION } from "./version.js";

const INSTRUCTIONS = `Netic is the AI voice agent, texting, and online booking platform used by Hoffmann Brothers' brands. This server reads its Reports Export API, the same rows as the Netic dashboard CSV exports.
Every tool needs tenant, one brand per tenant (stl Hoffmann STL, nash Hoffmann NSH, blue Blue Sky, ferg Ferguson STL). There is no default: if the user did not name a brand, ask, or call netic_list_tenants.
Dates are YYYY-MM-DD and both bounds are inclusive in the tenant's local time; one day is start = end.
For "how many" questions use netic_count, which walks every page and groups by up to three columns. For full pulls use netic_export. The netic_get_* tools return a sample capped by max_rows: read the footer (rows returned of totalRecords, hasMore) before stating totals from them.
Results carry warnings (and the netic_get_* tools availableColumns, every column the rows have). Read warnings before trusting a result: a fields, where, group_by, or value name that no row has is reported there, not as an error, and the result is then blank or empty. Use availableColumns instead of fetching rows to learn column names.
netic_get_utilization is the Netic Utilization Board: % booked (job hours / available hours) per business unit and group per day. null means "No shifts", over 100% is overbooked, and a group row already includes its member units. Live by default; snapshot_date is the board's Point in time. For % booked over several days use netic_count with report=utilization and aggregate=sum, never an average of daily percentages.
netic_get_scheduler_leads is the dashboard's "online scheduler leads" export: scheduler sessions where the customer gave a phone or address, booked or not. Bounced means booked=no; for who still needs a call add exclude_recovered=true, which drops leads that booked online later or got a job through a later Netic call or text. netic_count and netic_export take report=scheduler_leads for breakdowns and full files. Follow-up contacts are checked by default; each result's followUp block says what was checked and gives a caveat (phone matches only, a window of repeat_window_days, possibly still open). Pass it on when it affects the answer or the user asks how "recovered" works.
Interactions need modality (call, inbound_text, recapture_text; text is accepted for inbound_text). Text rows carry textStatus (texting, handed_off, stopped), stoppedReason (booked, opted_out, other), and handoffTeamReplied (handed_off texts: did a team member reply; Netic leaves transferAnswered blank on texts). Inbound texts include Google LSA message leads and web-form leads, whose customer turns are not SMS, so netic_get_text_messages has no customer messages for them; read their transcript. Timestamps ending in Z are UTC; the netic_get_* tools take local_times=true to convert them to tenant local time. netic_get_interactions takes include_transcript (ai or all; pages of 100, keep max_rows small), include_summary, and activity_since (texts only, creation window of at most 45 days). Booking columns vary by provider (ServiceTitan, Cargas, or session-based). Outbound call transcripts are omitted inline unless include_transcript=true.
netic_get_text_messages has one row per SMS: sender is customer, ai (including automated and campaign sends), or human_agent with agent_name. Days are the tenant's local days. Messages by sender or agent: netic_count report=text_messages group_by ["sender"] or ["agent_name"].
netic_get_sms_consent lists SMS consent per phone (globalSmsStatus, promotionalSmsStatus, fsmDoNotText) with counts over every row, a crossTab of the three, and promotionalOptedInNotEligible; a full read takes a few seconds. For counts pass counts_only=true so no phone numbers come back. campaignEligible means global subscribed, promotional opted_in, and fsmDoNotText not true; promotional unknown is not eligible. A phone with no consent event is not listed, and "not listed" does not mean consented.
Outbound CSR call QA: netic_get_outbound_calls rows are human CSR calls placed from ServiceTitan (not the Netic AI agent's inbound calls), and each carries Netic's AI scorecard of how the CSR handled the call: qa_score (0 to 1, graded against sections such as Recorded Line / All Parties Aware, Full Understanding, Equipment Options, Options Were Reviewed), qa_is_lead, qa_is_booked, qa_is_flagged, qa_is_excused (blank when the call has no scorecard), qa_scored_items, qa_na_items. Average score per CSR: netic_count report=outbound_calls aggregate=avg value=qa_score group_by ["agent_name"]. Flagged calls per CSR: netic_count group_by ["agent_name","qa_is_flagged"]. Which items CSRs miss most: netic_count report=outbound_scorecard_items aggregate=avg value=score group_by ["section","item"] (groups come largest first; the lowest avg is the weakest item; add agent_name for each CSR's weak spots). A call's per-item reasons: netic_get_outbound_calls include_scorecard=true. What CSRs or customers said: netic_search_call_transcripts and netic_get_call_transcripts with source=outbound.
Inbound transcripts come from the API: AI calls (what callers and the Netic agent said, plus the team's leg after a live transfer) and, with source=text, text conversations (modality inbound_text or recapture_text). Use netic_search_call_transcripts to count and find conversations by what was said (speaker user, agent, team for the human leg, or any; for what callers asked about, use speaker=user, since the AI's scripted lines, e.g. its membership pitch mentioning the manufacturer warranty, otherwise inflate counts), netic_get_call_transcripts to read or classify them in batches (follow next_offset; never try to load a whole month at once), and netic_export report=interactions include_transcripts=true for a file. To classify many calls cheaply, use netic_get_call_transcripts summaries_only=true, which returns Netic's call summaries; summaries exist only from about 2026-11-18, so read full transcripts for earlier calls. A Calls Drill Down CSV is used only as a fallback when the API returns no transcripts (or csv_path is given); the footer says where transcripts came from. A large range (a few days of stl calls fit) can stop at the time budget (about 30 s): the result is then partial (timedOut true), covers start through coveredThrough only, and continueWith gives the start, end, and (search) a token. Pass the token back as continue_token with that start: runningTotal then holds matched, searched, and group counts for the whole range so far, so do not add them by hand, and estimatedCallsLeft says about how many calls remain. Tell the user the answer spans several calls. netic_get_call_transcripts gives each inbound call's transferAnswered; call summaries, like transcripts, contain names, addresses, and phones.
Rows contain customer names, phones, and addresses; do not repeat them beyond what the user asked for.`;

export function buildServer(env: NodeJS.ProcessEnv = process.env): McpServer {
  const ctx = createContext(env);
  const server = new McpServer({ name: SERVER_NAME, version: VERSION }, { instructions: INSTRUCTIONS });
  registerTenantTools(server, ctx);
  registerReportTools(server, ctx);
  registerLeadTools(server, ctx);
  registerAggregateTools(server, ctx);
  registerTranscriptTools(server, ctx);
  registerExportTools(server, ctx);
  registerRawTools(server, ctx);
  registerConsentTools(server, ctx);
  for (const warning of ctx.config.warnings) console.error(`[hbsg-netic] ${warning}`);
  if (ctx.tenantNames().length === 0) {
    console.error("[hbsg-netic] No tenants are configured; tools will return a configuration error until one is.");
  }
  return server;
}

async function main(): Promise<void> {
  const server = buildServer();
  await server.connect(withSchemaCompat(new StdioServerTransport()));
}

main().catch((err: unknown) => {
  console.error("[hbsg-netic] fatal:", err);
  process.exit(1);
});
