/** Structured error from the Tellagen API. */
export class TellagenAPIError extends Error {
  /**
   * The toolsets that were on when the call failed. The client sets it, so a
   * hint can say whether a tool of an off set must be turned on first.
   */
  toolsetsOn?: readonly string[];

  /** The kind of the key, when Tellagen has said it: only an agent key can propose. */
  keyKind?: string;

  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly payload?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "TellagenAPIError";
  }
}

/**
 * The server cannot talk to Tellagen until a person changes the setup: no
 * key, a key Tellagen refuses, or a paused seat. The message holds the steps
 * and never a secret value.
 */
export class TellagenSetupError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly steps: readonly string[],
  ) {
    super(message);
    this.name = "TellagenSetupError";
  }
}

/** A run tool was called with no run id and this session holds no run. */
export class NoActiveRunError extends Error {
  readonly code = "no_active_run";
  constructor(message: string) {
    super(message);
    this.name = "NoActiveRunError";
  }
}

/**
 * Text of an error that a person reads in a terminal, as one line: no control
 * character, no line break and no mark that turns the direction of the text.
 */
export function plainLine(text: string, max: number): string {
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim()
    .slice(0, max)
    .trim();
}

function fieldPath(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 160) : "";
}

/**
 * A line that tells the model how to correct a request that Tellagen refused
 * because of a field: the wrong type of a value, or a field the route does
 * not know. The paths come from Tellagen and say no value back.
 */
export function fieldErrorHint(err: TellagenAPIError): string | undefined {
  const payload = err.payload ?? {};
  const field = fieldPath(payload.field);
  if (err.code === "invalid_field_type" && field) {
    return `Correct the field "${field}" as the message says, keep the other fields, and send the request again.`;
  }
  if (err.code === "unknown_field") {
    const details = payload.details as { fields?: unknown } | undefined;
    const listed = Array.isArray(details?.fields) ? details!.fields.map(fieldPath).filter(Boolean).slice(0, 20) : [];
    const paths = listed.length > 0 ? listed : field ? [field] : [];
    if (paths.length > 0) {
      return `Tellagen does not know these fields: ${paths.map((path) => `"${path}"`).join(", ")}. Remove them or use the name the tool describes, and send the request again. Do not send a field that the tool does not list.`;
    }
  }
  return undefined;
}

/** The route that Tellagen names to propose a change that a person decides. */
type ProposeWith = { method: string; path: string; kind?: string };

/** The details object of a refusal, in either shape of an error body. */
function detailsOf(err: TellagenAPIError): Record<string, unknown> {
  const nested = err.payload?.error_detail as { details?: unknown } | undefined;
  const details = err.payload?.details ?? nested?.details;
  return details && typeof details === "object" && !Array.isArray(details) ? (details as Record<string, unknown>) : {};
}

function proposeWith(err: TellagenAPIError): ProposeWith | undefined {
  const route = detailsOf(err).propose_with as Partial<ProposeWith> | undefined;
  if (!route || typeof route.method !== "string" || typeof route.path !== "string") return undefined;
  if (!/^[A-Z]{3,7}$/.test(route.method) || !/^\/api\/v1\/[A-Za-z0-9_\-{}/]{1,200}$/.test(route.path)) return undefined;
  const kind = typeof route.kind === "string" && /^[a-z_]{1,40}$/.test(route.kind) ? route.kind : undefined;
  return { method: route.method, path: route.path, ...(kind ? { kind } : {}) };
}

/** The tool that proposes each kind of proposal. */
const PROPOSE_TOOL_BY_KIND: Readonly<Record<string, string>> = {
  severity: "tellagen_propose_severity",
  status: "tellagen_propose_status",
  roles: "tellagen_propose_role",
  status_update: "tellagen_propose_status_update",
};

/** The sentence that turns on the toolset of the propose tools, when it is off. */
function enableResponseSentence(err: TellagenAPIError): string {
  return err.toolsetsOn?.includes("response") ? "" : " First call tellagen_enable_toolset with response.";
}

const A_PERSON_DECLARES =
  "A person declares the incident in Tellagen. There is nothing to propose. Do not look for another way to make the change. Tell the person what you found.";

