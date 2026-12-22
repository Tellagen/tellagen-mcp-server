import { z } from "zod";
import type { TellagenClient } from "../client.js";
import { formatError } from "../errors.js";
import { allowedSeverities, terminalStatuses } from "../workspace-values.js";
import { textResult, untrusted, type TextResult } from "./response-common.js";

/** Rows of a list when the caller names no limit: enough to choose from, small enough to read. */
export const DEFAULT_INCIDENT_LIMIT = 25;
/** Events of a timeline page when the caller names no limit. */
export const DEFAULT_TIMELINE_LIMIT = 30;

const time = z.string().datetime({ offset: true });

export const listIncidentsShape = {
  status: z
    .enum(["active", "resolved", "all"])
    .optional()
    .describe(
      "active: every incident that is not finished. resolved: every finished one (resolved, closed, cancelled and each terminal stage). Default all",
    ),
  severity: z.string().trim().min(1).max(64).optional().describe("Severity key of the workspace, for example sev1"),
  service: z.string().trim().min(1).max(128).optional().describe("Service name, as the incidents show it"),
  created_from: time.optional().describe("Only incidents created at or after this time, ISO 8601"),
  created_to: time.optional().describe("Only incidents created at or before this time, ISO 8601"),
  limit: z.number().int().min(1).max(100).optional().describe(`Rows in one answer. Default ${DEFAULT_INCIDENT_LIMIT}`),
  cursor: z.string().min(1).optional().describe("next_cursor of the previous answer. Send it with the same filters"),
};

export const timelineShape = {
  limit: z.number().int().min(1).max(100).optional().describe(`Events in one answer. Default ${DEFAULT_TIMELINE_LIMIT}`),
  cursor: z.string().min(1).optional().describe("next_cursor of the previous answer. Send it with the same order"),
  order: z.enum(["desc", "asc"]).optional().describe("desc (the default): newest first. asc: oldest first"),
};

export interface ListIncidentsInput {
  status?: "active" | "resolved" | "all";
  severity?: string;
  service?: string;
  created_from?: string;
  created_to?: string;
  limit?: number;
  cursor?: string;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** The fields of one list row. The rest of an incident is read with tellagen_get_incident. */
function row(value: unknown): Record<string, unknown> {
  const incident = record(value);
  const out: Record<string, unknown> = {};
  for (const key of ["id", "human_id", "title", "severity", "status", "service", "created_at"]) {
    if (incident[key] !== undefined && incident[key] !== "") out[key] = incident[key];
  }
  if (typeof incident.incident_manager === "string" && incident.incident_manager) out.lead = incident.incident_manager;
  return out;
}

export async function listIncidents(client: TellagenClient, input: ListIncidentsInput): Promise<TextResult> {
  const params = new URLSearchParams();
  // "status" of the API is the key of one workflow stage, so "active" is the scope of every unfinished one.
  if (input.status === "active") params.set("status_scope", "ongoing");
  if (input.status === "resolved") {
    for (const status of await terminalStatuses(client)) params.append("status", status);
  }
  if (input.severity !== undefined) params.set("severity", input.severity);
  if (input.service !== undefined) params.set("service", input.service);
  if (input.created_from !== undefined) params.set("created_from", input.created_from);
  if (input.created_to !== undefined) params.set("created_to", input.created_to);
  params.set("limit", String(input.limit ?? DEFAULT_INCIDENT_LIMIT));
  if (input.cursor !== undefined) params.set("cursor", input.cursor);
  params.set("include_counts", "true");

  const data = record(await client.get(`/api/v1/incidents?${params.toString()}`));
  const incidents = (Array.isArray(data.incidents) ? data.incidents : []).map(row);

  // The API answers a severity it does not know with an empty list. That would read as "no such incident".
  if (incidents.length === 0 && input.severity !== undefined && input.cursor === undefined) {
    const allowed = await allowedSeverities(client);
    if (allowed.length > 0 && !allowed.some((key) => key.toLowerCase() === input.severity!.toLowerCase())) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              error: true,
              code: "unknown_severity",
              message: `This workspace has no severity "${input.severity}".`,
              allowed_values: allowed,
              hint: "Call the tool again with one of allowed_values.",
            }),
          },
        ],
        isError: true,
      };
    }
  }

  const pagination = record(data.pagination);
  const counts = record(data.collection_counts);
  const nextCursor = pagination.next_cursor ?? data.next_cursor;
  const answer: Record<string, unknown> = { returned: incidents.length };
  if (typeof counts.matched === "number") answer.matched = counts.matched;
  answer.has_more = (pagination.has_more ?? data.has_more) === true;
  if (typeof nextCursor === "string" && nextCursor) answer.next_cursor = nextCursor;
  if (data.history_limited !== undefined) answer.history_limited = data.history_limited;
  if (data.restricted_count !== undefined) answer.restricted_count = data.restricted_count;
  answer.incidents = incidents;
  return textResult(untrusted(answer));
}

