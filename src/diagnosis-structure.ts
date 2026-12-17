/**
 * Diagnosis structure (diagnosis_structure_v1).
 *
 * A newer Tellagen backend accepts richer evidence refs (links, command,
 * datasource), a causal chain with finding ids and a figure per step, ruled
 * out / coverage / unknowns, and a trace step outcome. An older backend
 * decodes request bodies leniently and silently drops fields it does not know,
 * so the agent could not tell. The rule is therefore:
 *
 *   - the MCP always advertises the capability in `protocol_capabilities`
 *     (src/version.ts), and
 *   - it sends the new fields only for a run whose pickup / context response
 *     lists the capability in the top-level `server_capabilities`.
 *
 * Zod objects below are not strict, so every new field needs an explicit
 * entry or it is stripped before the request leaves.
 */
import { z } from "zod";
import type { TellagenClient } from "./client.js";
import {
  checksBlockSchema,
  diffBlockSchema,
  figureRuleIssues,
  histogramBlockSchema,
  isLogLinesBlock,
  logLinesBlockSchema,
  maxStepFigureBytes,
  MAX_STATS_ITEMS,
  MAX_STEP_FIGURE_BYTES,
  FIGURE_EXTRAS_CAPABILITY,
  FIGURE_LIMITS_CAPABILITY,
  FIGURE_SERIES_CAPABILITY,
  rangeOverlapBlockSchema,
  runHistoryBlockSchema,
  STAT_SPARKLINES_CAPABILITY,
  statsSparkSchema,
  thresholdStepsSchema,
  trendAnnotationsSchema,
  trendSeriesField,
  withoutDiffLineDetailInBlock,
  withoutFigureExtrasInBlock,
  withoutFigureLimitsInBlock,
  withoutFigureSeriesInBlock,
  withoutStatSparklinesInBlock,
} from "./figures.js";
import { trendPointCount } from "./trend-series.js";

import { ALERT_REPEAT_CAPABILITY, rememberRepeatLead, repeatLeadOf } from "./cause-lead.js";
import { knownRunWindow, rememberRunWindow, type RunWindow } from "./run-window.js";
import { rememberSourceBases } from "./source-bases.js";
import { RECORDED_STEPS_CAPABILITY } from "./trace-record.js";

export { RECORDED_STEPS_CAPABILITY };
export const DIAGNOSIS_STRUCTURE_CAPABILITY = "diagnosis_structure_v1";
/** change_refs on the result and the ci_run, deployment and release link kinds. */
export const DIAGNOSIS_CHANGES_CAPABILITY = "diagnosis_changes_v1";
/** The client reads a run's screenshots with tellagen_get_context_attachment. */
export const RUN_IMAGES_CAPABILITY = "run_images_v1";
/** The server takes unchanged lines and line numbers in a diff figure. */
export const DIFF_LINES_CAPABILITY = "diff_lines_v1";
/** The server takes a log_lines figure. */
export const LOG_LINES_CAPABILITY = "log_lines_v1";
export { FIGURE_EXTRAS_CAPABILITY, FIGURE_LIMITS_CAPABILITY, FIGURE_SERIES_CAPABILITY, STAT_SPARKLINES_CAPABILITY };
/**
 * result_summary.current_state ("Still happening?") and ruled_out[].still_possible.
 * A server and a client capability: the server keeps the two fields only for a
 * client that advertised it at pickup.
 */
export const PLAIN_STATUS_CAPABILITY = "plain_status_v1";
/** result_summary.answer and a figure on a recommended action. */
export const ACTION_ANSWER_CAPABILITY = "action_answer_v1";
/** result_summary.alert_verdict: the verdict on the alert behind the incident, and its proof checklist. */
export const ALERT_VERDICT_CAPABILITY = "alert_verdict_v1";
/**
 * The verdict belongs to a run of any incident, not only an alert, and may be
 * expected_behavior with an owner. The server lists it in a workspace where the
 * feature is on; the client advertises it at pickup.
 */
export const DIAGNOSIS_VERDICT_CAPABILITY = "diagnosis_verdict_v1";
/** result_summary.fix_options: the ways to fix it, as alternatives a person picks from. */
export const FIX_OPTIONS_CAPABILITY = "fix_options_v1";
/** context.code_locations at pickup: where the code of the ticket lives. */
export const CODE_LOCATIONS_CAPABILITY = "code_locations_v1";
/**
 * The capability of a Tellagen that takes additions to a finished run and the
 * reason, retryable and detail of a coverage entry (both ship together).
 */
export const RUN_AMENDMENTS_CAPABILITY = "run_amendments_v1";

/** A coverage entry may have the state not_needed. */
export const COVERAGE_NOT_NEEDED_CAPABILITY = "coverage_not_needed_v1";

/* ------------------------------------------------------------------ */
/* Capability negotiation                                             */
/* ------------------------------------------------------------------ */

const capabilityByClient = new WeakMap<TellagenClient, Map<string, ReadonlySet<string>>>();
/** What the latest pickup or context call told us. One client talks to one backend. */
const latestCapabilities = new WeakMap<TellagenClient, ReadonlySet<string>>();

