# HBSG Netic MCP

## What this is

Claude Desktop extension (.mcpb) for the Netic Reports Export API: the read-only,
tenant-scoped JSON version of the Netic dashboard CSV exports (inbound interactions with call
and text transcripts and summaries, per-message SMS, TGL, scheduler and referrer bookings,
scheduler sessions, outbound CSR calls), plus the Utilization Board and SMS consent (spec
v1.4.0). One bearer JWT per tenant. TypeScript, Node, MCP SDK 1.x, bundled by esbuild into
`server/index.cjs` with no shipped node_modules.

## Session start

1. `git status --short --branch`, `git remote -v`, `git pull --ff-only`.
2. Read `next_steps.md` and verify what it claims before acting on it.
3. Update `next_steps.md` before ending the session.

## Commands

- `npm test` builds, then runs vitest (unit tests with mocked fetch plus a stdio handshake
  against the bundle).
- `npm run build` typechecks and bundles.
- `npm run probe` checks the spec against the live API for every tenant in `.env`. GET only.
  Raw responses go to the gitignored `probe-output/<date>/<tenant>/`.
- `npm run smoke` runs every tool against the live API through the built server.
- `npm run pack` builds, validates, packs `dist/hbsg-netic-<version>.mcpb`, checks the
  archive contents, scans for secrets, and runs the bundle from a clean unpack.
- `npm run inspect` opens the MCP Inspector against the built server.

## Layout

| Path | Role |
|---|---|
| `src/index.ts` | Server entry, `INSTRUCTIONS`, tool registration |
| `src/config.ts` | Tenant loader (`.env` style and manifest slots), path token expansion |
| `src/context.ts` | One client per tenant; `clientFor` refuses unknown tenants |
| `src/client.ts` | GET-only Netic client; path guard, preflight, hints, errors |
| `src/endpoints.ts` | The report endpoints: paths, date param names, range limits, default columns |
| `src/dates.ts` | Inclusive-range validation, range splitting, ISO-instant checks |
| `src/timezone.ts` | `tenantTimeZone` (from one utilization call, cached) and `dayWindow` (local days to offset timestamps, DST-safe) |
| `src/paging.ts` | Auto-paging over the `{data, pagination}` envelope; `walkRange` splits long utilization ranges and halves a window that returns a server error; concurrent page fetches; `walkCursor` for sms-consent |
| `src/utilization.ts` | Board cell text, % booked formula, name filter, footer notes |
| `src/leads.ts` | Online scheduler leads: inclusion rule, export columns, repeat and follow-up flags, summary |
| `src/transcripts.ts` | Transcript parsing (API calls, texts, post-transfer leg), search, snippets, batching; Calls Drill Down CSV fallback join |
| `src/tools/transcripts.ts` | `netic_search_call_transcripts`, `netic_get_call_transcripts`, and `withTranscripts`, shared with export |
| `src/tools/leads.ts` | `netic_get_scheduler_leads` and `collectLeads`, shared with count and export |
| `src/rows.ts`, `src/aggregate.ts` | `where` filter, column choice, `RowScan` (derived columns, column warnings), grouped counts, utilization sums, averages |
| `src/scorecard.ts`, `src/tools/scorecard.ts` | Outbound QA scorecard: parse `analysis`, the `qa_*` columns, the derived `outbound_scorecard_items` report |
| `src/consent.ts`, `src/tools/consent.ts` | `netic_get_sms_consent`: cursor walk, status counts, `campaignEligible` |
| `src/csv.ts` | Streaming CSV and JSON export spool |
| `src/format.ts` | Markdown tables, the result footer, error text |
| `src/tools/*.ts` | tenants, reports (incl. utilization), leads, transcripts, aggregate (count and sum), export, raw |
| `src/schema-compat.ts` | Restamps tool schemas as JSON Schema 2020-12 |
| `scripts/probe.ts` | Live spec-versus-API checks |
| `tests/fake-netic.ts` | Shared fake Netic API for tests that drive the built server |
| `scripts/smoke.ts`, `scripts/handshake.ts`, `scripts/pack.sh` | Live smoke, stdio check, bundle |
| `docs/vendor/` | Netic's OpenAPI spec and intro doc, as received |
| `docs/netic-api.md` | Spec summary plus dated live findings |
| `docs/utilization-ui-findings.md` | Utilization Board UI terms, internal calls, and the UI-versus-tool parity table |

