# next_steps.md

Handoff state for HBSG-Netic-MCP.

**Last updated:** 2026-12-03 (v0.7.0 released: fixes from the 2026-12-02 live test, see the
first section below; `dist/hbsg-netic-0.7.0.mcpb`, not yet installed. Before that, 2026-12-02:
v0.6.0 released: spec v1.4.0, API transcripts, call summaries,
SMS messages, SMS consent, transcript time budget. Merged to `main`, tagged, GitHub Release
with `dist/hbsg-netic-0.6.0.mcpb`. Gate 303 pass; smoke OK on all four tenants. Not yet
installed in Claude Desktop.)

## Goal

Claude Desktop extension (.mcpb) over the Netic Reports Export API: the read-only,
tenant-scoped JSON version of the Netic dashboard CSV exports, for four tenants (stl, nash,
blue, ferg). TypeScript on Node, bundled to one file with esbuild, mirroring
`HBSG Searchlight MCP`. Team members install the bundle and paste per-tenant tokens.

Plans: `~/.claude/plans/we-re-going-to-build-abstract-pike.md` (v0.1.0) and
`~/.claude/plans/pasted-content-id-2a3f-add-support-wiggly-bunny.md` (v0.2.0 utilization and
inline rows; done), `~/.claude/plans/c-users-justin-schmidt-downloads-online-foamy-squid.md`
(v0.3.0 online scheduler leads; done), `~/.claude/plans/in-a-previous-cowork-jazzy-meerkat.md`
(v0.4.0 inbound call transcripts; done).

## Where things stand

| Step | Status |
|---|---|
| Repo, scaffold, remote `HoffmannBros/HBSG-Netic-MCP` | done, pushed to `main` |
| Tenant config loader, GET-only client (web/leads blocked) | done |
| 14 read-only tools, server entry, schema compat | done (v0.2.0 added `netic_get_utilization`, v0.3.0 `netic_get_scheduler_leads`, v0.4.0 `netic_search_call_transcripts` and `netic_get_call_transcripts`) |
| Tests (`npm test`) | 208 pass (v0.5.0): unit, stdio handshake, every tool against a local fake API |
| Inbound call transcripts (v0.4.0): search, batched get, `netic_export include_transcripts` | built 2026-09-30; nash 8/30 to 9/30 joined 3,875 of 3,875 CSV transcripts to 4,034 API calls, 0 ambiguous. Smoke passes on nash (CSV present) and stl (no CSV, clear error) |
| Online scheduler leads: tool, `report=scheduler_leads` in count and export | done 2026-09-30; 807 of 807 rows and all 15 columns match the dashboard CSV (blue, 8/30 to 9/30) |
| Rows missing from tool results (only `structuredContent` reaches the model) | fixed in v0.2.0: rows now in `structuredContent` for get, api_call, and export preview |
| Utilization: tool, `netic_count aggregate=sum`, export, api_call docs | done; 70 of 70 UI cells match (`docs/utilization-ui-findings.md`) |
| `.env` with the four tokens | done (Justin pasted them; gitignored) |
| `npm run probe`, all four tenants | done 2026-09-25; findings in `docs/netic-api.md` |
| Drift fixes from the probe | done: default columns, scheduler-bookings 500 retry and hint |
| `npm run smoke`, all four tenants | **passed** 2026-09-30 (ferg's 45-day utilization call got one Netic 500 at 15 s; the rerun passed) |
| `npm run pack` | passes; `dist/hbsg-netic-0.5.0.mcpb` (2026-11-11) |
| Install the .mcpb in Claude Desktop and try it | done 2026-09-29: installed over v0.1.0, works, rows inline |
| Install v0.3.0 in Claude Desktop | done 2026-09-30: installed over v0.2.0, both test questions answered correctly |
| Install v0.4.0 in Claude Desktop | done before 2026-10-22 (date not recorded): the transcript tools show up in the connector |
| Tag and GitHub Release | done: `v0.5.0` 2026-11-11 (`v0.4.0` 2026-10-22, `v0.3.0` 2026-09-30, `v0.2.0` before it; v0.1.0 was never released) |

## v0.7.0: fixes from Justin's 2026-12-02 live test (released 2026-12-03; not yet installed)

Nine reported problems, all in the working tree; `npm test` 318 pass. Live check through the
built server: stl November "warranty" search now 34 s and 32 s wall clock per call (was about
52 s), running totals add up across calls; blue consent counts_only returns no phones.

- Transcript budget 30 s plus a 6 s hard stop (`NETIC_TRANSCRIPT_BUDGET_MS` still overrides).
  Search returns `continueWith.token`; `continue_token` gives `runningTotal` (matched, searched,
  groups) and `estimatedCallsLeft`. Footer now "listed N of M matches; X calls scanned (Y with
  transcripts)" plus `countsExplained`.