function capabilityMap(client: TellagenClient): Map<string, ReadonlySet<string>> {
  let map = capabilityByClient.get(client);
  if (!map) {
    map = new Map();
    capabilityByClient.set(client, map);
  }
  return map;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Remembers the capabilities the backend that answered a pickup or context
 * call for `runId` advertises. A missing `server_capabilities` is a definite
 * "none": the backend predates the field.
 */
export function rememberServerCapabilities(
  client: TellagenClient,
  runId: string,
  response: unknown,
): void {
  if (!isRecord(response)) return;
  const list = response.server_capabilities;
  const advertised = new Set(
    Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [],
  );
  capabilityMap(client).set(runId, advertised);
  latestCapabilities.set(client, advertised);
  rememberRunWindow(client, runId, response);
  rememberRepeatLead(client, runId, response);
}

/**
 * Whether the backend accepts a capability for this run. Uses what pickup or
 * context told us in this process; otherwise reads the run context once (a
 * resumed run picked up by another process). A failed lookup counts as "not
 * supported" for this call and is retried on the next one.
 */
export async function supportsCapability(
  client: TellagenClient,
  runId: string,
  capability: string,
): Promise<boolean> {
  const map = capabilityMap(client);
  const known = map.get(runId);
  if (known !== undefined) return known.has(capability);
  try {
    const context = await client.get<unknown>(
      `/api/v1/investigations/${encodeURIComponent(runId)}/context`,
    );
    rememberServerCapabilities(client, runId, context);
    rememberSourceBases(client, runId, context);
    return map.get(runId)?.has(capability) ?? false;
  } catch {
    return false;
  }
}

/**
 * Whether the backend takes unchanged lines and line numbers in a diff figure.
 * With a run id it asks for that run. A tool that has no run id (the timeline
 * tools) goes by the latest pickup of this process; with no pickup yet the
 * answer is no, so an older backend never gets fields it would reject.
 */
export async function supportsDiffLines(
  client: TellagenClient,
  runId?: string,
): Promise<boolean> {
  if (runId !== undefined) return supportsCapability(client, runId, DIFF_LINES_CAPABILITY);
  return latestCapabilities.get(client)?.has(DIFF_LINES_CAPABILITY) ?? false;
}

/**
 * Whether the backend takes a stats title, more than four stats and
 * runs_not_shown. Decided like supportsDiffLines.
 */
export async function supportsFigureExtras(
  client: TellagenClient,
  runId?: string,
): Promise<boolean> {
  if (runId !== undefined) return supportsCapability(client, runId, FIGURE_EXTRAS_CAPABILITY);
  return latestCapabilities.get(client)?.has(FIGURE_EXTRAS_CAPABILITY) ?? false;
}

/** Whether the backend takes a `spark` on a stats item. Decided like supportsDiffLines. */
export async function supportsStatSparklines(client: TellagenClient, runId?: string): Promise<boolean> {
  if (runId !== undefined) return supportsCapability(client, runId, STAT_SPARKLINES_CAPABILITY);
  return latestCapabilities.get(client)?.has(STAT_SPARKLINES_CAPABILITY) ?? false;
}

/**
 * Whether the backend takes several named series, threshold steps, annotations
 * and a Grafana unit id on a trend. Decided like supportsDiffLines.
 */
export async function supportsFigureSeries(client: TellagenClient, runId?: string): Promise<boolean> {
  if (runId !== undefined) return supportsCapability(client, runId, FIGURE_SERIES_CAPABILITY);
  return latestCapabilities.get(client)?.has(FIGURE_SERIES_CAPABILITY) ?? false;
}

/** Whether the backend takes result_summary.current_state and ruled_out[].still_possible. */
export async function supportsPlainStatus(client: TellagenClient, runId: string): Promise<boolean> {
  return supportsCapability(client, runId, PLAIN_STATUS_CAPABILITY);
}

/** Whether the backend takes a `limit` on a compare row. Decided like supportsDiffLines. */
export async function supportsFigureLimits(client: TellagenClient, runId?: string): Promise<boolean> {
  if (runId !== undefined) return supportsCapability(client, runId, FIGURE_LIMITS_CAPABILITY);
  return latestCapabilities.get(client)?.has(FIGURE_LIMITS_CAPABILITY) ?? false;
}

/** Whether the backend takes result_summary.answer and a figure on a recommended action. */
export async function supportsActionAnswer(client: TellagenClient, runId: string): Promise<boolean> {
  return supportsCapability(client, runId, ACTION_ANSWER_CAPABILITY);
}

/**
 * Whether the backend takes result_summary.alert_verdict: for a run on an
 * alert (alert_verdict_v1) or for a run of any incident (diagnosis_verdict_v1).
 */
export async function supportsAlertVerdict(client: TellagenClient, runId: string): Promise<boolean> {
  return (
    (await supportsCapability(client, runId, ALERT_VERDICT_CAPABILITY)) ||
    (await supportsCapability(client, runId, DIAGNOSIS_VERDICT_CAPABILITY))
  );
}

/** Whether the backend takes a verdict on any run, the verdict expected_behavior and an owner. */
export async function supportsDiagnosisVerdict(client: TellagenClient, runId: string): Promise<boolean> {
  return supportsCapability(client, runId, DIAGNOSIS_VERDICT_CAPABILITY);
}

/** Whether the backend takes result_summary.fix_options. */
export async function supportsFixOptions(client: TellagenClient, runId: string): Promise<boolean> {
  return supportsCapability(client, runId, FIX_OPTIONS_CAPABILITY);
}

/** Whether the backend takes additions to a finished run and coverage reasons. */
export async function supportsRunAmendments(client: TellagenClient, runId: string): Promise<boolean> {
  return supportsCapability(client, runId, RUN_AMENDMENTS_CAPABILITY);
}

/** Whether the backend takes the coverage state not_needed. */
export async function supportsCoverageNotNeeded(client: TellagenClient, runId: string): Promise<boolean> {
  return supportsCapability(client, runId, COVERAGE_NOT_NEEDED_CAPABILITY);
}

/**
 * Whether the backend takes a log_lines figure. Decided like supportsDiffLines:
 * with a run id it asks for that run, otherwise the latest pickup of this
 * process decides, and with no pickup yet the answer is no.
 */
export async function supportsLogLines(client: TellagenClient, runId?: string): Promise<boolean> {
  if (runId !== undefined) return supportsCapability(client, runId, LOG_LINES_CAPABILITY);
  return latestCapabilities.get(client)?.has(LOG_LINES_CAPABILITY) ?? false;
}

/**
 * The time window of the run, from its pickup or its context. A run this
 * process did not pick up is read once through the context. Undefined for a
 * run with no window (an older Tellagen, a run made before windows) and when
 * the lookup fails.
 */
export async function runWindowOf(client: TellagenClient, runId: string | undefined): Promise<RunWindow | undefined> {
  if (runId === undefined) return undefined;
  await supportsCapability(client, runId, "investigation_window_v1");
  return knownRunWindow(client, runId);
}

/** The capability a Tellagen can list to say that it answers a completion dry run. */
export const COMPLETION_REPAIRS_CAPABILITY = "completion_repairs_v1";

/**
 * Whether the backend answers a completion with `dry_run: true` and a list of
 * repairs. An older backend would drop the unknown field and complete the run,
 * so a dry run is sent only when the pickup listed `completion_repairs_v1`.
 */
export function supportsCompletionRepairs(client: TellagenClient, runId: string): boolean {
  return knownCapability(client, runId, COMPLETION_REPAIRS_CAPABILITY);
}

/**
 * Whether the pickup of this run, in this process, listed a capability. It
 * never asks Tellagen: a run this process did not pick up counts as "not
 * known", which is the safe answer for the callers that use it.
 */
export function knownCapability(client: TellagenClient, runId: string, capability: string): boolean {
  return capabilityMap(client).get(runId)?.has(capability) ?? false;
}

/** Whether the backend accepts the diagnosis structure for this run. */
export async function supportsDiagnosisStructure(
  client: TellagenClient,
  runId: string,
): Promise<boolean> {
  return supportsCapability(client, runId, DIAGNOSIS_STRUCTURE_CAPABILITY);
}

/** Whether the backend accepts change_refs and the change link kinds for this run. */
export async function supportsDiagnosisChanges(
  client: TellagenClient,
  runId: string,
): Promise<boolean> {
  return supportsCapability(client, runId, DIAGNOSIS_CHANGES_CAPABILITY);
}

/* ------------------------------------------------------------------ */
/* Evidence ref additions                                             */
/* ------------------------------------------------------------------ */

/** Link kinds a backend without diagnosis_changes_v1 does not know. */
export const CHANGE_LINK_KINDS = ["ci_run", "deployment", "release"] as const;

export const EVIDENCE_LINK_KINDS = [
  "explore",
  "panel",
  "diff",
  "commit",
  "pr",
  "logs",
  "trace",
  ...CHANGE_LINK_KINDS,
] as const;

export const evidenceLinkSchema = z.object({
  kind: z
    .enum(EVIDENCE_LINK_KINDS)
    .describe(
      "What the link opens: explore, panel, diff, commit, pr, logs, trace, ci_run (a CI run or job page), deployment or release",
    ),
  label: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .describe("Short text for the link, up to 60 characters"),
  url: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .refine(
      (value) => {
        try {
          const protocol = new URL(value).protocol;
          return protocol === "http:" || protocol === "https:";
        } catch {
          return false;
        }
      },
      { message: "must be an http or https address" },
    )
    .describe("http or https address, without credentials"),
});

export const evidenceLinksSchema = z
  .array(evidenceLinkSchema)
  .max(4)
  .describe(
    "Clickable sources for this evidence, at most 4. Build Grafana and GitHub links with tellagen_build_source_link and copy its links[] here unchanged. Leave it out when you have no real address.",
  );

/** Fields added to every evidence ref by diagnosis_structure_v1. */
export const evidenceRefStructureShape = {
  links: evidenceLinksSchema.optional(),
  command: z
    .string()
    .max(1000)
    .optional()
    .describe(
      "A copyable, read-only command that reproduces this evidence (for example a kubectl get or logs command), up to 1000 characters. Use it for Kubernetes and other local sources that have no browser link. Never include credentials; Tellagen redacts them and drops a longer command.",
    ),
  datasource: z
    .string()
    .max(120)
    .optional()
    .describe(
      "Name of the data source the evidence came from (for example the Grafana data source name or uid)",
    ),
};

const EVIDENCE_REF_STRUCTURE_FIELDS = ["links", "command", "datasource"] as const;

/* ------------------------------------------------------------------ */
/* Step figure: one timeline block of a figure type                  */
/* ------------------------------------------------------------------ */

const control = /[\u0000-\u001f\u007f]/;

function line(min: number, max: number) {
  return z
    .string()
    .trim()
    .min(min)
    .max(max)
    .refine((value) => !control.test(value), {
      message: "must be one line without control characters",
    });
}

const blockNumber = z.number().finite().min(-1e12).max(1e12);

const positiveBlockNumber = z.number().finite().gt(0).max(1e12);

const blockCommon = {
  slot: z.literal("summary").optional(),
  anchor: line(0, 80).optional(),
  postmortem: z.boolean().optional(),
};

const blockThreshold = z
  .object({ value: blockNumber, label: line(0, 80).optional() })
  .strict();

const statsFigure = z
  .object({
    type: z.literal("stats"),
    ...blockCommon,
    // A title and more than four items need figure_extras_v1, and a spark needs
    // stat_sparklines_v1: the tool leaves them out for a Tellagen that lists neither.
    title: line(0, 80).optional(),
    items: z
      .array(
        z
          .object({
            label: line(1, 48),
            value: line(1, 32),
            caption: line(0, 64).optional(),
            tone: z.enum(["good", "warn", "bad", "neutral"]).optional(),
            spark: statsSparkSchema.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(MAX_STATS_ITEMS),
  })
  .strict();

const compareFigure = z
  .object({
    type: z.literal("compare"),
    ...blockCommon,
    title: line(0, 80).optional(),
    metric: line(0, 32).optional(),
    unit: line(0, 12).optional(),
    better: z.enum(["lower", "higher"]).optional(),
    delta: z.enum(["rel", "abs"]).optional(),
    max: positiveBlockNumber.optional(),
    threshold: blockThreshold.optional(),
    rows: z
      .array(
        z
          .object({
            label: line(1, 80),
            mono: z.boolean().optional(),
            before: blockNumber.optional(),
            after: blockNumber,
            limit: blockNumber.optional(),
            details: z
              .array(
                z
                  .object({
                    label: line(1, 32),
                    before: line(1, 32),
                    after: line(1, 32),
                  })
                  .strict(),
              )
              .max(3)
              .optional(),
          })
          .strict()
          .refine((row) => row.before !== undefined || row.limit !== undefined, {
            message: "send before, or a limit to measure after against",
          }),
      )
      .min(1)
      .max(8),
  })
  .strict();

const trendFigure = z
  .object({
    type: z.literal("trend"),
    ...blockCommon,
    title: line(0, 80).optional(),
    unit: line(0, 12).optional(),
    series: trendSeriesField,
    thresholds: thresholdStepsSchema.optional(),
    annotations: trendAnnotationsSchema.optional(),
    start: z.string().datetime({ offset: true }).optional(),
    step_seconds: z.number().int().min(1).max(86400).optional(),
    max: positiveBlockNumber.optional(),
    threshold: blockThreshold.optional(),
    marks: z
      .array(
        z
          .object({ i: z.number().int().min(0), label: line(1, 48) })
          .strict(),
      )
      .max(3)
      .optional(),
    source: z
      .object({
        kind: line(0, 80).optional(),
        datasource: line(0, 80).optional(),
        // Only source.query may hold line breaks.
        query: z.string().max(2000).optional(),
        from: line(0, 80).optional(),
        to: line(0, 80).optional(),
        step: line(0, 80).optional(),
        artifact_id: line(0, 80).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** Same size cap as the backend: canonical block JSON, 16 KB. */
export const MAX_FIGURE_BYTES = MAX_STEP_FIGURE_BYTES;

/** Figure types the tool listing shows by type only; they are checked in full below. */
const LISTED_BY_TYPE = ["checks", "range_overlap", "histogram", "run_history", "diff", "log_lines"] as const;

const fullListedByType = z.discriminatedUnion("type", [
  checksBlockSchema.extend(blockCommon),
  rangeOverlapBlockSchema.extend(blockCommon),
  histogramBlockSchema.extend(blockCommon),
  runHistoryBlockSchema.extend(blockCommon),
  diffBlockSchema.extend(blockCommon),
  logLinesBlockSchema.extend(blockCommon),
]);

export const stepFigureSchema = z
  .discriminatedUnion("type", [
    statsFigure,
    compareFigure,
    trendFigure,
    // The listing stays small: these carry only their type there, and the
    // refinement below checks every field before the request leaves.
    z
      .object({ type: z.enum(LISTED_BY_TYPE) })
      .passthrough()
      .describe("checks, range_overlap, histogram, run_history, diff or log_lines: build it with tellagen_build_figure"),
  ])
  .superRefine((figure, ctx) => {
    if ((LISTED_BY_TYPE as readonly string[]).includes(figure.type)) {
      const full = fullListedByType.safeParse(figure);
      if (!full.success) {
        for (const issue of full.error.issues) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: issue.path, message: issue.message });
        }
        return;
      }
    }
    if (figure.slot !== undefined && figure.anchor !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["anchor"],
        message: "send slot or anchor, not both",
      });
    }
    if (figure.type === "trend") {
      if ((figure.start === undefined) !== (figure.step_seconds === undefined)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [figure.start === undefined ? "start" : "step_seconds"],
          message: "send start and step_seconds together",
        });
      }
      const points = trendPointCount(figure);
      figure.marks?.forEach((mark, index) => {
        if (mark.i >= points) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["marks", index, "i"],
            message: `must be a point index from 0 to ${points - 1}`,
          });
        }
      });
    }
    for (const issue of figureRuleIssues(figure)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: issue.path, message: issue.message });
    }
    const bytes = new TextEncoder().encode(JSON.stringify(figure)).length;
    const limit = maxStepFigureBytes(figure.type, figure);
    if (bytes > limit) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `figure is ${bytes} bytes; the limit is ${limit}. Reduce a trend to at most 500 points, or send fewer runs or rows`,
      });
    }
  })
  .describe(
    "ONE timeline block object that shows the step's key numbers, validated like a timeline event block. compare = a before and after with an optional threshold; trend = a series over time (give source with the query that produced it; up to 8 named series, threshold steps and annotations with figure_series_v1); stats = 2 to 4 key numbers; checks = pass or fail per check; range_overlap = two to four ranges that meet; histogram = bucket counts before and after; run_history = CI or deploy runs oldest first with the regression and fix marks; diff = up to 12 changed lines of the change; log_lines = the log lines that prove a claim, or the proof that there are none (needs log_lines_v1). Build it with tellagen_build_figure (placement step_figure). Never invent a number: every value must come from a tool result.",
  );

