/** The report endpoints: seven in docs/vendor/netic-openapi.yaml (v1.4.0), plus utilization. All are GET. */

export const PATH_PREFIX = "/api/public/metrics/";

export const MODALITIES = ["call", "inbound_text", "recapture_text"] as const;
export type Modality = (typeof MODALITIES)[number];

export const REPORTS = [
  "interactions",
  "scheduler_sessions",
  "scheduler_bookings",
  "tgl_bookings",
  "referrer_bookings",
  "outbound_calls",
  "utilization",
  "text_messages",
] as const;
export type Report = (typeof REPORTS)[number];

export interface DateParams {
  start: string;
  end: string;
}

/** The spec's report endpoints, except texts/messages, filter on creation date. */
export const CREATED_DATE_PARAMS: DateParams = { start: "createdOnOrAfter", end: "createdBefore" };

/**
 * `date`: YYYY-MM-DD, both bounds inclusive, tenant local. `timestamp`: ISO
 * 8601 instants with an offset or Z, half-open [start, end) (texts/messages).
 */
export type DateKind = "date" | "timestamp";

export interface ReportInfo {
  path: string;
  label: string;
  /** The API's names for the start and end of the range: inclusive dates, or a half-open timestamp window. */
  dateParams: DateParams;
  dateKind: DateKind;
  /** Longest inclusive range one request may span; longer ranges are split. */
  maxRangeDays?: number;
  /** Identity of a row, for dropping duplicates when a range is split. */
  rowKey?: (row: Record<string, unknown>) => string;
  /**
   * Columns worth showing inline when the caller names none. Union across the
   * provider-specific row shapes; only the ones present in the rows are used.
   */
  defaultColumns: string[];
}

export const REPORT_INFO: Record<Report, ReportInfo> = {
  interactions: {
    path: "/api/public/metrics/interactions",
    label: "inbound interactions",
    dateParams: CREATED_DATE_PARAMS,
    dateKind: "date",
    defaultColumns: [
      // phoneNumber is opt-in (fields), to keep PII out of default results.
      "date",
      "modality",
      "category",
      "reason",
      "subReason",
      "trade",
      "workType",
      "triagedJobType",
      "leadSource",
      "serviceTitanCampaignName",
      "postTransferOutcome",
      "jobId",
      "callDurationTotal",
      // Text rows only (spec v1.4.0); call rows lack them, so they show only for texts.
      "textStatus",
      "stoppedReason",
      "lastActivityAt",
    ],
  },
  scheduler_sessions: {
    path: "/api/public/metrics/scheduler/sessions",
    label: "online scheduler sessions",
    dateParams: CREATED_DATE_PARAMS,
    dateKind: "date",
    defaultColumns: [
      "session_created_at",
      "status",
      "last_step",
      "session_source",
      "booked_from",
      "device_type",
      "blocker_type",
      "blocker_detail",
      "booked_job_id",
      "trade",
      "job_type",
      "marketing_source",
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "customer_is_new",
    ],
  },
  scheduler_bookings: {
    path: "/api/public/metrics/bookings/scheduler",
    label: "online scheduler bookings",
    dateParams: CREATED_DATE_PARAMS,
    dateKind: "date",
    defaultColumns: [
      "session_created_at",
      "booked_job_created_at",
      "session_status",
      "session_source",
      "service_titan_job_id",
      "booked_job_id",
      "job_type_id",
      "job_type",
      "trade",
      "workflow",
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "landing_page_url",
    ],
  },
  tgl_bookings: {
    path: "/api/public/metrics/bookings/technician-tgl",
    label: "technician TGL bookings",
    dateParams: CREATED_DATE_PARAMS,
    dateKind: "date",
    defaultColumns: [
      "booked_at",
      "date",
      "job_id",
      "booked_job_id",
      "job_type_name",
      "service_type",
      "outcome_type",
      "technician_name",
      "source_business_unit",
      "booked_business_unit",
      "arrival_window_start",
      "appointment_date",
    ],
  },
  referrer_bookings: {
    path: "/api/public/metrics/bookings/referrer",
    label: "referrer (RGL) bookings",
    dateParams: CREATED_DATE_PARAMS,
    dateKind: "date",
    defaultColumns: ["booked_at", "referrer_email", "st_job_id", "job_type", "customer_name", "appointment_date", "status"],
  },
  outbound_calls: {
    path: "/api/public/metrics/calls/outbound",
    label: "outbound CSR calls",
    dateParams: CREATED_DATE_PARAMS,
    dateKind: "date",
    defaultColumns: [
      "call_placed_at",
      "agent_name",
      "agent_id",
      "call_type",
      "call_reason",
      "call_duration_seconds",
      "job_id",
      "service_titan_call_id",
      // Derived from analysis (src/scorecard.ts), so present even with transcripts stripped.
      "qa_score",
      "qa_is_lead",
      "qa_is_booked",
      "qa_is_flagged",
      "qa_is_excused",
      "qa_scored_items",
      "qa_na_items",
      "summary",
    ],
  },
  utilization: {
    path: "/api/public/metrics/utilization",
    label: "utilization board rows",
    dateParams: { start: "startDate", end: "endDate" },
    dateKind: "date",
    // Live 2026-09-25: 31 inclusive days is accepted, 32 is a 400.
    maxRangeDays: 31,
    rowKey: (r) => [r.date, r.type, r.name, r.businessUnitId].map((v) => String(v ?? "")).join("|"),
    defaultColumns: [
      "date",
      "type",
      "name",
      "board",
      "percentBooked",
      "jobs",
      "jobHours",
      "availableHours",
      "shiftHours",
      "nonJobHours",
      "groups",
      "businessUnitId",
    ],
  },
  text_messages: {
    path: "/api/public/metrics/texts/messages",
    label: "SMS messages",
    dateParams: { start: "sentAtOrAfter", end: "sentBefore" },
    dateKind: "timestamp",
    defaultColumns: ["sent_at", "sender", "agent_name", "customer_phone", "assistant_phone", "interaction_id"],
  },
};

export const UTILIZATION_PATH = REPORT_INFO.utilization.path;
export const INTERACTIONS_PATH = REPORT_INFO.interactions.path;
export const TEXT_MESSAGES_PATH = REPORT_INFO.text_messages.path;

/**
 * The one path outside PATH_PREFIX the client may call: the SMS consent
 * export (spec v1.4.0). Exactly this path, no subpaths. Cursor-paged.
 */
export const SMS_CONSENT_PATH = "/api/public/sms-consent";

/** Widest creation window (inclusive days) interactions accept with activitySince (live 2026-12-02). */
export const ACTIVITY_SINCE_MAX_DAYS = 45;

/** Text modalities, the only ones activitySince applies to. */
export const TEXT_MODALITIES: readonly Modality[] = ["inbound_text", "recapture_text"];

/** Per-row hour and job fields on utilization, which sum across days. */
export const UTILIZATION_SUM_FIELDS = ["jobs", "jobHours", "shiftHours", "nonJobHours", "availableHours"] as const;

/** Large text columns on outbound calls, dropped unless asked for. */
export const TRANSCRIPT_COLUMNS = ["transcript", "analysis"] as const;
