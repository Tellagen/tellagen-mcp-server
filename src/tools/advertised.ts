/**
 * What the tool list shows for the large write tools.
 *
 * Codex cuts a schema above 5,000 bytes to a skeleton with no field
 * descriptions, and a list such as `takeaways` arrives with no shape at all.
 * The tool list therefore shows a selection of each large schema. Only the
 * names and the short descriptions are written here: types, fixed values and
 * required fields come from the schema the tool checks, and that check is the
 * full one. A field that is left out here is still accepted.
 * tellagen_get_guide returns the full schema of each of these tools.
 */

export const SCHEMA_BUDGET_BYTES = 5_000;

export type Schema = Record<string, unknown> & {
  type?: string;
  description?: string;
  enum?: unknown[];
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
  anyOf?: Schema[];
  $ref?: string;
};

/** A description for a plain field, or the fields to show of an object or a list of objects. */
export type Pick = string | { d?: string; f?: Record<string, Pick>; schema?: Schema };

const PRIMITIVES = new Set(["string", "number", "integer", "boolean", "null"]);

/** Follows the "$ref" pointers the schema converter writes for a shape it has already written. */
export function resolveRef(node: Schema, root: Schema): Schema {
  let current = node;
  while (typeof current?.$ref === "string") {
    current = current.$ref
      .slice(2)
      .split("/")
      .reduce((at, part) => (at as Record<string, unknown>)[part] as Schema, root);
  }
  return current;
}

function described(schema: Schema, description: string | undefined): Schema {
  return description ? { ...schema, description } : schema;
}

function plain(node: Schema, root: Schema): Schema {
  if (node.anyOf && node.anyOf.every((option) => PRIMITIVES.has(String(resolveRef(option, root).type)))) {
    return { anyOf: node.anyOf.map((option) => ({ type: resolveRef(option, root).type })) };
  }
  if (node.type === "array") {
    const item = node.items ? resolveRef(node.items, root) : {};
    return { type: "array", items: { type: item.type ?? "object", ...(item.enum ? { enum: item.enum } : {}) } };
  }
  return { ...(node.type ? { type: node.type } : {}), ...(node.enum ? { enum: node.enum } : {}) };
}

/**
 * One object with the fields of every form, for an entry that has two forms
 * (a new runbook, or one that extends another). A field that one form forbids
 * comes from the other, and a fixed value of each form becomes the list of them.
 */
function oneForm(node: Schema, root: Schema): Schema {
  const forms = node.anyOf?.map((form) => resolveRef(form, root));
  if (!forms?.every((form) => form.properties)) return node;
  const properties: Record<string, Schema> = {};
  for (const form of forms) {
    for (const [name, child] of Object.entries(form.properties!)) {
      const found = resolveRef(child, root);
      if ("not" in found) continue;
      if ("const" in found) {
        properties[name] = { type: found.type, enum: [...(properties[name]?.enum ?? []), found.const] };
      } else properties[name] ??= found;
    }
  }
  const required = (forms[0]!.required ?? []).filter((name) => forms.every((form) => form.required?.includes(name)));
  return { type: "object", properties, required };
}

function shorten(node: Schema, pick: Pick, root: Schema): Schema {
  if (typeof pick !== "string" && pick.schema) return pick.schema;
  const at = oneForm(resolveRef(node, root), root);
  const description = typeof pick === "string" ? pick : pick.d;
  if (typeof pick === "string" || !pick.f) return described(plain(at, root), description);
  if (at.type === "array") {
    return described({ type: "array", items: shorten(at.items!, { f: pick.f }, root) }, description);
  }
  const properties: Record<string, Schema> = {};
  for (const [name, child] of Object.entries(pick.f)) {
    const found = at.properties?.[name];
    if (found) properties[name] = shorten(found, child, root);
  }
  const required = (at.required ?? []).filter((name) => name in properties);
  return described({ type: "object", properties, ...(required.length > 0 ? { required } : {}) }, description);
}

