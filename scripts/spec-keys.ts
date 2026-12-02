/**
 * Row keys each endpoint's schema declares in docs/vendor/netic-openapi.yaml,
 * by variant. The probe compares live rows against these. Keep in step with
 * the spec when Netic ships a new version.
 */

/** Interaction keys on every row, whatever the modality and options (42 in v1.4.0). */
export const INTERACTION_BASE_KEYS = [
  "id", "updatedAt", "postTransferUpdatedAt", "tenant", "phoneNumber", "date", "dateTime", "callDurationAi",
  "callDurationHuman", "callDurationTotal", "leadStatus", "category", "reason", "subReason", "trade", "workType",
  "triagedJobType", "jobId", "transferredTo", "transferNumber", "transferAnswered", "postTransferOutcome",
  "postTransferReason", "postTransferSubReason", "postTransferJobId", "postTransferJobType", "bookedByOther",
  "bookedByOtherJobId", "serviceTitanCallId", "serviceTitanBookingId", "serviceTitanCampaignId",
  "serviceTitanCampaignName", "modality", "leadSource", "gclid", "msclkid", "utmSource", "utmMedium", "utmCampaign",
  "utmContent", "utmTerm", "utmId",
];

/** Only on `inbound_text` and `recapture_text` rows; absent on call rows. */
export const INTERACTION_TEXT_KEYS = [
  "lastNeticMessageAt", "lastTeamMessageAt", "lastCustomerMessageAt", "lastActivityAt", "textStatus", "stoppedReason",
];

/**
 * Only with `include_transcript`. `ai` adds `transcript`; `all` also adds
 * `postTransferTranscript` (always null on text rows).
 */
export const INTERACTION_TRANSCRIPT_AI_KEYS = ["transcript"];
export const INTERACTION_TRANSCRIPT_ALL_KEYS = ["transcript", "postTransferTranscript"];

/** Only with `include_summary=true`. */
export const INTERACTION_SUMMARY_KEYS = ["callSummary", "callSummaryIncludesHumanLeg", "callSummaryUpdatedAt"];

/** Every interaction field in the v1.4.0 spec, whichever modality or option adds it. */
export const INTERACTION_KEYS = [
  ...INTERACTION_BASE_KEYS, ...INTERACTION_TRANSCRIPT_ALL_KEYS, ...INTERACTION_SUMMARY_KEYS, ...INTERACTION_TEXT_KEYS,
];

/** The keys an interaction row should carry for this modality and these options. */
export function interactionKeys(opts: { text?: boolean; transcript?: "ai" | "all"; summary?: boolean } = {}): string[] {
  return [
    ...INTERACTION_BASE_KEYS,
    ...(opts.transcript === "all" ? INTERACTION_TRANSCRIPT_ALL_KEYS : opts.transcript === "ai" ? INTERACTION_TRANSCRIPT_AI_KEYS : []),
    ...(opts.summary ? INTERACTION_SUMMARY_KEYS : []),
    ...(opts.text ? INTERACTION_TEXT_KEYS : []),
  ];
}

export const TGL_SERVICETITAN_KEYS = [
  "booked_at", "job_id", "job_type_name", "booked_by_technician_id", "technician_name", "source_business_unit",
  "booked_business_unit", "arrival_window_start", "id", "updated_at",
];

export const TGL_CARGAS_KEYS = [
  "date", "outcome_type", "account_number", "source_job_id", "source_service_code", "technician_name", "service_type",
  "appointment_date", "advisor_name", "note_text", "booked_job_id", "id", "updated_at",
];

export const SCHEDULER_BOOKING_SERVICETITAN_KEYS = [
  "session_created_at", "session_status", "session_source", "customer_phone_number", "service_titan_job_id",
  "service_titan_tenant_id", "job_type_id", "workflow", "marketing_campaign_id", "location_id", "booked_job_created_at",
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "gclid", "fbclid", "msclkid",
  "landing_page_url", "referrer_url", "id", "updated_at",
];

export const SCHEDULER_BOOKING_SESSION_KEYS = [
  "session_created_at", "session_status", "session_source", "outcome_type", "booked_job_id", "appointment_date",
  "advisor_name", "customer_name", "customer_phone_number", "customer_type", "street_address", "city", "state",
  "zip_code", "customer_id", "location_id", "trade", "work_type", "workflow", "job_type", "job_details", "utm_source",
  "utm_medium", "utm_campaign", "utm_term", "utm_content", "gclid", "fbclid", "msclkid", "landing_page_url",
  "referrer_url", "id", "updated_at",
];

/** Sessions are `additionalProperties: string`; these are the keys the description names. */
export const SCHEDULER_SESSION_KEYS = [
  "status", "last_step", "booked_from", "blocker_type", "blocker_detail", "booked_job_id", "se_campaign", "utm_source",
  "utm_medium", "utm_campaign", "utm_term", "utm_content", "gclid", "gbraid", "wbraid", "fbclid", "msclkid",
  "landing_page_url", "referrer_url", "marketing_source", "customer_is_new", "location_is_new", "issue_description",
  "appointment_start", "appointment_end",
];

export const REFERRER_KEYS = ["referrer_email", "booked_at", "st_job_id", "job_type", "customer_name", "appointment_date", "status", "id", "updated_at"];

export const OUTBOUND_KEYS = [
  "id", "service_titan_call_id", "job_id", "tenant", "call_placed_at", "call_duration_seconds", "agent_id", "agent_name",
  "customer_phone", "call_type", "call_reason", "summary", "transcript", "analysis",
];

/** Utilization rows (in the spec since v1.4.0; matches what the probe saw live since 2026-09-25). */
export const UTILIZATION_KEYS = [
  "date", "type", "name", "businessUnitId", "groups", "percentBooked", "jobHours", "shiftHours", "nonJobHours",
  "availableHours", "jobs",
];

/** `/api/public/metrics/texts/messages` rows with `format=json`; every value is a string. */
export const TEXT_MESSAGE_KEYS = ["interaction_id", "customer_phone", "assistant_phone", "sent_at", "sender", "agent_name"];

/** `/api/public/sms-consent` rows. `lastConsentEvent` is an object with `LAST_CONSENT_EVENT_KEYS`. */
export const SMS_CONSENT_KEYS = [
  "phoneNumber", "serviceTitanCustomerId", "globalSmsStatus", "promotionalSmsStatus", "fsmDoNotText", "lastConsentEvent",
  "updatedAt",
];

export const LAST_CONSENT_EVENT_KEYS = ["eventType", "occurredAt", "sourceType", "marketingType"];

/** sms-consent's keyset `pagination`, in place of the report `PaginationMeta`. */
export const CURSOR_PAGINATION_KEYS = ["limit", "hasMore", "nextCursor"];