- speaker=user documented for "callers asking about X" (AI's warranty line inflated counts).
- Texts: `handoffTeamReplied`; modality "Call" on text rows is Netic's value, now warned;
  the empty message joins are Google LSA message leads and web forms, which are not SMS (see
  `docs/netic-api.md` 2026-12-03). `modality=text` alias. Interactions truncate table cells
  only; the text now points to `netic_get_call_transcripts ids`.
- Consent: `counts_only` / `max_rows=0`, `crossTab`, `promotionalOptedInNotEligible`.
- Call transcripts: `max_total_chars` capped at 80k with a warning; `transferAnswered` beside
  each call; summary PII warning; `summaries_only` on a range ending before 2026-11-18 returns
  transcripts (`summariesFellBack`), and a straddling range names the skipped calls.
- `local_times=true` on the netic_get_* report tools; footer notes say which columns are UTC.
- Every tool prints "Warnings: none." when there are none; the column list shows with `fields`.
- `phoneNumber` dropped from interaction default columns.
- QA scores: not a regression. 83 of 139 nash scorecards (11/23 to 11/29) are all N/A with
  `aggregate_score` 0; graded calls average 0.463. Left unchanged at Justin's instruction;
  candidate fix: treat `qa_score` as blank when `qa_scored_items` is 0.

Released: tag `v0.7.0`, GitHub Release with `dist/hbsg-netic-0.7.0.mcpb` (pack OK, 16
tools, 318 tests). Pack again used a Python `unzip` stand-in on PATH. Next: install it in
Claude Desktop and rerun the six test questions; `package-lock.json` is now in step (0.7.0).

## v0.6.0 (released 2026-12-02; not yet installed)

Plan: `docs/plans/2026-12-02-v0.6.0-spec-1.4.md`, run with `/jtron9k-run-plan` (W1-A, W1-B,
W2-A, W2-B, W2-C by sub-sessions; W3 by the parent).

- Inbound call and text transcripts from the API (`include_transcript=all`, 100-row pages, 4
  in flight); the Drill Down CSV is a fallback. `source=text`, `speaker=team` (post-transfer
  leg), `summaries_only` (call summaries, from about 2026-11-18).
- `netic_get_text_messages` and `report=text_messages` (local days to offset timestamps via
  the tenant time zone); interactions `include_transcript`, `include_summary`,
  `activity_since`; text status columns.
- `netic_get_sms_consent` (the one path outside `/api/public/metrics/`). Full walk: nash 7,323
  rows in 4.2 s, blue 8,239 in 4.8 s, stl 20.8 s through the tool.
- Vendor spec v1.4.0, spec keys, probe checks: no new drift on all four tenants.
- W2-D (added after hand-back, Justin's call): transcript walks run 8 pages in flight (no 429s
  live on stl at 8) under a 40 s budget with a 48 s hard stop, and return a partial result cut
  to whole days with `continueWith` when it runs out. stl November is 14,716 calls (148 pages),
  so a stl month always takes several calls (about a week each).
- Verified: `npm test` 303 pass; `npm run pack` passes (`dist/hbsg-netic-0.6.0.mcpb`, 16
  tools); smoke OK on nash, blue, ferg with the transcript folder pointed at an empty temp dir.
  One month of inbound transcripts: nash 15.4 s, blue 30.3 s, ferg 4.9 s; stl stops at 47.4 s
  with a partial result for 11-02 to 11-08 (3,449 of 15,303 calls) and a continue point.

Open:

- `netic_export include_transcripts` has no time budget, so a big stl month can still hit 60 s.
- `csv_path` means "use this CSV" in the transcript tools but "fallback only" in
  `netic_export`; make export match.
- `pack.sh` needs `unzip`, which this machine lacks; pack ran with a temporary Python stand-in
  on PATH. Consider a Node or Python check in the script.
- `package-lock.json` still says 0.1.0 (stale since v0.1.0; pack does not check it).

## v0.5.0 (released 2026-11-11; not yet installed)

From a probe rerun and a read of 103 past tool calls (live findings: `docs/netic-api.md`,
2026-11-11). Built by two Opus sub-agents, reviewed here.

- **Model-visible columns and warnings.** Every get tool returns `availableColumns`, and
  every tool returns `warnings` (unknown `fields`, `where`, `group_by`, or `value` names; the
  utilization group/unit mix) and `notes` (the footer notes) in `structuredContent`. Before,
  sessions fetched one row over and over to learn column names, and a wrong name gave blank
  rows with no error.
- **Utilization split on a server error.** `walkRange` halves a window that returns 500, 502,
  or 504 and walks the halves in date order, down to one day, with no row emitted twice. Live:
  stl 2026-09-10 to 09-23, a 500 since at least 11-05, now returns 322 rows in 3 requests.
- **Outbound QA scorecards.** `qa_score`, `qa_is_lead`, `qa_is_booked`, `qa_is_flagged`,
  `qa_is_excused`, `qa_scored_items`, `qa_na_items` on every outbound row;
  `include_scorecard` adds `qa_items`; `netic_count aggregate=avg value=<column>` for any
  report; derived report `outbound_scorecard_items` (count and export); the transcript tools
  take `source=outbound`.
- Verified: `npm test` 208 pass; `npm run smoke -- stl` passes with new checks for all three.
  `npm run smoke` also passes on nash, blue, and ferg (2026-11-11); blue's 09-10 to 09-23
  utilization window needed 3 splits (7 requests). Scorecards cover 37 to 58% of outbound
  calls per tenant for 11-04 to 11-10.

Left for later:

- 31-day windows for long interaction ranges (a 366-day request runs 45 to 89 s against the
  MCP client's 60 s timeout), and a short cache for identical GETs (scheduler bookings, past
  utilization snapshots).
- `netic_api_call` with a truncated non-envelope body returns `truncated: true` and no body in
  `structuredContent`; a warning says so, but a preview key would fix it.
- `netic_export` has no `include_scorecard`, so its JSON has the flat `qa_*` columns but no
  `qa_items`.
- `apiCalls` is a delta of a shared counter, so parallel tool calls inflate it.
- Network timeouts (status 0) on utilization are not split, only 500, 502, and 504.

## Next actions, in order

1. Install `dist/hbsg-netic-0.6.0.mcpb` in Claude Desktop over v0.4.0 and try: "classify last
   week's NASH escalations by what the caller wanted" (no CSV needed now), an STL month search
   (expect a partial result with a continue point), and "average outbound QA score by CSR for
   NASH last week".
2. Fix the v0.6.0 open items: a time budget for `netic_export include_transcripts`, and
   `csv_path` meaning the same in export as in the transcript tools.
3. Send Netic the still-open asks in `docs/netic-requests.md` (2, 4, and 5: interaction id in
   the CSVs, scheduler-bookings timeouts, inbound CSR call scores).
4. Share the release with the team:
   https://github.com/HoffmannBros/HBSG-Netic-MCP/releases/tag/v0.6.0 (v0.2.0 to v0.5.0
   were never announced either).
