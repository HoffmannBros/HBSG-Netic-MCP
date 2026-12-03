# Netic Reports Export API

Summary of `docs/vendor/netic-openapi.yaml` (OpenAPI 3.0.4, "Netic Tenant Export API"
v1.4.0, received 2026-12-02; it replaced v1.0.0 from 2026-09-25), followed by dated live
findings from `npm run probe`. Where they disagree, the live findings win.

## From the spec

- Base URL `https://app.netic.ai`. Every request sends `Authorization: Bearer <tenant JWT>`.
  Tokens are tenant-scoped and come from Netic onboarding.
- **The same token authorizes `/api/public/metrics/web/leads`, which submits leads.** The
  spec names that endpoint but does not describe it. The MCP refuses every path under
  `/api/public/metrics/web`.
- Every endpoint is `GET`. The six original report endpoints require `createdOnOrAfter` and
  `createdBefore` (YYYY-MM-DD, **both inclusive**, tenant local timezone). Utilization takes
  `startDate`/`endDate` instead, and text messages take ISO 8601 timestamps
  `sentAtOrAfter` (inclusive) and `sentBefore` (**exclusive**), each with an offset or `Z`.
  Report endpoints take optional `page` (1-based, default 1) and `pageSize` (1 to 5000,
  default 100).
- Report success is `{ data: [...], pagination: { page, pageSize, totalRecords, totalPages,
  hasMore } }` (utilization adds `timeZone` and `snapshotAt`). SMS consent uses keyset
  pagination instead: `cursor`/`limit` in, `pagination: { limit, hasMore, nextCursor }` out,
  with no total.
- Errors are `{ error, message?, details?: [{ field, message }], hint? }` with status 400
  (bad parameters), 401 (missing or bad token), or 500. SMS consent also documents 429.
- The spec states no maximum date range, except utilization (31 days) and `activitySince`
  (a 45-day creation window). It states no rate limit for the report endpoints.

| Endpoint | Extra params | Rows |
|---|---|---|
| `/api/public/metrics/interactions` | `modality` (required): `call`, `inbound_text`, `recapture_text`. `include_transcript` (`ai`, `all`; caps `pageSize` at 100). `include_summary` (`true`; caps `pageSize` at 1000). `activitySince` (date-time, text modalities only, creation window at most 45 days) | One per inbound interaction, 42 keys on every row. `date` is `MM/dd/yyyy HH:mm` local; `dateTime` is also given. Row `modality` (`Call`/`Text`) is the outcome channel, not the request filter. `updatedAt` and `postTransferUpdatedAt` are incremental-sync watermarks. ServiceTitan fields are null for non-ServiceTitan tenants. With `include_transcript`: `transcript` (`Agent:`/`User:` lines for calls; customer and AI messages for texts, plus `Human agent:` lines with `all`) and, with `all`, `postTransferTranscript` (`Speaker N:` lines; null for texts). With `include_summary`: `callSummary`, `callSummaryIncludesHumanLeg`, `callSummaryUpdatedAt`. Text rows only: `textStatus` (`texting`, `handed_off`, `stopped`), `stoppedReason` (`booked`, `no_response`, `opted_out`, `other`, or null), `lastNeticMessageAt`, `lastTeamMessageAt`, `lastCustomerMessageAt`, `lastActivityAt`. |
| `/api/public/metrics/bookings/technician-tgl` | none | ServiceTitan or Cargas shape. Empty for tenants without TGL. |
| `/api/public/metrics/bookings/scheduler` | none | ServiceTitan or session-based shape. UTMs, click ids, landing page. |
| `/api/public/metrics/scheduler/sessions` | none | Booked and abandoned sessions. Every value is a string. `status`, `last_step`, `booked_from` (`rwg`/`website`), `blocker_type`/`blocker_detail`, `marketing_source`, attribution. |
| `/api/public/metrics/bookings/referrer` | none | RGL bookings. Empty for tenants without RGL. |
| `/api/public/metrics/calls/outbound` | `format` (`csv` default, `json`), `agentId` (comma-separated ST agent ids) | Human CSR calls: summary, transcript (large), analysis (JSON string). All values strings. |
| `/api/public/metrics/texts/messages` | `sentAtOrAfter`, `sentBefore` (both required, ISO 8601 with offset; half-open window) in place of the created dates; `format` (`csv` default, `json`) | One per SMS message, inbound and outbound, oldest first: `interaction_id`, `customer_phone`, `assistant_phone`, `sent_at`, `sender` (`customer`, `ai`, `human_agent`), `agent_name` (set for `human_agent`). Phone-number SMS only; test conversations excluded. |
| `/api/public/metrics/utilization` | `startDate`, `endDate` (required, at most 31 days) in place of the created dates; `snapshotDate`, `snapshotTime` | In the spec since v1.4.0. One per business unit or group per day; see the 2026-09-25 utilization findings. |
| `/api/public/sms-consent` | `updatedSince`, `phoneNumber` (E.164), `serviceTitanCustomerId`, `cursor`, `limit` (default 1000, max 5000). No date range | Outside the metrics prefix. One per phone with a consent ledger event: `phoneNumber`, `serviceTitanCustomerId`, `globalSmsStatus` (`subscribed`, `opted_out`), `promotionalSmsStatus` (`opted_in`, `opted_out`, `unknown`), `fsmDoNotText` (boolean or null), `lastConsentEvent` (`eventType`, `occurredAt`, `sourceType`, `marketingType`), `updatedAt`. |

