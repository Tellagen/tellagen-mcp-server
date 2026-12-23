/**
 * Every tool of the server, in the order a client lists them, with the
 * toolset it belongs to and what it may change. The order is fixed so a
 * client can cache the list.
 */

export const TOOLSETS = ["diagnosis", "incidents", "timeline", "postmortem", "response", "settings"] as const;
export type Toolset = (typeof TOOLSETS)[number];

/** The toolsets that are on when a person chooses nothing. */
export const DEFAULT_TOOLSETS: readonly Toolset[] = ["diagnosis", "incidents"];

export const TOOLSET_SUMMARY: Record<Toolset, string> = {
  diagnosis:
    "Run a diagnosis: find and pick up a run, post trace steps, checks, causes and findings, build figures and source links, and complete the run.",
  incidents:
    "Read the brief of an incident and edit incidents, find similar ones, read action items and postmortems, services, impact and affected customers, search, ask a question, start a run, and read an incident's runs and findings.",
  timeline: "Read and edit timeline events and comments, and promote a finding to the timeline.",
  postmortem: "Postmortem revision proposals and runbook candidates from a postmortem.",
  response:
    "Work on an incident outside a diagnosis run: add a timeline entry, an action item or an affected customer, and keep the situation report in the incident channel up to date. It also holds the proposals for a decision that a person makes.",
  settings:
    "Setup checks (data source probe, MCP tool check sessions) and run inspection (trace steps, matched runbooks, waivers, scope).",
};

/**
 * - read: changes nothing in Tellagen.
 * - add: creates a record or moves a run forward; it removes nothing.
 * - change: overwrites fields of an existing record, or ends a run.
 */
export type ToolEffect = "read" | "add" | "change";

/** The kinds of API key that Tellagen makes. */
export const KEY_KINDS = ["personal", "integration", "agent"] as const;
export type KeyKind = (typeof KEY_KINDS)[number];

const READ = "incidents:read";
const WRITE = "incidents:write";

export interface ToolCatalogEntry {
  name: string;
  /** The short name a client shows to a person. */
  title: string;
  /** The key scopes the tool cannot work without. Left out, it needs none. */
  scopes?: readonly string[];
  /** The kinds of key Tellagen lets use it. Left out, every kind. */
  kinds?: readonly KeyKind[];
  toolset: Toolset;
  effect: ToolEffect;
  /** A repeat with the same input leaves the same state. */
  idempotent?: boolean;
  /** The tool reaches a system other than Tellagen (a Grafana health check, an image URL). */
  openWorld?: boolean;
  /**
   * The tool only proposes a change. A person accepts it in Tellagen, so it
   * changes nothing until then. A client that the workspace feed started may
   * call it, and no other tool that writes.
   */
  propose?: true;
}