4. Build the Cowork daily bounced digest on top of `netic_get_scheduler_leads` (`booked=no,
   exclude_recovered=true, start=end=yesterday`).
5. Anything from "Ideas not built" only when someone asks for it.

## Verified facts (live 2026-09-25 unless noted)

- Inbound AI call transcripts (2026-09-30): not in the public API under any param or path;
  only the dashboard Calls Drill Down CSV has them (`AI Call Transcript`). The texts export has
  none. The CSV has no interaction id; phone plus minute, then ServiceTitan call id, then total
  duration joins it exactly. Details in `docs/netic-api.md`.
- Both date bounds are inclusive; single-day totals sum exactly to the week on all tenants.
- No maximum date range: 731 days returns 200. Latency grows with range (stl interactions
  at pageSize 1: 31 d 4 s, 92 d 20 s, 366 d 61 s). So no range chunking was built.
- pageSize 5001 and 0 get 400. End before start gets 200 with no rows, not an error.
- Scheduler bookings: 9 to 16 s per cold request regardless of range, and a 500 past about
  15 s. A retry often lands, and warm calls answer in under 2.5 s. The client retries 500s
  on that endpoint only.
- Every tenant is ServiceTitan (TGL and scheduler-bookings shapes). Ferguson has no TGL or
  outbound calls; only Ferguson and STL have referrer bookings.