/**
 * The cursor this server gives out: the number of events already returned, a
 * colon, and the cursor of Tellagen. The number is what makes "events not
 * shown" right on a later page. A cursor of Tellagen holds no colon.
 */
function readCursor(cursor: string): { shown: number | undefined; cursor: string } {
  const match = /^(\d{1,9}):(.+)$/.exec(cursor);
  return match ? { shown: Number(match[1]), cursor: match[2]! } : { shown: undefined, cursor };
}

export async function incidentTimeline(
  client: TellagenClient,
  incidentId: number,
  input: { limit?: number; cursor?: string; order?: "desc" | "asc" },
): Promise<TextResult> {
  const order = input.order ?? "desc";
  const params = new URLSearchParams({ order, limit: String(input.limit ?? DEFAULT_TIMELINE_LIMIT) });
  let shownBefore: number | undefined = 0;
  if (input.cursor !== undefined) {
    const read = readCursor(input.cursor);
    shownBefore = read.shown;
    params.set("cursor", read.cursor);
  }

  const data = record(await client.get(`/api/v1/incidents/${incidentId}/timeline?${params.toString()}`));
  const events = Array.isArray(data.events) ? data.events : [];
  const pagination = record(data.pagination);
  const restCursor = pagination.next_cursor ?? data.next_cursor;
  const matched = typeof data.matched_count === "number" ? data.matched_count : undefined;

  const answer: Record<string, unknown> = {
    order: order === "desc" ? "newest first" : "oldest first",
    returned: events.length,
  };
  const hasMore = typeof restCursor === "string" && restCursor !== "";
  if (matched !== undefined) {
    answer.matched = matched;
    // With the count of the earlier pages, what is left ahead. Without it, all that this answer leaves out.
    const notShown = hasMore ? Math.max(0, matched - (shownBefore ?? 0) - events.length) : shownBefore === undefined ? Math.max(0, matched - events.length) : 0;
    answer.events_not_shown = notShown;
    if (notShown > 0) {
      const ahead = order === "desc" ? "older" : "newer";
      const next = hasMore ? " Call again with next_cursor as cursor to read them." : "";
      answer.note =
        shownBefore === undefined
          ? `${notShown} events are not in this answer.${next}`
          : `${notShown} ${ahead} events are not shown.${next}`;
    }
  }
  if (hasMore) {
    answer.next_cursor = shownBefore === undefined ? restCursor : `${shownBefore + events.length}:${restCursor}`;
  }
  if (data.latest_started_at !== undefined && data.latest_started_at !== null) answer.latest_started_at = data.latest_started_at;
  answer.events = events;
  return textResult(untrusted(answer));
}

/** The answer of a read that failed. */
export function readFailure(err: unknown): TextResult {
  return { content: [{ type: "text", text: formatError(err) }], isError: true };
}