The intro docx (`docs/vendor/netic-openapi-intro.docx`) flags `createdBefore` as possibly
exclusive; the spec says inclusive, and the probe checks it.

## Live findings

Keep this redacted: key names, types, counts, and statuses only. No names, phones, or
addresses.

### 2026-09-25, all four tenants (`npm run probe`, window 2026-09-18 to 2026-09-24)

**Auth and isolation.** All four tokens are HS256 JWTs with payload keys `tenant_id` and
`iat` and no `exp`. Each token returns only its own tenant; the row `tenant` field reads
`STL Hoffmann`, `NASH Hoffmann`, `Blue Sky`, and `Ferguson`. A missing token gets 401
`{"error":"Unauthorized"}`. (The first stl paste was one character short and got 401 on
everything; a JWT signature that decodes to 31 bytes instead of 32 is the tell.)

**Envelope.** Exactly as specified on every endpoint: `data` plus `pagination` with number
`page`, `pageSize`, `totalRecords`, `totalPages` and boolean `hasMore`.

**Inclusive bounds: confirmed.** For every tenant, seven single-day totals sum exactly to the
seven-day total (stl 3471, nash 818, blue 1531, ferg 373 calls), and a single-day pull holds
only that day's rows by the `date` field.

**No maximum range.** 31, 92, 366, and 731 days all return 200 on interactions. Latency grows
with range even at pageSize 1: stl took 4 s, 20 s, 61 s, and 28 s. The 120 s client timeout
covers it.

**pageSize.** 5000 works; 5001 and 0 get 400. A 5000-row page takes about 0.8 s.

**Errors.** 400 bodies are `{error: "Invalid query parameters", details: [{field, message}],
hint}`; `hint` restates the expected parameters. An end date before the start date is *not*
an error: it returns 200 with no rows (the client refuses it locally anyway).

**Outbound default.** With no `format`, the response is `text/csv; charset=utf-8` with header
`id,service_titan_call_id,job_id,tenant,call_placed_at,call_duration_seconds,agent_id,agent_name,customer_phone,call_type,call_reason,summary,transcript,analysis`.
JSON rows carry the same keys, matching the spec.