/** The schema the tool list shows for a tool, or the given one when the tool has no selection. */
export function advertisedSchema(tool: string, full: Schema): Schema {
  const pick = ADVERTISED[tool];
  if (!pick || typeof pick === "string") return full;
  const shown = shorten(full, pick, full);
  // No "$schema": 2020-12 is the default of the protocol, and Codex drops the key.
  return { ...shown, additionalProperties: false };
}

const LINKS: Pick = { d: "Up to 4 sources, from tellagen_build_source_link", f: { kind: "", label: "", url: "" } };

const COVERAGE: Pick = {
  d: "Each source: read or not",
  f: { id: "", source: "", state: "", reason: "Why it was not read", summary: "", finding_ids: "" },
};

const RUN = "The run. Leave out for the one this session picked up.";

const SCREENSHOTS: Pick = { f: { url: "", base64: "", media_type: "", caption: "" } };

const EVIDENCE: Pick = {
  d: "The sources you read",
  f: {
    source: "System, for example grafana-loki or github",
    query: "",
    result_summary: "What it returned",
    result_sample: "Short redacted lines",
    url: "",
    tool_use_id: "Same as on the trace step",
    artifact_id: "",
    command: "Read-only command that shows it again",
    datasource: "",
    links: LINKS,
    screenshots: SCREENSHOTS,
  },
};

const FIGURE: Pick = { schema: { type: "object", description: "A tellagen_build_figure block (stats, trend, run_history etc.), unchanged" } };

const COMPLETE_RESULT: Pick = {
  d: "The result people read. Omit tone, eyebrow, signals_checked (computed). Also: question_verification, repeat_check, window_suggestion.",
  f: {
    conclusion: { f: { sentence: "Headline: at most 15 words, one cause" } },
    likely_cause_label: "Short name of the cause",
    customer_impact: { f: { status: "", verified: "True only with proof", label: "Who felt what" } },
    confidence_percent: "0-100",
    assessment: { f: { diagnosis_state: "" } },
    takeaways: { d: "What to do", f: { title: "", severity: "", body: "" } },
    impact: { f: { state: "", summary: "", started_at: "RFC 3339", ended_at: "" } },
    causal_paths: {
      d: "The chain from cause to effect",
      f: {
        id: "",
        kind: "",
        steps: {
          d: "2 to 4",
          f: {
            id: "",
            claim: "",
            verification: "",
            relation_to_previous: "",
            finding_ids: "Findings that prove it",
            figure: FIGURE,
          },
        },
      },
    },
    ruled_out: { f: { label: "", explanation: "", finding_ids: "" } },
    coverage: COVERAGE,
    unknowns: { f: { label: "", why: "" } },
    change_refs: { d: "Commits, deploys, CI runs", f: { id: "", role: "", kind: "", title: "", repo: "", ref: "" } },
    recommended_actions: { f: { title: "", category: "", priority: "", summary: "" } },
    fix_options: { schema: { type: "array", items: { type: "object" }, description: "Each as tellagen_build_fix_option returned it" } },
    current_state: { d: "Still happening?", f: { state: "", text: "" } },
    alert_verdict: { d: "On an alert: judge it, with reason and proof", f: { verdict: "" } },
  },
};

const RUNBOOK_CANDIDATES: Pick = {
  d: "0 to 3. Read resource://tellagen/contracts/runbooks/v2/runbook-definition.schema.json first.",
  f: {
    relation: "extends needs existing_runbook",
    name: "",
    slug: "",
    description: "What the runbook diagnoses",
    rationale: "",
    reuse_case: "",
    trigger_summary: "What should match it",
    limitations: "Blind spots",
    definition_json: { schema: { type: "object", description: "Structured v2 runbook definition, as that contract gives it" } },
    supporting_evidence: { d: "For each check", f: { check_id: "", investigation_run_id: "", finding_ids: "", trace_step_ids: "" } },
    existing_runbook: { f: { runbook_id: "", version: "" } },
  },
};