## Hard rules

- **GET only. Never touch `/api/public/metrics/web/leads`.** The same tenant token submits
  real leads into a live tenant. The client refuses any other method and that path, the raw
  tool refuses it, and the probe never calls it. The only path allowed outside
  `/api/public/metrics/` is exactly `/api/public/sms-consent` (`assertAllowedPath`).
- **No silent default tenant.** Every tool requires `tenant`. An unknown tenant is an error
  that lists the configured names.
- Never commit, print, or paste tokens. `scripts/pack.sh` fails on a JWT-shaped string
  (`eyJ[\w-]{10,}\.`) and on any literal token from `.env`.
- Responses carry customer PII (names, phones, addresses, transcripts). `probe-output/` and
  `smoke-output/` stay gitignored; only redacted shapes go into `docs/`.
- stdout is the MCP transport. Log to stderr.
- Keep `version` identical in `package.json`, `manifest.json`, and `src/version.ts`.
- `src/schema-compat.ts` restamps every tool schema as JSON Schema 2020-12 on the way out of
  the transport. MCP SDK 1.x hardcodes draft-07 and Claude's client validates with Ajv 2020,
  which refuses draft-07. Do not remove it, and do not introduce `definitions` or
  `dependencies` into a tool schema; `tests/server.test.ts` enforces both.
- `docs/vendor/netic-openapi.yaml` is the vendor contract, but the dated "Live findings" in
  `docs/netic-api.md` win wherever they disagree.

## Gotchas

- Both date bounds (`createdOnOrAfter`, `createdBefore`) are inclusive, YYYY-MM-DD, in the
  tenant's local timezone. The name `createdBefore` suggests exclusive; it is not.
- Row shapes vary by booking provider: TGL is ServiceTitan or Cargas, scheduler bookings are
  ServiceTitan or session-based. Tenants without TGL or RGL return empty `data`.
- `date` on interactions is `MM/dd/yyyy HH:mm` local, not ISO.
- `calls/outbound` returns CSV unless `format=json`. The client always sends `format=json`.
  Transcripts are huge; `include_transcript` defaults to false.