**Row drift from the spec.**
- Interactions carry 14 undocumented columns on every tenant: `callDurationAi`,
  `callDurationHuman`, `callDurationTotal` (strings or null), `jobId`, `transferredTo`,
  `transferNumber`, `transferAnswered`, `postTransferOutcome`, `postTransferReason`,
  `postTransferSubReason`, `postTransferJobId`, `postTransferJobType`, `bookedByOther`
  (boolean), and `bookedByOtherJobId`. No spec column is missing. Row `modality` is `Call` or
  `Text`, as specified.
- Scheduler sessions carry more than the description names: `session_created_at`,
  `session_source`, `device_type`, `id`, `updated_at`, `job_type_id`, and full customer PII
  (`customer_name`, `customer_phone_number`, `customer_email`, address, `customer_id`,
  `location_id`). All values are strings. `status` is `completed` or `abandoned`, and
  `completed` sessions have `last_step` `booked` (stl: 689 completed against 696 scheduler
  bookings for the week).
- TGL, scheduler bookings, referrer, and outbound rows match the spec exactly.

**Variants.** Every tenant is ServiceTitan. TGL rows: stl 143, nash 28, blue 39, ferg 0 for
the week. Scheduler bookings are the ServiceTitan shape everywhere. Referrer bookings: stl
0 for the week (7 in 90 days), nash 0, blue 0, ferg 3. Outbound calls: stl 3, nash 693,
blue 757, ferg 0.

**Scheduler bookings are slow and flaky.** On cold calls the endpoint took 9 to 16 s per
request *regardless of range* (stl ran 31 days in 9.4 s), and Netic answered 500
`Failed to fetch scheduler booked jobs` whenever a request passed about 15 s. It hit every
tenant at some point, and nash failed 7 times in a row. Retries often land, and after a
warm-up the same queries answer in 0.4 to 2.3 s on every tenant. The client therefore
retries a 500 on this one endpoint (3 attempts); other 500s are not retried. Worth raising
with Netic.

### 2026-09-25, utilization (`/api/public/metrics/utilization`, not in the vendor spec)

Probed by hand on blue, then `npm run probe` on all four tenants. UI comparison and the
parity table are in `docs/utilization-ui-findings.md`.

- **Params.** `startDate` and `endDate` (YYYY-MM-DD, both inclusive, required),
  `snapshotDate`, `snapshotTime`, `page`, `pageSize` (max 5000). It rejects
  `createdOnOrAfter`/`createdBefore` with 400 `startDate: Required; endDate: Required`.
  Netic's own 400 hint lists the params.
- **Range.** 31 inclusive days (start + 30) returns 200; 32 returns 400 `endDate: range may
  span at most 31 days`, despite the hint's wording "at most 31 days after startDate". End
  before start is a 400 here, unlike the other endpoints. Future dates are fine (live).
  One 31-day request took about 1.5 s on blue.
- **Snapshot.** `snapshotDate` alone means the end of that day: `snapshotAt:
  "2026-09-24T23:59:59.999-06:00"`. With `snapshotTime=08:00`, `snapshotAt:
  "2026-09-23T08:00:00.000-06:00"`. `snapshotTime` alone is 400 `snapshotTime: requires
  snapshotDate`; a future `snapshotDate` is 400 `has not started yet in the tenant's
  timezone`. Live responses carry `snapshotAt: null`.
- **Envelope.** `{data, pagination, timeZone, snapshotAt}`. `timeZone` is America/Denver
  for blue and America/Chicago for stl, nash, and ferg.
- **Rows.** One per business unit or group per day, every day (weekends included):
  `{date, type: "group"|"business_unit", name, businessUnitId (null on groups), groups
  (a unit's group names; [] on groups), percentBooked, jobHours, shiftHours, nonJobHours,
  availableHours, jobs}`. Rows per day: blue 14, stl 22, nash 20, ferg 16. No customer PII.