/* ------------------------------------------------------------------ */
/* Result summary additions                                           */
/* ------------------------------------------------------------------ */

const findingIdsSchema = z
  .array(z.number().int().positive())
  .max(12)
  .describe(
    "Numeric ids of this run's findings that prove it, as returned by tellagen_post_finding (up to 12)",
  );

export const stepStructureShape = {
  finding_ids: findingIdsSchema.optional(),
  figure: stepFigureSchema.optional(),
  links: evidenceLinksSchema.optional(),
};

export const ruledOutSchema = z.object({
  id: line(0, 64).optional(),
  label: line(1, 200).describe("The cause that was ruled out, in a few words"),
  explanation: z
    .string()
    .max(600)
    .optional()
    .describe("Why the evidence rules it out"),
  finding_ids: findingIdsSchema.optional(),
  links: evidenceLinksSchema.optional(),
  confidence_percent: z.number().int().min(0).max(100).optional(),
  still_possible: z
    .string()
    .max(300)
    .optional()
    .describe(
      "Only when the proof leaves a narrower case open: one sentence of 20 words or fewer that says what this entry does not exclude, for example one failure inside a window the query cannot see. Do not repeat the explanation. Only when this Tellagen lists plain_status_v1.",
    ),
});

export const CURRENT_STATES = ["ongoing", "stopped", "unknown"] as const;

/** The answer to "Still happening?" (plain_status_v1). */
export const currentStateSchema = z
  .object({
    state: z
      .enum(CURRENT_STATES)
      .describe(
        "ongoing or stopped only when a query of this run shows the value now or at the end of the run window. unknown when no query shows it: never guess.",
      ),
    text: z
      .string()
      .min(1)
      .max(300)
      .describe("One or two short sentences, 20 words or fewer in all: where it is still visible and whether users are affected."),
  })
  .describe(
    "Whether the problem is still happening. Send it when the incident is a problem to follow, and leave it out for a question about a past event. Only when this Tellagen lists plain_status_v1.",
  );

export const REPEAT_CHECK_HOLDS = ["yes", "no", "unsure"] as const;

/** Whether the earlier cause of a known alert still holds (alert_repeat_v1). */
export const repeatCheckSchema = z
  .object({
    holds: z
      .enum(REPEAT_CHECK_HOLDS)
      .describe(
        "yes only when a finding of this run shows the earlier cause again for what changed; no when the earlier cause does not explain what changed; unsure when the run could not tell.",
      ),
    checked: z
      .string()
      .min(1)
      .max(300)
      .describe("One plain sentence of 20 words or fewer: what this run checked of the thing that changed."),
  })
  .describe(
    "Only for a run whose pickup has a hint of kind alert_repeat and lists alert_repeat_v1: does the earlier answer of the same alert still hold. This MCP fills run_id from the hint.",
  );