- Row `tenant` values: `STL Hoffmann`, `NASH Hoffmann`, `Blue Sky`, `Ferguson`.
- Tokens are HS256 JWTs with `tenant_id` and `iat` and no expiry. A signature that decodes
  to 31 bytes instead of 32 means a truncated paste (it happened with stl).
- `gh` is installed on this Windows machine (`C:\Program Files\GitHub CLI\gh.exe`).
- Utilization (not in the vendor spec): `startDate`/`endDate`, 31 inclusive days max,
  `snapshotDate` alone means 23:59:59.999 local, `snapshotTime` without a date is a 400, a
  future snapshot date is a 400, end before start is a 400. Envelope adds `timeZone`
  (America/Denver for blue, America/Chicago for stl, nash, ferg) and `snapshotAt`. Rows per
  day: blue 14, stl 22, nash 20, ferg 16. Full detail in `docs/netic-api.md` and
  `docs/utilization-ui-findings.md`.
- The Utilization Board UI calls an internal `/api/dashboard/capacity/utilization-board`,
  not the public endpoint, but the values agree cell for cell.
- Online scheduler leads (2026-09-30): the dashboard export is `scheduler/sessions` with a
  phone or street address; mapping and parity in `docs/netic-api.md`. Last Known Step is not
  in the public API. Values are untrimmed in the export (trailing spaces in City).
- `netic_get_interactions` with a narrow `where` over a month walks 100-row pages and can pass
  the MCP client's 60 s timeout; `netic_export` with the same `where` uses 5000-row pages.
- Global `core.autocrlf` is on; `.gitattributes` keeps `*.sh` LF so `pack.sh` runs.

- Inbound CSR call scores (2026-11-17): the dashboard Call Scoring page reads
  `/api/dashboard/enterprise/call-scoring/*` on `hoffmann.netic.ai` with an httpOnly login
  cookie; the active tenant comes from the session, not the URL. A tenant token gets 401 on
  both hosts. No export button on Overview, CXR Leaderboard, or Call Review. Guessed public
  paths (`calls/inbound`, `call-scoring/calls`, `calls/scores`) are 404, and
  `calls/outbound` ignores `direction`. Endpoints seen (all GET): `calls?limit&date_from&
  date_to&sort_by&sort_order&is_flagged` (cursor paged: `data`, `next_cursor`,
  `pageInfo.total`; rows have `call_score_id`, `rubric_id`, `created_at`, rep
  `first_name`/`last_name`, `is_lead`, `is_booked`, `is_flagged`, `is_excused`,
  `is_all_na`, `summary`, `score`, `call_duration`), `calls/{id}` (adds `transcript`,
  `customerPhone`, `crm.callId`, `aggregateScore`, `sections[].parameters[]` with
  `weight`, `score`, `llmReason`, `isNotApplicable`), `rubrics`, `rubric-groups`
  (`call_direction`), `aggregate`, `tenant/parameter-performance`,
  `tenant/score-time-series`. The ask to Netic is item 5 in `docs/netic-requests.md`.