- **percentBooked** = round(jobHours / availableHours × 100), availableHours = shiftHours −
  nonJobHours, computed from unrounded hours (recomputing from the 0.1-hour values is off by
  a point on about 3% of rows). null when shiftHours is 0 (the board's "No shifts"), and 0
  when there are shifts but no available hours, even with jobs.
- **Groups.** A group's hours equal the sum of its member units (blue's HVAC Service group =
  HVAC Service + HVAC Maintenance on 9/24: 87.8 job hours / 88.9 available = 99%, 37 jobs).
  The member units list it in `groups`.
- `type` and `name` query params are ignored (all 14 rows came back with `type=group`).
- Blue has a unit named `"HVAC Sales "` with a trailing space.
- `npm run probe` confirmed every point above on all four tenants: the same row keys (no
  drift), 31 days 200 and 32 days 400, the snapshot errors, and the created-param refusal.
  Group rows per day: stl 2, nash 4, blue 1, ferg 8. The same run hit the known
  scheduler-bookings 500 on stl and nash, which is unrelated.

### 2026-09-30, online scheduler leads export (blue, 2026-08-30 to 2026-09-30)

The dashboard's "online scheduler leads" CSV compared with `scheduler/sessions` over the same
range. Counts only; the CSV carries PII and stays out of the repo.

- **Inclusion rule.** The export is the sessions with a non-blank `customer_phone_number` or
  `street_address`: 807 of 807 rows, none extra, none missing. Anonymous sessions and 3
  name-only sessions are left out, and so is 1 completed session with no PII, which is why
  the export shows 524 booked against the API's 525.
- **Columns.** All 15 shared columns are equal on all 807 rows (`netic_export
  report=scheduler_leads`, `check_contacts=false`):
  | Export | API |
  |---|---|
  | Tenant | Netic's display name: `Blue Sky`, `STL Hoffmann`, `NASH Hoffmann`, `Ferguson`. Sessions carry no tenant field |
  | Date | `session_created_at` `YYYY-MM-DD HH:mm:ss` local, as `MM/dd/yyyy HH:mm` |
  | Name | `customer_name` |
  | Identified By | `Phone` if the phone is non-blank, else `Address` (790 and 17) |
  | Phone Number, Street Address, City, State, Zip Code | `customer_phone_number`, `street_address`, `city`, `state`, `zip_code`, untrimmed (two cities end in a space, and the export keeps it) |
  | Booked | `Yes` when `status` is `completed` |
  | Furthest Stage Reached | `last_step` as `Schedule (stage 4 of 6)`: issue 1, details 2, customer 3, schedule 4, confirmation 5, booked 6 |
  | Service | `job_type` |
  | UTM Source, Medium, Campaign | `utm_source`, `utm_medium`, `utm_campaign` |
- **Last Known Step is not in the public API.** It differs from Furthest Stage Reached on 38
  of 807 rows (a customer who clicked Back). The tool leaves it out.
- stl and nash also have `last_step` = `location`, before the issue step. Those sessions
  never carry PII, so they never become leads (the smoke run on 2026-09-30 saw stages 3 to 6
  only). The tool labels it `Location` with no stage number, just in case.
- **Follow-ups.** Of blue's 283 abandoned leads, 25 had a later completed session from the
  same phone or address within 7 days, and 99 called or texted Netic within 7 days (median 24
  minutes after the session; 98 of the first contacts were calls). Three were checked by hand
  against `netic_get_interactions`: each first contact matched. 76 count as recovered.

### 2026-09-30, inbound call transcripts (stl and nash, GET only)

**Superseded on 2026-12-02:** spec v1.4.0 added `include_transcript` and `include_summary`
to `/interactions`, and both work live (see the 2026-12-02 section). The CSV findings below
still describe the Drill Down export.

A Cowork answer said Netic keeps no inbound call transcripts. The Hub UI shows them, so we
probed. Counts only; transcripts carry PII and stay out of the repo.