export const COVERAGE_REASONS = ["wrong_account", "not_connected", "auth_expired", "error", "no_source"] as const;

export const coverageEntrySchema = z.object({
  id: line(0, 64).optional(),
  source: line(1, 80).describe("The data source, for example Grafana, GitHub or Kubernetes"),
  state: z
    .enum(["checked", "gap", "not_configured", "not_needed"])
    .describe(
      "checked = read and used; gap = configured but could not be read or satisfied; not_configured = no such source in this workspace; not_needed = skipped on purpose, with the reason in summary (only when the server lists coverage_not_needed_v1; never send checked for a source nobody read)",
    ),
  summary: z.string().max(600).optional().describe("One line, at most 20 words. Required for not_needed: why the source was skipped."),
  reason: z
    .enum(COVERAGE_REASONS)
    .optional()
    .describe(
      "Only on gap or not_configured: why the source was not read. wrong_account = the connector reads another account or workspace; not_connected = no connector is set up in this client; auth_expired = the sign-in ran out; error = the read failed; no_source = the source does not exist for this incident. Only when the server lists run_amendments_v1.",
    ),
  retryable: z
    .boolean()
    .optional()
    .describe("Only with a reason: whether reading the source again can help. True by default, false for no_source."),
  detail: z
    .string()
    .max(200)
    .optional()
    .describe("Only with a reason: one sentence, at most 200 characters, that says what went wrong. No secret, address or user name."),
  links: evidenceLinksSchema.optional(),
  step_ids: z
    .array(z.string().min(1).max(64))
    .max(12)
    .optional()
    .describe("Ids of the causal_paths steps this source proved"),
  integration_id: z.string().max(64).optional(),
  finding_ids: findingIdsSchema.optional(),
});

export const unknownSchema = z.object({
  id: line(0, 64).optional(),
  label: line(1, 200).describe("What could not be established"),
  why: z.string().max(600).optional().describe("Why it is unknown"),
  finding_ids: findingIdsSchema.optional(),
});

/* ------------------------------------------------------------------ */
/* Change refs (diagnosis_changes_v1)                                 */
/* ------------------------------------------------------------------ */

export const CHANGE_ROLES = [
  "regression_source",
  "fix",
  "rollback",
  "last_good",
  "first_bad",
  "verified_by",
  "context",
] as const;

export const CHANGE_KINDS = [
  "commit",
  "pull_request",
  "deployment",
  "release",
  "ci_run",
  "config_change",
] as const;

export const CHANGE_RESULTS = ["success", "failure", "cancelled", "skipped", "pending", "unknown"] as const;

export const CHANGE_STATES = ["open", "merged", "closed", "reverted", "deployed", "rolled_back"] as const;

/** The backend keeps at most this many change refs. */
export const MAX_CHANGE_REFS = 6;

export const changeRefSchema = z
  .object({
    id: line(0, 64).optional().describe("Your id for the change; Tellagen derives change-N when it is missing or used twice"),
    role: z
      .enum(CHANGE_ROLES)
      .describe(
        "regression_source = the commit or pull request that introduced the failure; first_bad = the first failed run or deploy; last_good = the last good one before it; fix = the change that fixed it; rollback = a rollback that removed the change; verified_by = a run after the fix, with its result; context = a related change that is not the cause",
      ),
    kind: z.enum(CHANGE_KINDS).describe("commit, pull_request, deployment, release, ci_run or config_change"),
    title: line(0, 200).optional().describe("One line: the commit subject, pull request title or run name"),
    repo: z
      .string()
      .trim()
      .max(200)
      .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "must be owner/name")
      .optional()
      .describe("GitHub repository as owner/name; with ref or sha Tellagen builds the link"),
    ref: line(0, 120)
      .optional()
      .describe("The pull request number, release tag, CI run id, branch or deployment id"),
    sha: z
      .string()
      .trim()
      .regex(/^[0-9a-fA-F]{7,64}$/, "must be 7 to 64 hex characters")
      .optional()
      .describe("The commit sha"),
    occurred_at: z
      .string()
      .datetime({ offset: true })
      .optional()
      .describe("When it merged, deployed or ran (RFC 3339)"),
    author: line(0, 120).optional(),
    result: z
      .enum(CHANGE_RESULTS)
      .optional()
      .describe("How a CI run or deployment ended. A fact; a green run never confirms the cause by itself."),
    state: z.enum(CHANGE_STATES).optional(),
    verification: z.enum(["confirmed", "likely", "unknown"]).optional(),
    confidence_percent: z.number().int().min(0).max(100).optional(),
    step_ids: z
      .array(z.string().min(1).max(64))
      .max(12)
      .optional()
      .describe("Ids of the causal_paths steps this change belongs to"),
    finding_ids: findingIdsSchema.optional(),
    links: evidenceLinksSchema.optional(),
  })
  .refine(
    (change) =>
      Boolean(change.ref?.trim() || change.sha?.trim() || change.title?.trim() || change.links?.length),
    { message: "a change ref needs ref, sha, title or links" },
  );

export const resultChangeShape = {
  change_refs: z
    .array(changeRefSchema)
    .max(MAX_CHANGE_REFS)
    .optional()
    .describe(
      "The changes tied to the incident, at most 6: the regression_source that introduced it, first_bad and last_good runs or deploys, the fix, and one verified_by ci_run per run after the fix with its result. Give each a link (tellagen_build_source_link) or repo with ref or sha, and finding_ids or step_ids. Needs diagnosis_changes_v1.",
    ),
};

export const ALERT_VERDICTS = ["real_problem", "already_handled", "false_alarm", "expected_behavior", "not_sure"] as const;
export const VERDICT_OWNERS = ["ours", "third_party"] as const;
export const ALERT_VERDICT_REASONS = [
  "customer_impact",
  "internal_only",
  "known_incident",
  "declared_window",
  "rule_wrong",
  "data_wrong",
  "rule_needs_tuning",
  "works_as_designed",
  "third_party_behavior",
] as const;
export const ALERT_PROOF_IDS = [
  "alert_value_read",
  "rule_read",
  "value_rebuilt",
  "flaw_removed",
  "baseline",
  "onset",
  "onset_change",
  "impact_checked",
  "customer_signal",
] as const;

/**
 * The verdict on the alert behind the incident (alert_verdict_v1). The server
 * checks it and may show Not sure instead; the fields it sets itself are not
 * part of this schema.
 */
export const alertVerdictSchema = z
  .object({
    verdict: z
      .enum(ALERT_VERDICTS)
      .describe(
        "real_problem, already_handled, false_alarm, expected_behavior or not_sure. Send not_sure when you cannot tell. expected_behavior says nothing is broken: the system does what it was built to do, or a third party does (needs diagnosis_verdict_v1).",
      ),
    reason: z
      .enum(ALERT_VERDICT_REASONS)
      .optional()
      .describe(
        "One reason that fits the verdict: customer_impact or internal_only (real_problem); known_incident or declared_window (already_handled); rule_wrong, data_wrong or rule_needs_tuning (false_alarm); works_as_designed or third_party_behavior (expected_behavior). Leave it out for not_sure.",
      ),
    owner: z
      .enum(VERDICT_OWNERS)
      .optional()
      .describe("Whose behavior or fix it is: ours or third_party. On any verdict. Needs diagnosis_verdict_v1."),
    onset: z
      .object({
        state: z.enum(["new", "standing", "cleared"]),
        since: z
          .string()
          .max(40)
          .refine((v) => !Number.isNaN(Date.parse(v)) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v), "RFC 3339 time, such as 2026-11-14T09:00:00Z")
          .describe("RFC 3339 time of that state"),
      })
      .optional(),
    would_change_mind: z
      .object({
        text: z.string().min(1).max(200).describe('One observable thing that would change the verdict, for example "Checkout 5xx above 0.5%."'),
        check: z
          .object({
            command_id: z.string().min(1).max(64),
            op: z.enum(["above", "below"]),
            value: z.number(),
            unit: z.string().max(16).optional(),
          })
          .optional(),
      })
      .optional()
      .describe("Required for false_alarm and already_handled"),
    proof: z
      .array(
        z.object({
          id: z.enum(ALERT_PROOF_IDS),
          done: z.boolean(),
          finding_ids: z.array(z.number().int().positive()).max(12).optional(),
        }),
      )
      .max(9)
      .optional()
      .describe("The checklist. An item counts only when done is true and finding_ids names a finding of this run that shows it."),
    incident_id: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/, "an incident id such as INC-123")
      .optional().describe("For already_handled with known_incident: the open incident that handles the alert, such as INC-123"),
    finding_ids: z
      .array(z.number().int().positive())
      .max(12)
      .optional()
      .describe("For already_handled with declared_window: the findings that show the declared window"),
  })
  .describe(
    "The verdict of the diagnosis, with its proof. Sent when this Tellagen lists diagnosis_verdict_v1 (a run of any incident) or alert_verdict_v1 (a run on an alert). Judge the alert first when there is one; the server shows Not sure instead of a claim without proof, and holds a verdict that says nothing is broken until the evidence is there.",
  );