export const TOOL_CATALOG: readonly ToolCatalogEntry[] = [
  // diagnosis
  { name: "tellagen_next_investigation", title: "Find the next run to diagnose", toolset: "diagnosis", effect: "read", scopes: [READ] },
  { name: "tellagen_pick_up_investigation", title: "Pick up a diagnosis run", toolset: "diagnosis", effect: "add", idempotent: true, scopes: [WRITE] },
  { name: "tellagen_resume", title: "Resume the open run", toolset: "diagnosis", effect: "add", idempotent: true, scopes: [READ] },
  { name: "tellagen_get_incident_context", title: "Read the context of a run", toolset: "diagnosis", effect: "read", scopes: [READ] },
  { name: "tellagen_post_trace_step", title: "Post a check to the run", toolset: "diagnosis", effect: "add", idempotent: true, scopes: [WRITE] },
  { name: "tellagen_post_runbook_check_attempt", title: "Post a runbook check", toolset: "diagnosis", effect: "add", idempotent: true, scopes: [WRITE] },
  { name: "tellagen_update_cause", title: "Set the state of a cause", toolset: "diagnosis", effect: "change", idempotent: true, scopes: [WRITE] },
  { name: "tellagen_post_finding", title: "Post a finding", toolset: "diagnosis", effect: "add", scopes: [WRITE] },
  { name: "tellagen_update_finding", title: "Update a finding", toolset: "diagnosis", effect: "change", scopes: [WRITE] },
  { name: "tellagen_build_figure", title: "Build a figure", toolset: "diagnosis", effect: "read" },
  { name: "tellagen_build_fix_option", title: "Build a fix option", toolset: "diagnosis", effect: "read" },
  { name: "tellagen_build_source_link", title: "Build a source link", toolset: "diagnosis", effect: "read" },
  { name: "tellagen_get_context_attachment", title: "Read a run screenshot", toolset: "diagnosis", effect: "read", scopes: [READ] },
  { name: "tellagen_get_investigation_coverage", title: "Read the runbook coverage", toolset: "diagnosis", effect: "read", scopes: [READ] },
  { name: "tellagen_post_timeline_event", title: "Post a key moment to the timeline", toolset: "diagnosis", effect: "add", scopes: [WRITE] },
  { name: "tellagen_complete_investigation", title: "Complete the diagnosis", toolset: "diagnosis", effect: "change", scopes: [WRITE] },
  { name: "tellagen_amend_investigation", title: "Add to a finished diagnosis", toolset: "diagnosis", effect: "add", idempotent: true, scopes: [WRITE] },
  { name: "tellagen_pick_up_run_request", title: "Take a request on a finished run", toolset: "diagnosis", effect: "add", scopes: [WRITE] },
  { name: "tellagen_end_run_request", title: "End a request on a run", toolset: "diagnosis", effect: "change", idempotent: true, scopes: [WRITE] },
  { name: "tellagen_get_guide", title: "Read the Tellagen guide", toolset: "diagnosis", effect: "read", scopes: [] },
  // incidents
  { name: "tellagen_list_incidents", title: "List incidents", toolset: "incidents", effect: "read", scopes: [READ] },
  { name: "tellagen_get_incident_brief", title: "Read the incident brief", toolset: "incidents", effect: "read", scopes: [READ] },
  { name: "tellagen_get_incident", title: "Read an incident", toolset: "incidents", effect: "read", scopes: [READ] },
  { name: "tellagen_get_incident_timeline", title: "Read an incident timeline", toolset: "incidents", effect: "read", scopes: [READ] },
  { name: "tellagen_list_similar_incidents", title: "Find similar incidents", toolset: "incidents", effect: "read", scopes: [READ] },
  { name: "tellagen_list_action_items", title: "List action items", toolset: "incidents", effect: "read", scopes: [READ] },
  { name: "tellagen_get_postmortem", title: "Read the submitted postmortem", toolset: "incidents", effect: "read", scopes: [READ] },
  { name: "tellagen_create_incident", title: "Create an incident", toolset: "incidents", effect: "add", scopes: [WRITE], kinds: ["personal", "integration"] },
  { name: "tellagen_update_incident", title: "Update incident fields", toolset: "incidents", effect: "change", scopes: [WRITE] },
  { name: "tellagen_search", title: "Search the workspace", toolset: "incidents", effect: "read", scopes: [READ, "custom_fields:read"] },
  { name: "tellagen_list_services", title: "List services", toolset: "incidents", effect: "read", scopes: ["services:read"] },
  { name: "tellagen_get_service", title: "Read a service", toolset: "incidents", effect: "read", scopes: ["services:read"] },
  { name: "tellagen_get_impact_summary", title: "Read the customer impact summary", toolset: "incidents", effect: "read", scopes: [READ, "customer_revenue:read"] },
  { name: "tellagen_list_affected_customers", title: "List affected customers", toolset: "incidents", effect: "read", scopes: [READ] },
  { name: "tellagen_start_investigation", title: "Start a diagnosis run", toolset: "incidents", effect: "add", scopes: [WRITE] },
  { name: "tellagen_list_investigation_runs", title: "List the runs of an incident", toolset: "incidents", effect: "read", scopes: [READ] },
  { name: "tellagen_get_investigation_workspace", title: "Read the diagnosis workspace", toolset: "incidents", effect: "read", scopes: [READ] },
  { name: "tellagen_list_findings", title: "List findings", toolset: "incidents", effect: "read", scopes: [READ] },
  { name: "tellagen_get_finding", title: "Read a finding", toolset: "incidents", effect: "read", scopes: [READ] },
  // A question runs a model and spends AI credits of the workspace, and Tellagen counts it against the person's
  // hour. That is why it is "add", not "read": a client that approves reads by itself still asks for it, and a
  // listened run (reads only) never calls it.
  { name: "tellagen_ask", title: "Ask Tellagen a question", toolset: "incidents", effect: "add", scopes: [READ], kinds: ["personal"] },
  // timeline
  { name: "tellagen_get_timeline_event", title: "Read a timeline event", toolset: "timeline", effect: "read", scopes: [READ] },
  { name: "tellagen_update_timeline_event", title: "Update a timeline event", toolset: "timeline", effect: "change", scopes: [WRITE] },
  { name: "tellagen_list_timeline_comments", title: "List comments on a timeline event", toolset: "timeline", effect: "read", scopes: [READ] },
  { name: "tellagen_add_timeline_comment", title: "Comment on a timeline event", toolset: "timeline", effect: "add", scopes: [WRITE] },
  { name: "tellagen_promote_finding", title: "Promote a finding to the timeline", toolset: "timeline", effect: "add", scopes: [WRITE] },
  // postmortem
  { name: "tellagen_get_postmortem_revision_request", title: "Read postmortem revision request", toolset: "postmortem", effect: "read", scopes: [READ] },
  { name: "tellagen_submit_postmortem_revision_proposal", title: "Submit postmortem revision proposal", toolset: "postmortem", effect: "add", scopes: [WRITE] },
  { name: "tellagen_get_postmortem_analysis_request", title: "Read postmortem analysis request", toolset: "postmortem", effect: "read", scopes: [READ] },
  { name: "tellagen_submit_postmortem_runbook_candidates", title: "Submit postmortem runbook candidates", toolset: "postmortem", effect: "add", scopes: [WRITE] },
  // response
  { name: "tellagen_add_timeline_entry", title: "Add a timeline entry", toolset: "response", effect: "add", idempotent: true, scopes: [WRITE] },
  { name: "tellagen_add_action_item", title: "Add an action item", toolset: "response", effect: "add", scopes: [WRITE] },
  { name: "tellagen_add_affected_customer", title: "Add affected customers", toolset: "response", effect: "add", scopes: [WRITE] },
  { name: "tellagen_preview_situation_report", title: "Preview the situation report", toolset: "response", effect: "read", scopes: [READ] },
  { name: "tellagen_post_situation_report", title: "Post the situation report", toolset: "response", effect: "change", idempotent: true, scopes: [WRITE], kinds: ["agent"] },
  { name: "tellagen_list_proposals", title: "List the proposals of an incident", toolset: "response", effect: "read", scopes: [READ] },
  { name: "tellagen_get_status_update_share_options", title: "Read where a status update can go", toolset: "response", effect: "read", scopes: [READ] },
  { name: "tellagen_propose_severity", title: "Propose a severity", toolset: "response", effect: "add", idempotent: true, propose: true, scopes: [WRITE], kinds: ["agent"] },
  { name: "tellagen_propose_status", title: "Propose a status", toolset: "response", effect: "add", idempotent: true, propose: true, scopes: [WRITE], kinds: ["agent"] },
  { name: "tellagen_propose_role", title: "Propose a role", toolset: "response", effect: "add", idempotent: true, propose: true, scopes: [WRITE], kinds: ["agent"] },
  { name: "tellagen_propose_status_update", title: "Draft an update for stakeholders", toolset: "response", effect: "add", idempotent: true, propose: true, scopes: [WRITE], kinds: ["agent"] },
  // settings
  { name: "tellagen_probe_datasource", title: "Check a data source", toolset: "settings", effect: "read", openWorld: true, scopes: [READ] },
  { name: "tellagen_get_diagnostic_session", title: "Read a tool check session", toolset: "settings", effect: "read", scopes: [READ] },
  { name: "tellagen_report_diagnostic_tools", title: "Report the tools of a tool check", toolset: "settings", effect: "add", scopes: [WRITE] },
  { name: "tellagen_report_available_sources", title: "Report the sources this client has", toolset: "settings", effect: "add", idempotent: true, scopes: [WRITE] },
  { name: "tellagen_list_trace_steps", title: "List the checks of a run", toolset: "settings", effect: "read", scopes: [READ] },
  { name: "tellagen_list_runbooks", title: "List the matched runbooks", toolset: "settings", effect: "read", scopes: [READ] },
  { name: "tellagen_list_investigation_runbook_waivers", title: "List skipped runbook checks", toolset: "settings", effect: "read", scopes: [READ] },
  { name: "tellagen_update_investigation_scope", title: "Set the scope of a diagnosis", toolset: "settings", effect: "change", scopes: [WRITE] },
];