- **Not in the public API.** `/interactions?modality=call` rows have no transcript, summary,
  or recording key (37 keys on stl and nash). These params are ignored and return the same
  JSON: `format=csv`, `includeTranscript`, `includeTranscripts`, `include_transcript`,
  `transcript`, `transcripts`, `withTranscript`, `include=transcript`,
  `includeAiCallTranscript`, `expand=transcript`, `fields=transcript,summary`. These paths are
  404 (Next.js HTML page): `interactions/{id}`, `interactions/transcripts`, `calls`,
  `calls/inbound`, `calls/transcripts`, `transcripts`.
- `calls/outbound` has `summary` and `transcript`, but only for human CSR calls placed from
  ServiceTitan (stl: 10 in September), never the AI agent's inbound calls.
- **The Calls Drill Down CSV has them.** Dashboard, Analytics, Drill Down for Calls, export
  (`drilldown_export_<date>.csv`): 26 columns, the API's call columns under display names plus
  a last column `AI Call Transcript`. nash 08/30 to 09/30: 4,032 rows (the API had 4,034; the
  2 extra came after the 15:13 export), 3,875 with a transcript, and all 157 blanks
  `Handled`. `Agent:` / `User:` turns separated by newlines (221 are a single line), median
  929 characters, max 9,626, 4.6M characters total (about 1.2M tokens). No redaction tags.
- The texts Drill Down CSV (same file name) has 20 columns and no transcript.
- **No interaction id in the CSV.** `ServiceTitan Call ID` is filled on 3,965 rows but repeats
  (68 values twice or more); phone plus minute repeats 37 times. Joining on `phoneNumber|date`
  (identical strings in API and CSV), then ServiceTitan call id, then `callDurationTotal`,
  matched every one of the 3,875 transcripts with 0 ambiguous and 2 unmatched (after the
  export). The transcript tools use that join (`src/transcripts.ts`).
- `npm run probe` now records `transcriptKeys` per endpoint, so it will show when the API
  gains the field.

### 2026-11-11, all four tenants (`npm run probe`, window 2026-11-04 to 2026-11-10)

- **No row or envelope drift** on any endpoint against 2026-09-25. Inclusive bounds, pageSize
  limits, error statuses, the utilization 31-day cap, and the outbound CSV default are
  unchanged. Still no inbound transcript key, and `calls/inbound`, `transcripts`,
  `utilization/shift-warnings`, and `capacity` are 404.
- **Outbound `analysis` is now filled** on every tenant (the spec says "empty for now"). It is
  a JSON string: `{aggregate_score (0 to 1), is_lead, is_booked, is_flagged, is_excused,
  sections: [{name, parameters: [{name, score (number or null), reason, not_applicable}]}]}`.
  Sections seen on stl: Equipment Options, Full Understanding, Options Were Reviewed, Recorded
  Line / All Parties Aware. `call_type` and `call_reason` were blank on the rows looked at.
  Not every call has one: stl 2026-11-04 to 11-10 had a scorecard on 705 of 1,774 calls,
  with 930 applicable scored items across 9 distinct items.
- **Outbound volume.** Rows for the week: stl 1,774 (was 3), nash 590, blue 813, ferg 99
  (was 0). Ferguson now also has TGL rows (2 in 90 days).
- **Utilization rows per day:** stl 23 (was 22), ferg 20 (was 16, now 8 groups), nash 20,
  blue 14.
- **Utilization 500s that depend on the range, not the day.** stl live 2026-09-10 to
  2026-09-23 is a 500 every time (also on 2026-11-05), while 09-10 to 09-16 and 09-17 to
  09-23 each return 200. Same pattern for blue, and for stl with a 2025-11-03 06:00 snapshot
  (11-03 to 11-16 fails, both halves pass). Since v0.5.0 `walkRange` halves a failing window
  and walks the halves; the stl window above then returns 322 rows in 3 requests.
- **Scheduler bookings** still 500 after three attempts (about 47 s) on stl and blue; nash
  15.6 s and ferg 12.2 s.