const SOMEONE_ELSE_DECIDES =
  "A person decides this in Tellagen. Do not retry it, and do not look for another way to make the change.";

/**
 * Tellagen refuses a key that makes a decision that a person makes: closing,
 * reopening, the severity, the roles, a root cause, a fix. It also refuses a
 * key on a route for a signed-in person. Say what to do instead, in plain
 * words, so the model does not try another way: name the tool that proposes
 * the change, or say that there is nothing to propose.
 */
function personOnlyHint(err: TellagenAPIError): string | undefined {
  const cannotPropose = err.keyKind !== undefined && err.keyKind !== "agent";
  const proposable =
    err.code === "incident_change_requires_person" ||
    (err.code === "requires_person" && detailsOf(err).decision !== "declare" && proposeWith(err) !== undefined && proposeWith(err)!.kind !== "declaration");
  if (cannotPropose && proposable) {
    return "A person decides this in Tellagen, and your key cannot propose it. Tell the person what you would change. Do not retry it, and do not look for another way to make the change.";
  }
  if (err.code === "incident_change_requires_person") {
    // The shape of an older Tellagen: it names no kind. The status and the severity can be proposed.
    return `A person decides this in Tellagen. Use tellagen_propose_status for the status or tellagen_propose_severity for the severity to propose it. Do not retry it, and do not look for another way to make the change. The customer impact has no proposal: tell the person what you found.${enableResponseSentence(err)}`;
  }
  if (err.code === "requires_person") {
    // No agent key declares an incident, and there is no proposal for it: say so plainly, whatever route the refusal names.
    if (detailsOf(err).decision === "declare" || proposeWith(err)?.kind === "declaration") return A_PERSON_DECLARES;
    const route = proposeWith(err);
    if (!route) {
      return "Only a person does this in Tellagen. There is nothing to propose. Tell the person what you found.";
    }
    const tool = route.kind ? PROPOSE_TOOL_BY_KIND[route.kind] : undefined;
    if (tool) {
      return `A person decides this in Tellagen. Use ${tool} to propose it. Do not look for another way to make the change.${enableResponseSentence(err)}`;
    }
    return `${SOMEONE_ELSE_DECIDES} Propose the change with ${route.method} ${route.path}${route.kind ? ` and the kind "${route.kind}"` : ""}, and say what you found. A person then decides.`;
  }
  if (err.code === "session_only") {
    return "Only a person who is signed in to Tellagen can do this. An API key cannot. Do not retry it. Tell the person what you would do, and let them do it in Tellagen.";
  }
  return undefined;
}

/** The revision a 409 incident_changed names, when it is a whole number. */
function currentRevision(err: TellagenAPIError): number | undefined {
  const revision = detailsOf(err).current_revision;
  return typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0 ? revision : undefined;
}

/** Whole seconds that Tellagen asked the caller to wait, from the Retry-After header or the body. */
function retryAfterSeconds(err: TellagenAPIError): number | undefined {
  const seconds = err.payload?.retry_after_seconds;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : undefined;
}

/** Plain hints for the refusals of the agent platform: the response tools and the proposals. */
function agentPlatformHint(err: TellagenAPIError): string | undefined {
  switch (err.code) {
    case "agent_platform_disabled":
      return "This workspace has no agent tools turned on. Ask an admin.";
    case "agent_key_required":
      return "This tool needs an agent key. An admin makes one in Settings.";
    case "situation_report_too_soon": {
      const seconds = retryAfterSeconds(err);
      return `The situation report was updated a moment ago. Do not call again for ${seconds === undefined ? "at least 60" : seconds} seconds.`;
    }
    case "incident_has_no_slack_channel":
      return "This incident has no Slack channel, so there is nowhere to post the situation report. Read it with tellagen_preview_situation_report and tell the person.";
    case "agent_ticket_is_quiet":
      return "This ticket is a quiet ticket of an alert, not an incident. Write nothing to it. A person declares the incident in Tellagen.";
    case "incident_changed": {
      const revision = currentRevision(err);
      return `The incident changed after you read it. Read the brief again, check that the proposal still makes sense, and propose with the new revision${revision === undefined ? "" : ` (${revision})`}.`;
    }
    default:
      return undefined;
  }
}