/** The tool that turns a toolset on. It is always listed, last. */
export const ENABLE_TOOLSET_TOOL = "tellagen_enable_toolset";

export const ENABLE_TOOLSET_TITLE = "Turn on more Tellagen tools";

/** The sign-in tool. It is always listed, after the enable tool, because it must work before any setup. */
export const SIGN_IN_TOOL = "tellagen_sign_in";

/** The MCP annotations of a catalog entry. */
export function toolAnnotations(entry: ToolCatalogEntry): {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
} {
  const readOnly = entry.effect === "read";
  return {
    title: entry.title,
    readOnlyHint: readOnly,
    destructiveHint: entry.effect === "change",
    idempotentHint: readOnly || entry.idempotent === true,
    openWorldHint: entry.openWorld === true,
  };
}

export type ToolsetSelection = readonly Toolset[] | "all";

/**
 * Reads a toolset list such as "diagnosis,timeline" or "all". An unknown
 * name is an error that names the valid ones, so a typing mistake does not
 * silently hide tools.
 */
export function parseToolsets(value: string | undefined): ToolsetSelection {
  const names = (value ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 0);
  if (names.length === 0) return DEFAULT_TOOLSETS;
  if (names.includes("all")) return "all";
  const unknown = names.filter((name) => !(TOOLSETS as readonly string[]).includes(name));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown toolset ${unknown.map((name) => `"${name.slice(0, 40)}"`).join(", ")}. Use all, or a comma-separated list of: ${TOOLSETS.join(", ")}.`,
    );
  }
  return TOOLSETS.filter((toolset) => names.includes(toolset));
}