- Scheduler session values are all strings, including counts and yes/no flags.
- Interactions: `include_transcript=ai|all` caps `pageSize` at 100 and `include_summary=true`
  at 1000 (400 with `maxPageSize` above); `pageCapFor` clamps walkers. Pages of 1000 or fewer
  rows are fetched 4 at a time (no 429s at 6, live 2026-12-02). Call summaries exist only from
  about 2026-11-18. `activitySince` needs a text modality and a creation window of at most 45
  days. Text rows carry `textStatus`, `stoppedReason`, and `last*At` columns; `RowScan` adds
  `handoffTeamReplied` (Netic leaves `transferAnswered` and the post-transfer fields blank on
  texts). Google LSA message leads and web-form leads are text interactions with no SMS, so
  `texts/messages` has no customer rows for them; a few text rows say `modality` "Call"
  (Netic's value, warned about, not remapped). `modality=text` is our alias for
  `inbound_text`.
- `texts/messages` takes `sentAtOrAfter`/`sentBefore` as ISO timestamps with an offset,
  half-open, and returns CSV unless `format=json` (the client forces it). Tools turn local days
  into that window with `dayWindow(tenantTimeZone)`; it is never split by days.
- Utilization takes `startDate`/`endDate` (not
  `createdOnOrAfter`), at most 31 inclusive days per request, and optional `snapshotDate` and
  `snapshotTime`. `percentBooked: null` is the board's "No shifts". Group rows already include
  their member units; never add both. Rows carry no customer PII.
- `scheduler_leads` is derived, not an endpoint: identified scheduler sessions (phone or
  street address) in the dashboard export's columns, plus follow-up flags from later sessions
  and inbound interactions. It is not in `REPORTS`, so probe, raw, and `rawGet` never see it.
  The export's Last Known Step is not in the public API. Copied values stay untrimmed to
  match the export.
- Inbound transcripts come from the API (`include_transcript=all`): calls use `Agent:`/`User:`,
  the post-transfer leg `Speaker N:` (N can be 0, 1, 100, 101), texts `Agent:`/`User:`/
  `Human agent:` plus web-form lines that are not speakers. The Calls Drill Down CSV
  (newest `drilldown_export*.csv` in `NETIC_TRANSCRIPT_DIR`) is a fallback only: read when
  `csv_path` is passed or no row in the range has an API transcript. A month of one tenant is
  over a million tokens, so the tools search and batch server-side; never return them all.
  Transcript walks run 8 pages in flight under a 30 s budget (36 s hard stop, about 35 s wall
  clock live; 40/48 s ran 52 s wall clock against the client's 60 s;
  `NETIC_TRANSCRIPT_BUDGET_MS` overrides): past it they return a partial result cut to whole
  days with `continueWith`, which on search carries a `continue_token` holding the running
  counts (`src/continuation.ts`). A stl month is about 148 pages, so it spans 3 to 4 calls.
  `netic_export include_transcripts` has no budget. `netic_get_call_transcripts` caps
  `max_total_chars` at 80k (text and structuredContent both carry the transcripts).
- Tool results must carry their rows in `structuredContent`: when it is present, Claude's
  client shows the model only that, not the text. The same goes for anything the model must
  act on: `availableColumns`, `warnings` (unknown `fields`, `where`, `group_by`, or `value`
  names), and `notes` are all there, and new caveats belong there too.
- Utilization returns a 500 for some multi-day windows while each half returns 200, every
  time (live 2026-11-05 and 2026-11-11). `walkRange` halves such a window down to one day;
  the client does not retry it, and an explicit `page` cannot be split.
- Outbound `analysis` is a JSON string holding Netic's QA scorecard for the CSR's call (filled
  since 2026-11; blank on many rows). `RowScan` adds flat `qa_*` columns to every outbound
  row before filtering and transcript stripping. `outbound_scorecard_items` is derived like
  `scheduler_leads`: count and export only, not in `REPORTS`. Netic stamps `aggregate_score` 0
  on a scorecard whose items are all N/A (nash 11/23 to 11/29: 83 of 139), so `qa_score` 0
  with `qa_scored_items` 0 means "not graded"; we pass it through unchanged.
- Scheduler bookings can take ~15 s and then 500 on a cold call; the client retries that one
  endpoint's 500s. Long ranges are fine everywhere; latency, not a limit, is the cost.

## Multi-session plans

Large changes run as a plan in `docs/plans/`, written with `/jtron9k-write-plan` and executed
by one parent session with `/jtron9k-run-plan <file>`. Repo specifics the parent and
sub-sessions need:

- Install: `npm ci`
- Gate: `npm test` (typechecks, bundles `server/index.cjs`, then runs vitest, which starts the
  bundle over stdio and a local fake API; about a minute). Run one full gate at a time.
- One item's tests: `npx vitest run tests/<file>.test.ts` (tests that drive the server need a
  fresh `npm run build` first).
- Worktrees: `.claude/worktrees/<branch-with-dashes>`; copy `.env` in, never print it.
- Handoff notes: `next_steps.md`.
- Reserved for the parent: `README.md`, `AGENTS.md`, `CLAUDE.md`, `next_steps.md`,
  `package.json`, `package-lock.json`, `manifest.json`, `src/version.ts`, `scripts/pack.sh`,
  `scripts/smoke.ts`, and the `INSTRUCTIONS` text in `src/index.ts`.
- Live checks: GET only, never `web/leads`, at most about 20 requests per sub-session; counts
  and key names only, no customer data in code, tests, commits, or reports.
- Never push, merge to the default branch, tag or release without the user's go-ahead.

## Pointers

- Spec: `docs/vendor/netic-openapi.yaml`. Summary and live findings: `docs/netic-api.md`.
- Sibling repos with the same conventions: `HBSG Searchlight MCP` (stack, pack, schema
  compat) and the ServiceTitan MCP (multi-tenant rules).