export const resultStructureShape = {
  ruled_out: z
    .array(ruledOutSchema)
    .max(5)
    .optional()
    .describe(
      "Causes the run checked and ruled out, at most 5. One entry per negative finding that matters.",
    ),
  coverage: z
    .array(coverageEntrySchema)
    .max(8)
    .optional()
    .describe(
      "One entry per data source the run used or could not use, at most 8. Use state gap for a source that could not be read.",
    ),
  unknowns: z
    .array(unknownSchema)
    .max(5)
    .optional()
    .describe("What the run could not establish, at most 5"),
};

/* ------------------------------------------------------------------ */
/* Trace step additions                                               */
/* ------------------------------------------------------------------ */

export const TRACE_OUTCOMES = [
  "supports",
  "rules_out",
  "nothing_notable",
  "inconclusive",
  "unavailable",
] as const;

export const traceStructureShape = {
  outcome: z
    .enum(TRACE_OUTCOMES)
    .optional()
    .describe(
      "What this finished check did to the cause it tested: supports, rules_out, nothing_notable, inconclusive, or unavailable (the source could not be read). Send it with status done or error.",
    ),
  cause_key: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "Your short key for the cause this check belongs to (for example deploy-4412); reuse it on every check of that cause",
    ),
};

/* ------------------------------------------------------------------ */
/* Gating: drop the new fields for a backend that does not know them  */
/* ------------------------------------------------------------------ */

type Json = Record<string, unknown>;

function stripEvidenceRefs(
  refs: unknown,
  path: string,
  removed: string[],
): unknown {
  if (!Array.isArray(refs)) return refs;
  return refs.map((ref, index) => {
    if (!isRecord(ref)) return ref;
    const next: Json = { ...ref };
    for (const field of EVIDENCE_REF_STRUCTURE_FIELDS) {
      if (field in next) {
        delete next[field];
        removed.push(`${path}[${index}].${field}`);
      }
    }
    return next;
  });
}

/** An evidence ref list without links, command and datasource. */
export function stripFindingEvidenceStructure(refs: unknown): {
  refs: unknown;
  removed: string[];
} {
  const removed: string[] = [];
  return { refs: stripEvidenceRefs(refs, "evidence_refs", removed), removed };
}

/** A result summary without any diagnosis_structure_v1 field. */
export function stripResultStructure(summary: unknown): {
  summary: unknown;
  removed: string[];
} {
  const removed: string[] = [];
  if (!isRecord(summary)) return { summary, removed };
  const next: Json = { ...summary };

  if (Array.isArray(next.causal_paths)) {
    next.causal_paths = next.causal_paths.map((path, pathIndex) => {
      if (!isRecord(path) || !Array.isArray(path.steps)) return path;
      return {
        ...path,
        steps: path.steps.map((step, stepIndex) => {
          if (!isRecord(step)) return step;
          const at = `causal_paths[${pathIndex}].steps[${stepIndex}]`;
          const copy: Json = { ...step };
          for (const field of ["finding_ids", "figure", "links"]) {
            if (field in copy) {
              delete copy[field];
              removed.push(`${at}.${field}`);
            }
          }
          if ("evidence_refs" in copy) {
            copy.evidence_refs = stripEvidenceRefs(
              copy.evidence_refs,
              `${at}.evidence_refs`,
              removed,
            );
          }
          return copy;
        }),
      };
    });
  }
  if (Array.isArray(next.recommended_actions)) {
    next.recommended_actions = next.recommended_actions.map((action, index) => {
      if (!isRecord(action) || !("evidence_refs" in action)) return action;
      return {
        ...action,
        evidence_refs: stripEvidenceRefs(
          action.evidence_refs,
          `recommended_actions[${index}].evidence_refs`,
          removed,
        ),
      };
    });
  }
  if (
    isRecord(next.question_verification) &&
    "evidence_refs" in next.question_verification
  ) {
    next.question_verification = {
      ...next.question_verification,
      evidence_refs: stripEvidenceRefs(
        next.question_verification.evidence_refs,
        "question_verification.evidence_refs",
        removed,
      ),
    };
  }
  for (const field of ["ruled_out", "coverage", "unknowns"]) {
    if (field in next) {
      delete next[field];
      removed.push(field);
    }
  }
  return { summary: next, removed };
}

/** The trace body without outcome and cause_key. */
export function stripTraceStructure(body: Json): {
  body: Json;
  removed: string[];
} {
  const next: Json = { ...body };
  const removed: string[] = [];
  for (const field of ["outcome", "cause_key"]) {
    if (field in next) {
      delete next[field];
      removed.push(field);
    }
  }
  return { body: next, removed };
}

const CHANGE_LINK_KIND_SET: ReadonlySet<string> = new Set(CHANGE_LINK_KINDS);

/** A copy of value without links of the change kinds, at any depth. */
function dropChangeLinks(value: unknown, path: string, removed: string[]): unknown {
  if (Array.isArray(value)) {
    return value.map((item, index) => dropChangeLinks(item, `${path}[${index}]`, removed));
  }
  if (!isRecord(value)) return value;
  const next: Json = {};
  for (const [key, child] of Object.entries(value)) {
    const at = path ? `${path}.${key}` : key;
    if (key === "links" && Array.isArray(child)) {
      next[key] = child.filter((link, index) => {
        if (isRecord(link) && typeof link.kind === "string" && CHANGE_LINK_KIND_SET.has(link.kind)) {
          removed.push(`${at}[${index}]`);
          return false;
        }
        return true;
      });
      continue;
    }
    next[key] = dropChangeLinks(child, at, removed);
  }
  return next;
}

/** A result summary without change_refs and without ci_run, deployment and release links. */
export function stripResultChanges(summary: unknown): {
  summary: unknown;
  removed: string[];
} {
  const removed: string[] = [];
  if (!isRecord(summary)) return { summary, removed };
  const rest: Json = { ...summary };
  if ("change_refs" in rest) {
    delete rest.change_refs;
    removed.push("change_refs");
  }
  return { summary: dropChangeLinks(rest, "", removed), removed };
}

/** Evidence refs without ci_run, deployment and release links. */
export function stripFindingChangeLinks(refs: unknown): {
  refs: unknown;
  removed: string[];
} {
  const removed: string[] = [];
  return { refs: dropChangeLinks(refs, "evidence_refs", removed), removed };
}

/**
 * A result summary whose diff figures carry no unchanged lines and no line
 * numbers. `removed` names each figure that was changed.
 */
export function stripResultDiffLines(summary: unknown): {
  summary: unknown;
  removed: string[];
} {
  const removed: string[] = [];
  if (!isRecord(summary) || !Array.isArray(summary.causal_paths)) return { summary, removed };
  const causalPaths = summary.causal_paths.map((path, pathIndex) => {
    if (!isRecord(path) || !Array.isArray(path.steps)) return path;
    const steps = path.steps.map((step, stepIndex) => {
      if (!isRecord(step) || !("figure" in step)) return step;
      const result = withoutDiffLineDetailInBlock(step.figure);
      if (!result.stripped) return step;
      removed.push(`causal_paths[${pathIndex}].steps[${stepIndex}].figure`);
      return { ...step, figure: result.block };
    });
    return { ...path, steps };
  });
  return removed.length > 0 ? { summary: { ...summary, causal_paths: causalPaths }, removed } : { summary, removed };
}

