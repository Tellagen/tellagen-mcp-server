import type { TellagenClient } from "./client.js";
import { plainLine, TellagenAPIError } from "./errors.js";

const FIND_HINT = "tellagen_list_incidents and tellagen_search give the ID and the number of each incident.";

function notFound(value: string): TellagenAPIError {
  return new TellagenAPIError(404, "incident_not_found", `There is no incident "${plainLine(value, 100)}" in this workspace.`, {
    hint: FIND_HINT,
  });
}

/**
 * The numeric ID of an incident given as text: the ID itself, or the incident
 * number that people use (INC-...), which Tellagen looks up.
 */
export async function resolveIncidentId(client: TellagenClient, value: string): Promise<number> {
  const text = value.trim();
  const numeric = /^#?(\d{1,15})$/.exec(text);
  if (numeric && Number(numeric[1]) > 0) return Number(numeric[1]);

  const reference = text.startsWith("ir1_")
    ? text
    : `ir1_${Buffer.from(text.replace(/^inc-/i, "INC-"), "utf8").toString("base64url")}`;
  let data: { incident?: { id?: unknown } };
  try {
    data = await client.get(`/api/v1/incident-references/${encodeURIComponent(reference)}`);
  } catch (err) {
    if (err instanceof TellagenAPIError && (err.status === 400 || (err.status === 404 && err.code === "not_found"))) {
      throw notFound(text);
    }
    // A 404 with no code of Tellagen: this Tellagen has no such route.
    if (err instanceof TellagenAPIError && (err.status === 404 || err.status === 405)) {
      throw new TellagenAPIError(
        err.status,
        "incident_number_unsupported",
        "This Tellagen does not look up incident numbers. Give the numeric incident ID.",
        { hint: FIND_HINT },
      );
    }
    throw err;
  }
  const id = data?.incident?.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw notFound(text);
  return id;
}