- **Long interaction ranges** at pageSize 1: stl 31 d 3.3 s, 92 d 14 s, 366 d 89 s; nash
  366 d 45 s, 731 d 219 s (past the 120 s client timeout, landed on a retry). Latency grows
  faster than the range, so 31-day windows would be quicker than one long request.

### 2026-12-02, spec v1.4.0 (nash by hand, then `npm run probe` on all four tenants)

Spot checks on nash from a scratch script (counts and timings only), then the probe on all
four tenants for the window 2026-11-25 to 2026-12-01 (texts/messages: the UTC day
2026-12-01).

- **No drift against v1.4.0.** Interaction rows match the spec on every tenant and modality:
  the 14 columns that were undocumented since 2026-09-25 are now in the spec, plus `dateTime`
  and `serviceTitanBookingId`. Call rows have 42 keys; text rows 48 (42 plus the six text-only
  fields), 50 with `include_transcript=all`. Without `include_transcript` or
  `include_summary`, no interaction row carries a transcript or summary key. Utilization,
  TGL, scheduler bookings, referrer, and outbound still match. Scheduler sessions still carry
  the 21 keys the description does not name (as on 2026-09-25).
- **Call transcripts.** `include_transcript=ai|all` adds `transcript` (`Agent:` and `User:`
  lines); `all` also adds `postTransferTranscript` (`Speaker 0:`, `Speaker 1:` lines; null
  when there was no live transfer). Nash coverage was 94 to 98 of every 100 calls in June,
  September, and November 2026, and June had 46 post-transfer transcripts per 100, so history
  goes back at least to 2026-06. Probe page of 100 (last week): transcripts on 96 (nash), 99
  (stl), 97 (blue), 99 (ferg); post-transfer transcripts on 26, 23, 34, 35.
- **Page cap with transcripts is 100.** `pageSize=101` with `include_transcript` returns 400
  `{error: "Page size too large", message, maxPageSize: 100}` on every tenant. With
  `include_summary=true` alone the cap is 1000 (`pageSize=1001` returns the same shape with
  `maxPageSize: 1000`). This 400 has no `details` or `hint`.
- **Transcript latency.** A 100-row transcript page took 2.5 to 4.3 s sequentially on nash
  (about 285 KB for `ai`, 355 KB for `all`); the probe's pages took 0.3 to 1.0 s. Six pages
  in parallel all returned 200 in 2.6 s total. Nash November has 3,532 calls (36 pages), about
  100 s sequentially, past the MCP client's 60 s timeout, so a month needs parallel pages.
- **Summaries.** `include_summary=true` adds `callSummary`, `callSummaryIncludesHumanLeg`, and
  `callSummaryUpdatedAt`. pageSize 1000 with summaries took 2.9 s. They exist only from about
  2026-11-18 (first on nash 2026-11-18 06:36 local): October and 11-01 to 11-15 had 0 of
  1,000, 11-16 to 11-30 had 616 of 1,000 (129 covering the human leg). Probe page of 100: 96
  to 99 with a summary on each tenant; `callSummaryIncludesHumanLeg` true on as many rows as
  had a post-transfer transcript (26, 23, 34, 35).
- **Text transcripts and status.** `modality=inbound_text&include_transcript=all` returned a
  `transcript` on 99 of 100 nash November rows (nash November has 192 inbound texts), and on
  every row in the probe (nash 22, stl 58, blue 15, ferg 10). Speaker labels are `Agent:`,
  `User:`, and `Human agent:` (not `Customer:`/`AI:`); web-form leads also embed form lines
  such as `Question:`, `Answer:`, `Phone:`, `Address:`. `postTransferTranscript` is null on
  every text row. `textStatus` values seen: `texting`, `handed_off`, `stopped`;
  `stoppedReason`: `booked`, `opted_out`, `other`, null (no `no_response` in the samples).