/**
 * What to do after Tellagen refused a write because of the version of the
 * record or because of the idempotency key, in plain words.
 */
const WRITE_GUARD_HINTS: Record<string, string> = {
  precondition_required: "This server did not send the version of the record. Update the Tellagen MCP server.",
  precondition_failed:
    "The record changed while you were writing. Read it again, check that your change still applies, and send the tool call again.",
  idempotency_in_progress:
    "The first call with this input is still running. Wait a second and read the record before you send the call again.",
  idempotency_outcome_unknown:
    "Tellagen cannot tell whether the first call created the record. Read the incident list or the timeline before you create it again.",
  idempotency_key_reused: "This idempotency_key was used for a different input. Send a new key.",
};

export function writeGuardHint(err: TellagenAPIError): string | undefined {
  return Object.prototype.hasOwnProperty.call(WRITE_GUARD_HINTS, err.code) ? WRITE_GUARD_HINTS[err.code] : undefined;
}

/** How a search filter is written, for a model that wrote one Tellagen refused. */
export const SEARCH_FILTER_SYNTAX =
  "A filter is field:operator:value, for example severity:=:sev1 or status:in:open|resolved. Fields: severity, status, service, created_by, region and cf_<name>. Operators: =, in, >, <, >=, <=. Join filters with a comma.";

/** What to do about a record that is not there, or a search that Tellagen cannot read. */
function lookupHint(err: TellagenAPIError): string | undefined {
  if (err.status === 404 && err.code === "not_found") {
    return "Tellagen has no record with that ID in this workspace. Check the ID: tellagen_list_incidents and tellagen_search give incident IDs.";
  }
  if (err.status !== 400) return undefined;
  if (/^invalid filter/i.test(err.message)) return SEARCH_FILTER_SYNTAX;
  if (/'q' or 'filters'/i.test(err.message)) return `Give q (2 characters or more) or filters. ${SEARCH_FILTER_SYNTAX}`;
  if (/^invalid search type/i.test(err.message)) {
    return "types takes: incident, timeline, message, investigation, finding, action, customer, comment, postmortem, runbook, service.";
  }
  return undefined;
}

/** The error of a call that got no answer at all: the address is wrong or cannot be reached. */
function networkError(err: Error): string | undefined {
  const { tellagenHost, cause } = err as Error & { tellagenHost?: unknown; cause?: { code?: unknown } };
  if (typeof tellagenHost !== "string") return undefined;
  const reason = typeof cause?.code === "string" ? ` (${cause.code})` : "";
  return JSON.stringify({
    error: true,
    code: "network_error",
    message: `${plainLine(err.message, 200)}: no answer from ${tellagenHost}${reason}.`,
    hint: "Check that TELLAGEN_API_URL is the API address of your workspace, for example https://yourcompany.api.tellagen.com, and that this computer can reach it. A write may or may not have arrived: read before you send it again.",
  });
}

/** Format an API error into a user-friendly MCP tool error response. */
export function formatError(err: unknown): string {
  if (err instanceof TellagenAPIError) {
    const hint =
      fieldErrorHint(err) ?? personOnlyHint(err) ?? agentPlatformHint(err) ?? writeGuardHint(err) ?? lookupHint(err);
    return JSON.stringify({
      ...(err.payload ?? {}),
      error: true,
      status: err.status,
      code: err.code,
      message: err.message,
      ...(hint ? { hint } : {}),
    });
  }
  if (err instanceof TellagenSetupError) {
    return JSON.stringify({
      error: true,
      code: err.code,
      message: err.message,
      setup_steps: err.steps,
    });
  }
  if (err instanceof NoActiveRunError) {
    return JSON.stringify({ error: true, code: err.code, message: err.message });
  }
  if (err instanceof Error) {
    const network = networkError(err);
    if (network) return network;
    return JSON.stringify({
      error: true,
      message: err.message,
    });
  }
  return JSON.stringify({ error: true, message: String(err) });
}