/**
 * A result summary whose stats and run_history figures carry none of the
 * figure extras. `removed` names each figure that was changed.
 */
export function stripResultFigureExtras(summary: unknown): {
  summary: unknown;
  removed: string[];
} {
  const removed: string[] = [];
  if (!isRecord(summary) || !Array.isArray(summary.causal_paths)) return { summary, removed };
  const causalPaths = summary.causal_paths.map((path, pathIndex) => {
    if (!isRecord(path) || !Array.isArray(path.steps)) return path;
    const steps = path.steps.map((step, stepIndex) => {
      if (!isRecord(step) || !("figure" in step)) return step;
      const result = withoutFigureExtrasInBlock(step.figure);
      if (result.what.length === 0) return step;
      removed.push(`causal_paths[${pathIndex}].steps[${stepIndex}].figure`);
      return { ...step, figure: result.block };
    });
    return { ...path, steps };
  });
  return removed.length > 0 ? { summary: { ...summary, causal_paths: causalPaths }, removed } : { summary, removed };
}

/**
 * A result summary whose trend figures carry one unnamed series, a threshold
 * line instead of threshold steps, marks instead of annotations and the unit
 * as text: a backend without figure_series_v1 rejects the newer shape and
 * drops the whole figure. `removed` names each figure that was changed.
 */
export function stripResultFigureSeries(summary: unknown): {
  summary: unknown;
  removed: string[];
} {
  const removed: string[] = [];
  if (!isRecord(summary) || !Array.isArray(summary.causal_paths)) return { summary, removed };
  const causalPaths = summary.causal_paths.map((path, pathIndex) => {
    if (!isRecord(path) || !Array.isArray(path.steps)) return path;
    const steps = path.steps.map((step, stepIndex) => {
      if (!isRecord(step) || !("figure" in step)) return step;
      const result = withoutFigureSeriesInBlock(step.figure);
      if (result.what.length === 0) return step;
      removed.push(`causal_paths[${pathIndex}].steps[${stepIndex}].figure`);
      return { ...step, figure: result.block };
    });
    return { ...path, steps };
  });
  return removed.length > 0 ? { summary: { ...summary, causal_paths: causalPaths }, removed } : { summary, removed };
}

/**
 * A result summary whose stats figures carry no sparkline: a backend without
 * stat_sparklines_v1 rejects the field and drops the whole figure. `removed`
 * names each figure that was changed.
 */
export function stripResultStatSparklines(summary: unknown): {
  summary: unknown;
  removed: string[];
} {
  const removed: string[] = [];
  if (!isRecord(summary) || !Array.isArray(summary.causal_paths)) return { summary, removed };
  const causalPaths = summary.causal_paths.map((path, pathIndex) => {
    if (!isRecord(path) || !Array.isArray(path.steps)) return path;
    const steps = path.steps.map((step, stepIndex) => {
      if (!isRecord(step) || !("figure" in step)) return step;
      const result = withoutStatSparklinesInBlock(step.figure);
      if (result.what.length === 0) return step;
      removed.push(`causal_paths[${pathIndex}].steps[${stepIndex}].figure`);
      return { ...step, figure: result.block };
    });
    return { ...path, steps };
  });
  return removed.length > 0 ? { summary: { ...summary, causal_paths: causalPaths }, removed } : { summary, removed };
}

/**
 * A result summary without current_state and without still_possible on its
 * ruled-out entries, for a backend that does not list plain_status_v1: a strict
 * older Tellagen refuses a field it does not know.
 */
export function stripResultPlainStatus(summary: unknown): { summary: unknown; removed: string[] } {
  const removed: string[] = [];
  if (!isRecord(summary)) return { summary, removed };
  const next: Record<string, unknown> = { ...summary };
  if ("current_state" in next) {
    delete next.current_state;
    removed.push("current_state");
  }
  if (Array.isArray(next.ruled_out)) {
    next.ruled_out = next.ruled_out.map((entry, i) => {
      if (!isRecord(entry) || !("still_possible" in entry)) return entry;
      removed.push(`ruled_out[${i}].still_possible`);
      const rest = { ...entry };
      delete rest.still_possible;
      return rest;
    });
  }
  return removed.length > 0 ? { summary: next, removed } : { summary, removed };
}

/**
 * A result summary whose steps carry no log_lines figure: a backend without
 * log_lines_v1 rejects the figure and drops it. `removed` names each figure
 * that was taken out of its step.
 */
export function stripResultLogLines(summary: unknown): {
  summary: unknown;
  removed: string[];
} {
  const removed: string[] = [];
  if (!isRecord(summary) || !Array.isArray(summary.causal_paths)) return { summary, removed };
  const causalPaths = summary.causal_paths.map((path, pathIndex) => {
    if (!isRecord(path) || !Array.isArray(path.steps)) return path;
    const steps = path.steps.map((step, stepIndex) => {
      if (!isRecord(step) || !isLogLinesBlock(step.figure)) return step;
      removed.push(`causal_paths[${pathIndex}].steps[${stepIndex}].figure`);
      const rest = { ...step };
      delete rest.figure;
      return rest;
    });
    return { ...path, steps };
  });
  return removed.length > 0 ? { summary: { ...summary, causal_paths: causalPaths }, removed } : { summary, removed };
}

/**
 * A result summary whose compare figures (in steps and on actions) carry no
 * row limit. A figure that cannot stand without its limits is taken out.
 */
export function stripResultFigureLimits(summary: unknown): {
  summary: unknown;
  removed: string[];
} {
  const removed: string[] = [];
  if (!isRecord(summary)) return { summary, removed };
  const next: Record<string, unknown> = { ...summary };
  const fix = (holder: unknown, where: string): unknown => {
    if (!isRecord(holder) || !("figure" in holder)) return holder;
    const result = withoutFigureLimitsInBlock(holder.figure);
    if (result.what.length === 0) return holder;
    removed.push(`${where}.figure`);
    if (result.unusable) {
      const rest = { ...holder };
      delete rest.figure;
      return rest;
    }
    return { ...holder, figure: result.block };
  };
  if (Array.isArray(next.causal_paths)) {
    next.causal_paths = next.causal_paths.map((path, i) =>
      isRecord(path) && Array.isArray(path.steps)
        ? { ...path, steps: path.steps.map((step, j) => fix(step, `causal_paths[${i}].steps[${j}]`)) }
        : path,
    );
  }
  if (Array.isArray(next.recommended_actions)) {
    next.recommended_actions = next.recommended_actions.map((action, i) => fix(action, `recommended_actions[${i}]`));
  }
  return removed.length > 0 ? { summary: next, removed } : { summary, removed };
}

/** A result summary without the answer and the figures of recommended actions. */
export function stripResultActionAnswer(summary: unknown): { summary: unknown; removed: string[] } {
  const removed: string[] = [];
  if (!isRecord(summary)) return { summary, removed };
  const next: Record<string, unknown> = { ...summary };
  if ("answer" in next) {
    delete next.answer;
    removed.push("answer");
  }
  if (Array.isArray(next.recommended_actions)) {
    next.recommended_actions = next.recommended_actions.map((action, i) => {
      if (!isRecord(action) || !("figure" in action)) return action;
      removed.push(`recommended_actions[${i}].figure`);
      const rest = { ...action };
      delete rest.figure;
      return rest;
    });
  }
  return removed.length > 0 ? { summary: next, removed } : { summary, removed };
}

/** A result summary without alert_verdict, for a backend that does not list alert_verdict_v1. */
export function stripResultAlertVerdict(summary: unknown): { summary: unknown; removed: string[] } {
  if (!isRecord(summary) || !("alert_verdict" in summary)) return { summary, removed: [] };
  const next: Record<string, unknown> = { ...summary };
  delete next.alert_verdict;
  return { summary: next, removed: ["alert_verdict"] };
}

/**
 * A result summary without coverage entries in the state not_needed. Without
 * coverage_not_needed_v1 the entry is left out: sending `checked` would say a
 * source was read that nobody read.
 */
export function stripResultNotNeeded(summary: unknown): { summary: unknown; removed: string[] } {
  const removed: string[] = [];
  if (!isRecord(summary) || !Array.isArray(summary.coverage)) return { summary, removed };
  const coverage = summary.coverage.filter((entry, i) => {
    if (isRecord(entry) && entry.state === "not_needed") {
      removed.push(`coverage[${i}]`);
      return false;
    }
    return true;
  });
  return removed.length > 0 ? { summary: { ...summary, coverage }, removed } : { summary, removed };
}