export const ADVERTISED: Readonly<Record<string, Pick>> = {
  tellagen_submit_postmortem_runbook_candidates: {
    d: 'Every field: tellagen_get_guide {"topic":"schema/tellagen_submit_postmortem_runbook_candidates"}',
    f: {
      incident_id: "Incident ID or INC- number",
      submission_id: "Your UUID, the same on a retry",
      analysis_request_id: "Of a standalone analysis",
      source_bundle_id: "Required without analysis_request_id",
      postmortem_version_id: "This or the timeline event",
      postmortem_timeline_event_id: "Only with no version ID",
      analysis_summary: "What you reviewed",
      no_candidates_reason: "When candidates is empty",
      no_candidates_reason_code: "When candidates is empty",
      covering_runbook: { d: "With existing_runbook_covers_pattern", f: { runbook_id: "", version: "" } },
      candidates: RUNBOOK_CANDIDATES,
    },
  },
  tellagen_complete_investigation: {
    d: 'Every field: tellagen_get_guide {"topic":"schema/tellagen_complete_investigation"}',
    f: {
      run_id: RUN,
      status: "",
      failure_reason: "When status is failed",
      mitigation_state: "",
      result_summary: COMPLETE_RESULT,
    },
  },
  tellagen_amend_investigation: {
    d: 'Every field: tellagen_get_guide {"topic":"schema/tellagen_amend_investigation"}',
    f: {
      investigation_run_id: "The finished run. Leave out for the one this session completed.",
      request_id: "Only for a responder's request you took",
      reason: "One line: what this adds",
      findings: {
        d: "New findings",
        f: {
          finding_type: "",
          role: "",
          claim: "One sentence. A gap: one question ending in ?",
          evidence_summary: "The body: the supporting data",
          confidence: "0.0-1.0",
          confidence_reason: "",
          checks: { f: { source: "", question: "" } },
          evidence_refs: EVIDENCE,
          potential_root_cause: "True for a new cause",
          root_cause_status: "",
        },
      },
      coverage: COVERAGE,
      result_summary: {
        schema: {
          type: "object",
          description:
            "Only when the headline or causal path changes: the whole new result, with the fields of result_summary in tellagen_complete_investigation",
        },
      },
    },
  },
  tellagen_post_finding: {
    f: {
      incident_id: "Incident ID or INC- number",
      investigation_run_id: RUN,
      finding_type: "",
      role: "contradicts on a negative finding, gap on a gap",
      claim: "One sentence. A gap: one question ending in ?",
      evidence_summary: "The body: the supporting data",
      confidence: "0.0-1.0",
      confidence_reason: "Why this confidence",
      checks: { d: "Gap findings only: 1-3 yes or no checks", f: { source: "Where to look", question: "One yes or no question" } },
      evidence_refs: EVIDENCE,
      screenshots: { d: "Images that show the finding", f: { url: "", base64: "", media_type: "", caption: "" } },
    },
  },
  tellagen_post_trace_step: {
    f: {
      investigation_run_id: RUN,
      request_id: "Only for a responder's request you took",
      step_id: "Your ID for the check, reused for running and done or error",
      step_index: "Display order",
      status: "",
      title: "Short title of the check",
      tool_name: "For example grafana-loki, github, kubectl",
      tool_use_id: "Any unique string; put the same on the finding's evidence",
      result_summary: "Result or progress",
      outcome: "On a finished check: what it did to the cause",
      cause_key: "Your short key of the cause, the same on each of its checks",
      error: "Why the check failed",
      // Any JSON is accepted. Codex drops the description of a field with no type.
      input_json: { schema: { type: "object", description: "Tool input" } },
      result_json: { schema: { type: "object", description: "Result metadata" } },
      started_at: "RFC 3339",
      completed_at: "RFC 3339",
      duration_ms: "How long it took",
      artifact_id: "ID of a stored result",
      artifact_digest: "Its digest",
      result_bytes: "Size of the result",
      truncated: "The result was cut",
      reuse_hint: {
        d: "A read-only check worth reusing",
        f: { diagnostic_intent: "", trigger_summary: "", observed_outcome: "", parameter_names: "" },
      },
      guidance: {
        schema: {
          type: "object",
          description: "Only when a runbook or a responder guided the check. Cite only references frozen at pickup.",
          properties: {
            origin: { type: "string", enum: ["runbook", "agent_judgment", "responder_request", "system_required"] },
            refs: {
              type: "array",
              description: "Empty unless origin is runbook",
              items: {
                type: "object",
                properties: {
                  runbook_id: { type: "integer" },
                  version: { type: "integer" },
                  check_id: { type: "string" },
                  section_id: { type: "string" },
                  source_resolution_id: { type: "string" },
                  relation: { type: "string", enum: ["directed", "informed", "adapted", "deviation"] },
                },
                required: ["runbook_id", "version", "relation"],
              },
            },
            reason: { type: "string" },
          },
          required: ["origin", "refs"],
        },
      },
    },
  },
  tellagen_build_fix_option: {
    f: {
      id: "Short key, unique in the result",
      kind: "permanent_fix removes the cause; mitigation lowers harm",
      where: "Whose system changes",
      state: "offered fixes it; no_effect does not; not_recommended would harm",
      state_reason: "Required unless offered",
      title: "Name of the option",
      recommended: "At most one, an offered one",
      effort: "",
      risk: "",
      trade_offs: "What it costs",
      verify: { d: "How a person checks it", f: { text: "What a person sees when it worked", command: "Read-only command" } },
      finding_ids: "Findings that show why",
      read_refs: { d: "Files you read", f: { repo: "owner/name", path: "", ref_or_sha: "", lines: "" } },
      change: {
        d: "What to change",
        f: {
          repo: "",
          path: "",
          line: "First changed line",
          config_line: "The setting",
          diff: { schema: { type: "object", description: "A diff figure of at most 6 changed lines, from tellagen_build_figure" } },
        },
      },
      vendor: { d: "A third party's fix", f: { key: "", issue_title: "", issue_body: "No secret or customer data" } },
      hand_off: { d: "The team that gets it", f: { team_id: "" } },
      rollback: { d: "What to roll back to", f: { change_ref_id: "A last_good deploy or release in change_refs", runbook_ref: "Only from the pickup" } },
    },
  },
  tellagen_build_figure: {
    f: {
      placement: "step_figure: a causal step. timeline_block: a timeline event.",
      figure: {
        schema: {
          type: "object",
          description:
            "type and its fields: stats{items:[{label,value,caption,tone,points}]} compare{metric,unit,better,rows:[{label,before,after,limit}],threshold} trend{unit,points|prometheus|series,events,reduce,start,step_seconds,threshold} table{columns:[{label}],rows:[{cells}]} checks{items:[{label,state:pass|fail|pending|skipped,detail}]} changes{rows:[{label,from,to,note}]} range_overlap{unit,rows:[{label,from,to}]} histogram{edges,before,after|buckets} run_history{repo,runs:[{ref,result}]|github_runs} diff{path,ref,additions,deletions,patch} log_lines{query,datasource,streams|entries,matched}. Each may have a title. Only real values. Details: resource://tellagen/figure-guide",
          properties: {
            type: {
              type: "string",
              enum: ["stats", "compare", "trend", "table", "checks", "changes", "range_overlap", "histogram", "run_history", "diff", "log_lines"],
            },
          },
          required: ["type"],
        },
      },
      run_id: "The run, so only figure features its Tellagen takes are used",
      slot: "timeline_block: draw above the note",
      anchor: "timeline_block: heading it sits under",
      postmortem: "timeline_block: false keeps it out of the postmortem",
    },
  },
};