## Decisions worth knowing

- `netic_get_*` put rows in both the text (a markdown table) and `structuredContent.rows`
  (projected to the shown columns). v0.1.0 kept rows out of `structuredContent` to avoid
  sending them twice, but Claude's client then shows the model only the structured object,
  so the rows never arrived. `netic_api_call` returns `rows` (envelopes) or `body` (other JSON
  up to 20k characters), and `netic_export` returns a 5-row `preview`.
- Utilization: `board` is a derived column, "N jobs · X%" or "N jobs · No shifts", so answers
  match what people see in Netic. `type` and `name` filter client-side (the API ignores them).
  Ranges over 31 days split into consecutive 31-day requests with a dedupe safeguard;
  `page` with a split range is refused. `aggregate=sum` recomputes % from summed hours (a
  single row keeps Netic's own value, which is computed from unrounded hours) and warns when
  group and unit rows are mixed.
- A snapshot date is refused locally only when it is in the future everywhere (after today in
  UTC+14); nearer cases are left to Netic, which knows the tenant timezone.
- Interaction default columns now include `postTransferOutcome`, `jobId`, and
  `callDurationTotal` (undocumented but present everywhere). Session defaults use
  `session_created_at`, `session_source`, and `device_type`.
- A `where` equality filter (client-side) is on the get, count, and export tools. The
  sessions tool also takes `status` and `last_step`, which map onto it.
- `netic_export` keeps outbound transcripts by default (they go to a file);
  `netic_get_outbound_calls` drops them by default.
- The probe's deliberately invalid calls bypass the client preflight through `rawGet`, which
  accepts only the six report paths. The day's `summary.json` merges per tenant, so
  `npm run probe -- stl` keeps the other tenants' results.
- Scheduler leads: `booked_later` and `contacted_later` count only within `repeat_window_days`
  (default 7) of each session, so a lead's flags do not depend on how long a range was asked
  for. The plan only widened the fetch; the per-lead cap was added after a hand check found a
  first contact 16 days out being counted in a month-long pull. Contacts match by phone only
  (interactions carry no address), at or after the session's minute. `recovered` = booked
  later, or the contact has a job id or category Booked.
- Scheduler leads results carry a `followUp` block in `structuredContent` (contactsChecked,
  window, windowStillOpen, and a caveat line), since the footer notes never reach the model.
  The tool description and `INSTRUCTIONS` tell the agent to relay the caveat when it matters.
- Range windowing was tried for scheduler bookings and backed out: latency does not depend on
  range there, so splitting only multiplies slow calls.

## Ideas not built (YAGNI until asked)

- Incremental sync using the `updatedAt` and `postTransferUpdatedAt` watermarks (booked-later
  reconciliation moves the second one, not the first).
- Joining to ServiceTitan by job id or call id (the ServiceTitan MCP is a sibling).
- Date bucketing in `netic_count` (group by day, week, or month); dates differ per endpoint
  (`MM/dd/yyyy HH:mm` on interactions, ISO elsewhere).
- Adding the 14 undocumented interaction columns to `scripts/spec-keys.ts` so the probe
  reports only new drift.
- CSV formula-injection guard: phone numbers start with `+`, so Excel may read them as
  numbers. Not changed, since escaping would alter the data for other consumers.
- Board screenshots in `docs/img/`: the plan asked for them, but Chrome's screen capture timed
  out repeatedly on 2026-09-25, so the UI values were recorded as text instead.
- Exact `totalRecords` when a split utilization range stops early at `max_rows`: the footer
  says it covers only the windows walked. A `pageSize=1` call per remaining window would make
  it exact if anyone needs it.
- Shift warnings (`/api/dashboard/utilization/shift-warnings`) and saved views exist only in
  the internal dashboard API, which a tenant token does not reach.