- **`activitySince`** works on `inbound_text` (5 of 34 nash rows). A creation window over 45
  days with it returns 400 `{error: "Date range too large", ..., maxWindowDays: 45}`.
- **Text messages.** `/texts/messages` defaults to `text/csv` (header
  `interaction_id,customer_phone,assistant_phone,sent_at,sender,agent_name`); `format=json`
  returns the standard envelope with those six keys, all strings. `sender` is `ai`,
  `customer`, or `human_agent`, and `agent_name` is filled exactly on `human_agent` rows.
  2026-12-01 UTC: nash 612 messages over 330 interactions, stl 2,368 over 1,278, blue 298
  over 204, ferg 179 over 98, each in one request of 0.1 to 0.6 s. Nash November: 17,201
  messages; pageSize 5000 took 2.1 s. A bare date for `sentAtOrAfter`/`sentBefore` is 400
  `Invalid datetime` per field, with a hint naming the params. Before v0.6.0 the client did
  not force `format=json` here, so it failed with "Expected JSON but got text/csv".
- **SMS consent.** `/api/public/sms-consent?limit=5` returns 200 on every tenant in 1.9 to
  4.1 s: `data` rows with the seven spec keys (`lastConsentEvent` with its four keys) and a
  cursor `pagination` of `{limit, hasMore, nextCursor}` with no total. All 20 sampled rows
  were `globalSmsStatus` `subscribed`, `promotionalSmsStatus` `unknown`, `fsmDoNotText`
  false. Before v0.6.0 the client refused this path (outside the metrics prefix).

### 2026-12-03, text joins, handoffs, QA scores, transcript timing (GET only)

- **Text interactions vs. `texts/messages` (blue, 2026-12-01).** 3 `inbound_text` rows, all
  `textStatus` `handed_off`. Two are Google LSA message leads (`leadSource` "Google LSA -
  ..."): `lastCustomerMessageAt` and `lastNeticMessageAt` are set, but `texts/messages` over
  11-25 to 12-02 has no message for either, by `interaction_id` or by customer phone. LSA
  messaging is not SMS, so the messages endpoint (SMS only) never has them. The third is a
  web-form text-me lead: its `User:` turn is the submitted form, not an SMS, so only the AI's
  SMS is in `texts/messages`. Not a join bug; the ids match where SMS exists.
- **Modality "Call" on text rows.** One of the three (an LSA lead) has `modality` "Call" and
  category Transferred while returned for `modality=inbound_text`; November had 3 of 32 such
  rows on blue. Netic's own value; tools pass it through and warn.
- **Handoffs on texts.** Every November blue `handed_off` text had `transferAnswered`,
  `transferredTo`, and `postTransferTranscript` null; 4 of 6 had `lastTeamMessageAt`. That is
  the only sign a human replied (`handoffTeamReplied`).
- **Calls `transferAnswered`** (nash 2026-11-25, 126 calls): true on 25, false on 6, null on
  95, matching the summary prefixes "AI, then transferred to a team member", "AI, then
  transferred, not answered", and "AI only" one for one.
- **Outbound QA scores (nash 11-23 to 11-29).** 144 calls, 139 with a scorecard, average
  `aggregate_score` 0.187. 83 of the 139 have every item N/A and `aggregate_score` 0; the 56
  graded calls average 0.463, and each graded call's score equals the mean of its applicable
  item scores (items 0.2 to 1 in steps of 0.2, no weights in the JSON). Derivation unchanged
  since v0.5.0; not a regression.
- **Transcript search timing (stl November, "warranty", speaker user).** With the 30 s budget:
  34.2 s and 31.7 s wall clock per call (was about 52 s at 40/48 s), 147 and 236 calls/s.
- **SMS consent (blue, whole ledger).** 8,245 rows, 2,663 campaign eligible; 62 are
  promotional opted_in but not eligible: 54 global opted_out, 8 `fsmDoNotText` true.