/** The fields a coverage entry has since coverage reasons: why a source was not read. */
const COVERAGE_REASON_FIELDS = ["reason", "retryable", "detail"] as const;

/** The coverage entries of a list without reason, retryable and detail. Names each entry changed. */
export function stripCoverageReasons(
  coverage: unknown,
  path = "coverage",
): { coverage: unknown; removed: string[] } {
  const removed: string[] = [];
  if (!Array.isArray(coverage)) return { coverage, removed };
  const next = coverage.map((entry, i) => {
    if (!isRecord(entry) || !COVERAGE_REASON_FIELDS.some((field) => entry[field] !== undefined)) return entry;
    removed.push(`${path}[${i}]`);
    const rest = { ...entry };
    for (const field of COVERAGE_REASON_FIELDS) delete rest[field];
    return rest;
  });
  return removed.length > 0 ? { coverage: next, removed } : { coverage, removed };
}

/** A result summary without the reason of a source that was not read, for a backend that does not know it. */
export function stripResultCoverageReasons(summary: unknown): { summary: unknown; removed: string[] } {
  if (!isRecord(summary)) return { summary, removed: [] };
  const stripped = stripCoverageReasons(summary.coverage, "coverage");
  return stripped.removed.length > 0
    ? { summary: { ...summary, coverage: stripped.coverage }, removed: stripped.removed }
    : { summary, removed: [] };
}

/** The sentence the tool adds when it dropped fields for an older backend. */
export function unsupportedNotice(
  removed: string[],
  capability: string = DIAGNOSIS_STRUCTURE_CAPABILITY,
): string {
  const shown = removed.slice(0, 6).join(", ");
  const more = removed.length > 6 ? `, and ${removed.length - 6} more` : "";
  if (capability === DIFF_LINES_CAPABILITY) {
    return `This Tellagen backend does not advertise ${capability}, so the unchanged lines and line numbers of ${shown}${more} were not sent and the changed lines went through. Update Tellagen to show them.`;
  }
  if (capability === LOG_LINES_CAPABILITY) {
    return `This Tellagen backend does not advertise ${capability}, so the log_lines figure of ${shown}${more} was not sent and the rest went through. Show the log evidence as a checks figure, and put the lines in the finding. Update Tellagen to show log lines.`;
  }
  if (capability === FIGURE_LIMITS_CAPABILITY) {
    return `This Tellagen backend does not advertise ${capability}, so the row limits of ${shown}${more} were not sent. A figure that needed them was left out. Put the limit in the caption or the finding, never in before.`;
  }
  if (capability === ACTION_ANSWER_CAPABILITY) {
    return `This Tellagen backend does not advertise ${capability}, so ${shown}${more} were not sent and the rest went through. Update Tellagen to show the answer line and the figure of an action.`;
  }
  if (capability === DIAGNOSIS_VERDICT_CAPABILITY) {
    return `This Tellagen does not list ${capability} for this run, so ${shown}${more} was not sent and the rest went through. Say in the headline or a finding what the diagnosis found and who owns the fix.`;
  }
  if (capability === FIX_OPTIONS_CAPABILITY) {
    return `This Tellagen does not list ${capability} for this run, so the fix options were not sent and the rest went through. Put the best way to fix it in a recommended action.`;
  }
  if (capability === ALERT_VERDICT_CAPABILITY) {
    return `This Tellagen does not list ${capability} for this run (the Tellagen is older, the feature is off for this workspace, or the run is not on an alert), so the alert verdict was not sent and the rest went through. Say in the headline or a finding whether the alert was real.`;
  }
  if (capability === COVERAGE_NOT_NEEDED_CAPABILITY) {
    return `This Tellagen backend does not advertise ${capability}, so the not_needed coverage entries ${shown}${more} were left out (they must not be sent as checked). Say in a finding or an unknown why the source was skipped.`;
  }
  if (capability === RUN_AMENDMENTS_CAPABILITY) {
    return `This Tellagen backend does not advertise ${capability}, so the reason, retryable and detail of ${shown}${more} were not sent and the rest went through. Say why the source was not read in the summary of the entry. Update Tellagen to show the reason.`;
  }
  if (capability === STAT_SPARKLINES_CAPABILITY) {
    return `This Tellagen backend does not advertise ${capability}, so the sparklines of ${shown}${more} were not sent and the rest of the figure went through. Update Tellagen to show them.`;
  }
  if (capability === ALERT_REPEAT_CAPABILITY) {
    return `This Tellagen does not list ${capability} for this run, so ${shown}${more} was not sent and the rest went through. Say in a finding whether the earlier cause of the alert still holds.`;
  }
  if (capability === PLAIN_STATUS_CAPABILITY) {
    return `This Tellagen does not list ${capability} for this run, so ${shown}${more} were not sent and the rest went through. Say in the headline or a finding whether the problem is still happening.`;
  }
  if (capability === FIGURE_SERIES_CAPABILITY) {
    return `This Tellagen backend does not advertise ${capability}, so the trends of ${shown}${more} were sent with their first series only, the critical threshold step as the threshold line, the annotations as marks and the unit as text. Name the other series in the step. Update Tellagen to show them.`;
  }
  if (capability === FIGURE_EXTRAS_CAPABILITY) {
    return `This Tellagen backend does not advertise ${capability}, so the stats title, the stats after the fourth and runs_not_shown of ${shown}${more} were not sent and the rest of the figure went through. Update Tellagen to show them.`;
  }
  const feature =
    capability === DIAGNOSIS_CHANGES_CAPABILITY
      ? "change refs and ci_run, deployment and release links"
      : "the diagnosis structure";
  return `This Tellagen backend does not advertise ${capability} for this run, so ${shown}${more} were not sent. Update Tellagen to use ${feature}; the rest of the call went through.`;
}

/**
 * The repeat check of a result, ready to send: with run_id filled from the
 * alert_repeat hint of the run. It is sent only when Tellagen lists
 * alert_repeat_v1 for the run and the pickup carried such a hint; otherwise it
 * is left out (a strict older Tellagen refuses a field it does not know) and
 * the notice says why.
 */
export async function adaptRepeatCheck(
  client: TellagenClient,
  runId: string,
  summary: unknown,
): Promise<{ summary: unknown; notice?: string }> {
  if (!isRecord(summary) || !("repeat_check" in summary)) return { summary };
  const { repeat_check: check, ...rest } = summary;
  if (!(await supportsCapability(client, runId, ALERT_REPEAT_CAPABILITY))) {
    return { summary: rest, notice: unsupportedNotice(["repeat_check"], ALERT_REPEAT_CAPABILITY) };
  }
  const source = repeatLeadOf(client, runId);
  if (source === undefined) {
    return {
      summary: rest,
      notice:
        "This run has no hint of kind alert_repeat, so repeat_check was not sent and the rest went through. Send repeat_check only for a run whose pickup carries the earlier answer of the same alert.",
    };
  }
  if (!isRecord(check)) return { summary: rest };
  return { summary: { ...rest, repeat_check: { run_id: source, holds: check.holds, checked: check.checked } } };
}

/* ------------------------------------------------------------------ */
/* Completion warnings                                                */
/* ------------------------------------------------------------------ */

export type QualityWarning = { code?: string; message?: string; path?: string };

const WARNING_ADVICE: Record<string, string> = {
  no_causal_path: "send causal_paths with 2 to 4 steps",
  step_without_proof: "cite finding_ids from tellagen_post_finding on each step",
  finding_ids_dropped: "use numeric ids that tellagen_post_finding returned for this run",
  step_ids_dropped: "coverage step_ids must be ids of causal_paths steps",
  evidence_without_link:
    "evidence refs have no link: call tellagen_build_source_link or add a command",
  links_dropped: "links must be http(s) addresses, at most 4 per ref, labels up to 60 characters",
  commands_dropped: "keep command under 1000 characters",
  figure_invalid:
    "fix the figure to match a stats, compare, trend, checks, range_overlap, histogram, run_history, diff or log_lines block (tellagen_build_figure checks it)",
  structure_truncated: "keep ruled_out to 5, coverage to 8 and unknowns to 5",
  negative_not_ruled_out: "add a ruled_out entry for each negative finding that matters",
  gap_without_coverage: "add a coverage entry with state gap for each gap finding that is a source you could not read (or turn the finding into a coverage entry), and keep a gap finding only for a question a person can answer",
  single_source_high_confidence:
    "a step above 90% confidence rests on one source: cite a finding from a second source (a name that starts with grafana counts as one source) or send confidence_percent of 90 or less",
  change_without_link: "give each change ref a link, or repo with ref or sha so Tellagen can build one",
  change_without_proof: "cite finding_ids or step_ids on each change ref",
  regression_source_missing:
    "add the change that introduced it as a change ref with role regression_source, or say in unknowns why it is not known",
  change_refs_dropped: "use a known role and kind, give each ref a ref, sha, title or link, and send at most 6",
  diff_one_sided:
    "a diff of a change that adds and removes lines must show both: send each removed line next to the line that replaced it",
  diff_short_change_cut:
    "a change of 12 or fewer changed lines is sent whole: send every changed line of it",
  text_too_long:
    "cut the text named in the warning to the word limit: answer, headline 15; claim 20; evidence summary 60; action title 12, summary 20; ruled out 30; coverage 20; unknown 12; customer impact 15",
  filler_phrase: "delete the stock phrase and state the fact; do not repeat a rule of the protocol",
  raw_id_in_text: "move the run, job, commit or other long id into links; keep a sentence free of ids",
  coverage_not_needed_without_reason: "give each not_needed coverage entry a summary that says why the source was skipped",
  verdict_downgraded: "the server shows Not sure because proof is missing or a signal is open: read claimed and missing in the answer, then amend the run with the missing proof or keep Not sure",
  verdict_proof_missing: "mark a proof item done only with a finding of this run behind it (finding_ids)",
  verdict_without_onset: "send onset {state, since}: new, standing or cleared, with an RFC 3339 time",
  verdict_without_change_mind: "send would_change_mind with one observable thing and, when you can, a check on a query of this run",
  verdict_real_without_impact_check: "check customer impact and cite a finding for impact_checked before you call the alert a real problem",
  verdict_dropped: "this run takes no verdict: leave alert_verdict out",
  verdict_held: "the verdict says nothing is broken but the evidence is not enough to show it as settled: read held_items in the answer and add the missing proof (a confirming finding with a link or command, a ruled out entry, customer impact verified as none, confidence of 80 or more) or keep the verdict held",
  server_owned_field_ignored: "do not send tone, eyebrow, outcome_state or headline: Tellagen works them out from the verdict and the diagnosis state",
  source_gap_as_question: "a source you could not read is a coverage entry with a reason, not a gap finding: record it in coverage and keep a gap finding only for a question a person can answer",
  coverage_checked_without_proof: "a checked coverage entry needs a step, a finding or a trace step of this run behind it: cite step_ids or finding_ids, or record the source as a gap",
  code_not_read: "read the files of context.code_locations (a local checkout or your GitHub tools) and record the source code in coverage as checked, or as a gap with a reason",
  fix_option_unread_file: "read the file in this run and name it in read_refs before you recommend a change to it; Tellagen shows an unread file as not checked against your code",
  fix_option_without_verify: "give each option a verify.text that says what the person should see when it worked",
  fix_option_diff_too_large: "a diff is for a change of 6 changed lines or fewer: name the file and the owner instead",
  fix_option_multiple_recommended: "recommend at most one option",
  needs_fix_without_option: "a real problem needs at least one offered option that is a permanent fix or a mitigation",
  leave_as_is_with_exposure: "do not recommend leave_as_is while the verdict is a real problem or customer impact is not verified as none",
  hand_off_without_target: "a hand-off option names a team (hand_off.team_id) or a vendor (vendor.key)",
  fix_option_dropped: "an option was removed: check the limits, the enum values, the title, the reason for a state that is not offered and that it names at most one valid target",
  fix_option_recommends_when_not_sure: "when the verdict is not_sure, recommend nothing",
  change_step_without_runbook: "never write a deploy, rollback, restart, scale, flag or purge step yourself: a verify command is read-only, and a rollback names only its target unless a runbook step of a person is shown at pickup",
  fix_workflow_removed:
    "this server does not advertise fix_workflow_v1, so leave workflow out of a fix option: the option stays as a plain action",
  cause_without_runtime_evidence: "a cause that rests only on code or documents needs a runtime source (metrics, logs, a CI run or a deployment) or it is shown as a leading hypothesis",
  empty_result_link_dropped: "a link to a query that returned nothing is dropped: say in the claim that nothing was found, or cite a query that returned data",
  step_names_fix_not_cause: "a step names the fix, not the cause: state what broke and why",
  false_alarm_without_rule: "a false alarm needs a finding that shows the alert rule (read the alert rules) and the proof item rule_read",
  repeat_check_dropped:
    "send repeat_check only for a run whose pickup has an alert_repeat hint and lists alert_repeat_v1, with holds yes, no or unsure and a checked sentence",
  repeat_check_without_proof:
    "holds yes needs a finding of this run that names what changed (the new host, or a query of the time it changed): post it, or send holds unsure",
  figure_without_claim:
    "give every step that has a figure a claim of three words or more that says what the figure shows",
  figure_title_is_sentence:
    "make the figure title a name of 10 words or fewer with no full stop, and put the sentence in the step claim",
  headline_too_long:
    "write the headline claim (conclusion.sentence) in 15 words or fewer, with one cause, and keep the detail in findings",
  question_not_a_question:
    "write the claim of a gap finding that blocks the diagnosis as one real question that ends with a question mark",
};

/**
 * One line the agent can act on, from the backend's warnings. The warnings
 * themselves stay verbatim in the response; this only groups them by code.
 */
export function summarizeWarnings(warnings: unknown): string | undefined {
  if (!Array.isArray(warnings) || warnings.length === 0) return undefined;
  const counts = new Map<string, number>();
  for (const warning of warnings) {
    const code =
      isRecord(warning) && typeof warning.code === "string" ? warning.code : "warning";
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  const parts = [...counts.entries()].map(([code, count]) => {
    const advice = WARNING_ADVICE[code];
    return advice ? `${count} ${code} (${advice})` : `${count} ${code}`;
  });
  return `${warnings.length} warning${warnings.length === 1 ? "" : "s"}: ${parts.join("; ")}. The run is already complete, so name anything you could not fix in your report and apply the fixes on the next run.`;
}

/* ------------------------------------------------------------------ */
/* Headline and blocking question                                     */
/* ------------------------------------------------------------------ */

export const HEADLINE_MAX_WORDS = 15;

/** Words as the backend counts them: runs of text between white space. */
function wordCount(text: string): number {
  return text.split(/\s+/).filter((word) => word !== "").length;
}

/**
 * Advice when the headline claim (conclusion.sentence) is over the limit.
 * Nothing is changed or blocked: the backend accepts any text and only warns.
 */
export function headlineNotice(summary: unknown): string | undefined {
  if (!isRecord(summary) || !isRecord(summary.conclusion)) return undefined;
  const sentence = summary.conclusion.sentence;
  if (typeof sentence !== "string") return undefined;
  const words = wordCount(sentence);
  if (words <= HEADLINE_MAX_WORDS) return undefined;
  return `The headline claim (conclusion.sentence) has ${words} words. Write it in ${HEADLINE_MAX_WORDS} words or fewer, with one cause, and keep the numbers and the other causes in the findings. It was sent unchanged.`;
}

/**
 * Advice when the claim of a gap finding is not a question. A gap finding
 * that is open blocks the diagnosis, and a person reads its claim as the
 * question to answer. A source that was only unavailable is still a gap, so
 * this is advice and never an error.
 */
export function gapQuestionNotice(
  findingType: string,
  role: string | undefined,
  claim: string,
): string | undefined {
  if (findingType !== "gap" && role !== "gap") return undefined;
  const end = claim.replace(/[\s"'`)\]}\u201d\u2019]+$/u, "");
  if (end === "" || end.endsWith("?") || end.endsWith("\uff1f")) return undefined;
  return "The claim of a gap finding is the question a person has to answer. Write it as one real question that ends with a question mark, and put what you already checked in evidence_summary. It was sent unchanged.";
}
