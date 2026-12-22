import { z } from "zod";
import {
  diffHunksFromPatch,
  diffShapeAdvice,
  hasDiffLineDetail,
  MAX_DIFF_CHANGED_LINES,
  MAX_DIFF_CONTEXT_EDGE,
  MAX_DIFF_CONTEXT_GAP,
  MAX_SELECTED_HUNKS,
  withoutDiffLineDetail,
  type DiffLine,
} from "./diff-figure.js";
import {
  MAX_LOG_COUNT,
  MAX_LOG_FIELD_KEY,
  MAX_LOG_FIELD_VALUE,
  MAX_LOG_FIELDS,
  MAX_LOG_LINES,
  MAX_LOG_NOTE,
  MAX_LOG_TEXT,
  readLogEntries,
  relationCounts,
  selectLogLines,
  type LogLine,
} from "./log-lines.js";
import { redactLogText } from "./redact.js";
import { windowEnd, type RunWindow } from "./run-window.js";
import {
  alignedSeries,
  ANNOTATION_SOURCES,
  bucketValues,
  cutChars,
  FIGURE_SERIES_CAPABILITY,
  fillGaps,
  hasNamedSeries,
  isGrafanaUnit,
  isoTime,
  legendNames,
  MAX_TREND_ANNOTATION_TEXT,
  MAX_TREND_ANNOTATIONS,
  MAX_TREND_BYTES,
  MAX_TREND_BYTES_SENT,
  storedJsonBytes,
  TREND_BYTES_MARGIN,
  MAX_TREND_LABEL_KEY,
  MAX_TREND_LABEL_VALUE,
  MAX_TREND_SERIES,
  MAX_TREND_SERIES_LABELS,
  MAX_TREND_SERIES_NAME,
  MAX_TREND_THRESHOLDS,
  peakOf,
  prometheusResultList,
  readPrometheus,
  seriesLabels,
  THRESHOLD_TONES,
  toSeconds,
  toValue,
  trendPointCount,
  usesFigureSeries,
  withoutFigureSeriesInBlock,
  withUnitAsText,
  type RawSample,
} from "./trend-series.js";

export { FIGURE_SERIES_CAPABILITY, MAX_TREND_BYTES, usesFigureSeries, withoutFigureSeriesInBlock };

/**
 * Figures are the typed widgets Tellagen draws in the Diagnosis tab, on the
 * timeline and in the postmortem. The agent sends data and Tellagen draws it.
 *
 * The limits below mirror the Tellagen API contract
 * (contracts/runbooks/v2/timeline-event-blocks.schema.json) and the API's own
 * figure validation, which stay the source of truth. A figure over a limit is
 * rejected with the field named. Nothing is trimmed, because a silently
 * shortened label or a dropped row would misstate the evidence.
 */

/**
 * Types a causal step may carry as its `figure`. table and changes are
 * timeline blocks only.
 */
export const STEP_FIGURE_TYPES = [
  "stats",
  "compare",
  "trend",
  "checks",
  "range_overlap",
  "histogram",
  "run_history",
  "diff",
  "log_lines",
] as const;

/** Types the API accepts in a timeline event's `blocks`. */
export const TIMELINE_BLOCK_TYPES = [
  "stats",
  "compare",
  "trend",
  "table",
  "checks",
  "changes",
  "range_overlap",
  "histogram",
  "run_history",
  "diff",
  "log_lines",
] as const;

/** The most JSON one step figure may take, as the backend measures it. */
export const MAX_STEP_FIGURE_BYTES = 16 * 1024;
/**
 * A log_lines figure may take more: 8 lines of 500 characters with fields are
 * about 20 KB. A Tellagen that lists log_lines_v1 accepts a step figure of
 * this size.
 */
export const MAX_LOG_LINES_STEP_FIGURE_BYTES = 48 * 1024;

/** The most JSON a step figure may take on a Tellagen that lists figure_series_v1. */
export const MAX_SERIES_STEP_FIGURE_BYTES = 48 * 1024;

/** The most JSON a step figure of this type may take. */
export function maxStepFigureBytes(type: unknown, block?: unknown): number {
  if (type === "log_lines") return MAX_LOG_LINES_STEP_FIGURE_BYTES;
  // A Tellagen that lists figure_series_v1 holds a trend of several series to its own size.
  // A trend of several series goes only to a Tellagen that takes a step figure
  // of 48 KB. The trend rule holds it to the trend limit, measured as Tellagen does.
  if (type === "trend" && usesFigureSeries(block)) return MAX_SERIES_STEP_FIGURE_BYTES;
  return MAX_STEP_FIGURE_BYTES;
}

export type FigurePlacement = "step_figure" | "timeline_block";

const MAX_ABS = 1_000_000_000_000;
const MAX_TREND_POINTS = 500;
/** Stats a server with figure_extras_v1 takes; the first MAX_STATS_TILES are tiles. */
export const MAX_STATS_ITEMS = 8;
export const MAX_STATS_TILES = 4;
const MAX_RUNS_NOT_SHOWN = 1_000_000;
/** The server takes a stats title, more than 4 stats and runs_not_shown. */
export const FIGURE_EXTRAS_CAPABILITY = "figure_extras_v1";
/** The server takes a `limit` on a compare row (the row is then "after against limit"). */
export const FIGURE_LIMITS_CAPABILITY = "figure_limits_v1";
/** The server takes a log_lines figure. */
export const LOG_LINES_CAPABILITY = "log_lines_v1";
/** The server takes a `spark` (a sparkline) on a stats item. */
export const STAT_SPARKLINES_CAPABILITY = "stat_sparklines_v1";
/** A sparkline holds this many values, oldest first, and may say how much time they span. */
export const MIN_STATS_SPARK_VALUES = 4;
export const MAX_STATS_SPARK_VALUES = 60;
const MIN_STATS_SPARK_WINDOW_SECONDS = 60;
const MAX_STATS_SPARK_WINDOW_SECONDS = 2_592_000;

const number = z.number().finite().min(-MAX_ABS).max(MAX_ABS);
const positive = z.number().finite().gt(0).max(MAX_ABS);
const text = (min: number, max: number) => z.string().min(min).max(max);

const thresholdSchema = z
  .object({
    value: number.describe("Where the line is drawn, in the figure's unit"),
    label: z.string().max(80).optional().describe("Name of the line, for example SLO 500 ms"),
  })
  .strict();

/** The sparkline of a stats item as Tellagen takes it. */
export const statsSparkSchema = z
  .object({
    values: z
      .array(number)
      .min(MIN_STATS_SPARK_VALUES)
      .max(MAX_STATS_SPARK_VALUES)
      .describe("4 to 60 values of the same query as the value, oldest first"),
    window_seconds: z
      .number()
      .int()
      .min(MIN_STATS_SPARK_WINDOW_SECONDS)
      .max(MAX_STATS_SPARK_WINDOW_SECONDS)
      .optional()
      .describe("The time the values span, from the first to the last, in whole seconds"),
  })
  .strict();

const statsItemBase = z
  .object({
    label: text(1, 48),
    value: text(1, 32).describe("The value as measured, with no unit inside a number you also chart"),
    caption: z.string().max(64).optional().describe("One short fact about the value, for example SLO 1%. Never how to read the figure."),
    tone: z
      .enum(["good", "warn", "bad", "neutral"])
      .optional()
      .describe("A meaning: good healthy or recovered, warn needs attention, bad failing. Never emphasis."),
    spark: statsSparkSchema
      .optional()
      .describe("The sparkline of the value. Send points to tellagen_build_figure and let it make this. Only when the server lists stat_sparklines_v1."),
  })
  .strict();

const STATS_ITEMS_NOTE =
  "One to eight numbers; aim for four or fewer. The first four are tiles (the total first, colour only on the exception), the rest plain rows. More than four only when the server lists figure_extras_v1.";

const statsBase = z
  .object({
    type: z.literal("stats"),
    title: blockText(80).optional().describe("A name for the tiles, for example Tests of the run. Only when the server lists figure_extras_v1."),
    items: z.array(statsItemBase).min(1).max(MAX_STATS_ITEMS).describe(STATS_ITEMS_NOTE),
  })
  .strict();

const compareBase = z
  .object({
    type: z.literal("compare"),
    title: z.string().max(80).optional(),
    metric: z.string().max(32).optional().describe("What is measured, for example p95 latency"),
    unit: z.string().max(12).optional().describe("The unit once for every row, for example ms"),
    better: z.enum(["lower", "higher"]).optional().describe("Which direction is an improvement"),
    delta: z.enum(["rel", "abs"]).optional().describe("Show the change as a percentage or an absolute amount"),
    max: positive.optional().describe("Top of the axis. Leave out to let Tellagen choose."),
    threshold: thresholdSchema.optional().describe("An SLO or alert line"),
    rows: z
      .array(
        z
          .object({
            label: text(1, 80).describe("One host, route, query or job"),
            mono: z.boolean().optional().describe("Draw the label in a monospace face"),
            before: number.optional().describe("The value before the change. Left out only on a row with a limit. Never put a limit or a budget here."),
            after: number,
            limit: number
              .optional()
              .describe("A limit or budget the after value is measured against, in the figure's unit. Only when the server lists figure_limits_v1; the row then needs no before."),
            details: z
              .array(
                z
                  .object({ label: text(1, 32), before: text(1, 32), after: text(1, 32) })
                  .strict(),
              )
              .max(3)
              .optional(),
          })
          .strict()
          .refine((row) => row.before !== undefined || row.limit !== undefined, { message: "send before, or a limit to measure after against" }),
      )
      .min(1)
      .max(8)
      .describe("One row per host, route, query or job, biggest movers first"),
  })
  .strict();

const trendSourceSchema = z
  .object({
    kind: z.string().max(80).optional().describe("promql, logql, sql, trace_metrics"),
    datasource: z.string().max(80).optional(),
    query: z.string().max(2000).optional().describe("The query that produced the series"),
    from: z.string().max(80).optional(),
    to: z.string().max(80).optional(),
    step: z.string().max(80).optional(),
    artifact_id: z.string().max(80).optional(),
  })
  .strict();

const trendPoints = z.array(number).min(2).max(MAX_TREND_POINTS);

/** The labels of a series, as the API checks them. */
const seriesLabelsSchema = z.record(z.string(), z.unknown()).superRefine((labels, ctx) => {
  const keys = Object.keys(labels);
  if (keys.length > MAX_TREND_SERIES_LABELS) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `at most ${MAX_TREND_SERIES_LABELS} labels (got ${keys.length})` });
    return;
  }
  const seen = new Set<string>();
  for (const key of keys) {
    const name = key.trim();
    const add = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message });
    if (name === "" || BLOCK_UNSAFE.test(name)) add("is not a usable label name");
    else if (charCount(name) > MAX_TREND_LABEL_KEY) add(`label name is at most ${MAX_TREND_LABEL_KEY} characters`);
    else if (seen.has(name)) add("is the same label name as another once trimmed");
    else {
      seen.add(name);
      const value = labels[key];
      if (typeof value !== "string") add("must be text");
      else if (value.trim() === "") add("is required");
      else if (BLOCK_UNSAFE.test(value.trim())) add("must not contain control characters");
      else if (charCount(value.trim()) > MAX_TREND_LABEL_VALUE) add(`at most ${MAX_TREND_LABEL_VALUE} characters (got ${charCount(value.trim())})`);
    }
  }
});

/** One named series of a figure_series_v1 trend. */
const namedSeriesSchema = z
  .object({
    name: blockText(MAX_TREND_SERIES_NAME, true).describe("The name the legend shows. Every series has its own."),
    labels: seriesLabelsSchema.optional().describe("The labels of the query result, copied from it (at most 10)"),
    values: trendPoints.describe("As many values as the first series"),
  })
  .strict();

/**
 * The series of a trend: a list of 2 to 500 numbers (one unnamed series), or,
 * for a Tellagen that lists figure_series_v1, 1 to 8 named series objects.
 * The first element decides which.
 */
export const trendSeriesField = z
  .array(z.unknown())
  .superRefine((list, ctx) => {
    const schema = hasNamedSeries(list) ? z.array(namedSeriesSchema).min(1).max(MAX_TREND_SERIES) : trendPoints;
    const parsed = schema.safeParse(list);
    if (parsed.success) return;
    for (const issue of parsed.error.issues) ctx.addIssue({ code: z.ZodIssueCode.custom, path: issue.path, message: issue.message });
  })
  .describe(
    "A list of 2 to 500 numbers is one series. With figure_series_v1, a list of 1 to 8 objects {name, labels, values}, each with as many values as the first.",
  );

/** Threshold steps, lowest first (figure_series_v1). */
export const thresholdStepsSchema = z
  .array(z.object({ from: number.describe("From this value up the tone holds"), tone: z.enum(THRESHOLD_TONES) }).strict())
  .max(MAX_TREND_THRESHOLDS)
  .describe("Grafana threshold steps without the base step, lowest first, each from above the one before. Not together with threshold. Needs figure_series_v1.");

const annotationTime = z.string().datetime({ offset: true });

/** Annotations on the time axis of a trend (figure_series_v1). */
export const trendAnnotationsSchema = z
  .array(
    z
      .object({
        at: annotationTime,
        end: annotationTime.optional().describe("After at, for a range"),
        text: blockText(MAX_TREND_ANNOTATION_TEXT, true),
        source: z.enum(ANNOTATION_SOURCES),
      })
      .strict(),
  )
  .max(MAX_TREND_ANNOTATIONS)
  .describe("Events on the time axis, inside the range of the figure. Need start and step_seconds. Needs figure_series_v1.");

const trendBase = z
  .object({
    type: z.literal("trend"),
    title: z.string().max(80).optional(),
    unit: z.string().max(12).optional(),
    series: trendSeriesField,
    thresholds: thresholdStepsSchema.optional(),
    annotations: trendAnnotationsSchema.optional(),
    start: z.string().datetime().optional().describe("Time of the first value. Send with step_seconds."),
    step_seconds: z.number().int().min(1).max(86400).optional().describe("Seconds between values. Send with start."),
    max: positive.optional(),
    threshold: thresholdSchema.optional(),
    marks: z
      .array(z.object({ i: z.number().int().min(0).describe("An index into series"), label: text(1, 48) }).strict())
      .max(3)
      .optional()
      .describe("At most three events that explain the shape"),
    source: trendSourceSchema.optional().describe("Provenance only. The values stay in series."),
  })
  .strict();

const tableBase = z
  .object({
    type: z.literal("table"),
    title: z.string().max(80).optional(),
    columns: z.array(z.object({ label: text(1, 80) }).strict()).min(1).max(6),
    rows: z
      .array(z.object({ cells: z.array(z.string().max(64)) }).strict())
      .min(1)
      .max(12),
  })
  .strict();

const checksBase = z
  .object({
    type: z.literal("checks"),
    title: z.string().max(80).optional(),
    items: z
      .array(
        z
          .object({
            label: text(1, 80),
            state: z.enum(["pass", "fail", "pending", "skipped"]),
            detail: z.string().max(160).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(12),
  })
  .strict();

const changesBase = z
  .object({
    type: z.literal("changes"),
    title: z.string().max(80).optional(),
    rows: z
      .array(
        z
          .object({
            label: text(1, 80),
            from: z.string().max(80).optional(),
            to: z.string().max(80).optional(),
            note: z.string().max(160).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(8),
  })
  .strict();

/*
 * The four figure types range_overlap, histogram, run_history and diff.
 * Lengths count Unicode characters after trimming, as the API counts them,
 * and text is one line without control characters.
 */

/** Control characters, line and paragraph separators and bidirectional controls. */
const BLOCK_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
/** The same for a line of code, which may also hold tabs. */
const CODE_UNSAFE = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

const charCount = (value: string): number => [...value].length;

/** One line of at most max characters after trimming; required needs a non-space character. */
function blockText(max: number, required = false) {
  return z.string().superRefine((value, ctx) => {
    const trimmed = value.trim();
    if (trimmed === "") {
      if (required) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "is required" });
      return;
    }
    if (BLOCK_UNSAFE.test(trimmed)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be one line without control characters" });
      return;
    }
    const n = charCount(trimmed);
    if (n > max) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `at most ${max} characters (got ${n})` });
  });
}

/** A line of code: kept as sent (indentation too), may be empty, tabs allowed. */
function codeLine(max: number) {
  return z.string().superRefine((value, ctx) => {
    if (CODE_UNSAFE.test(value)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must not contain control characters other than tabs" });
      return;
    }
    const n = charCount(value);
    if (n > max) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `at most ${max} characters (got ${n})` });
  });
}

const rfc3339 = z
  .string()
  .datetime({ offset: true })
  .describe("RFC 3339 time, for example 2026-08-12T09:00:00Z");

const REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

const repoField = blockText(80)
  .refine((value) => value.trim() === "" || REPO_PATTERN.test(value.trim()), {
    message: "must look like owner/name (letters, digits, dots, underscores and dashes)",
  })
  .describe("GitHub repository as owner/name, so each run or commit links to its page");

const httpsLink = blockText(500).refine(
  (value) => {
    const t = value.trim();
    return t === "" || (t.startsWith("https://") && t.length > "https://".length && !/\s/.test(t));
  },
  { message: "must be an https:// link without spaces" },
);

const wholeCount = z.number().int().min(0).max(1_000_000);

export const RUN_RESULTS = ["success", "failure", "cancelled", "pending"] as const;
export const RUN_MARK_CHANGES = ["regression", "fix", "change"] as const;

const rangeOverlapBase = z
  .object({
    type: z.literal("range_overlap"),
    title: blockText(80).optional(),
    unit: blockText(12).optional().describe("The one unit every row is in, for example px or MB"),
    min: number.optional().describe("Start of the whole range drawn in the overview. Send with max."),
    max: number.optional().describe("End of the whole range drawn in the overview. Send with min."),
    rows: z
      .array(
        z
          .object({
            label: blockText(80, true),
            from: number,
            to: number.describe("Not below from"),
          })
          .strict(),
      )
      .min(2)
      .max(4)
      .describe("Two to four ranges. Tellagen computes where they overlap; never send the overlap."),
    window: z
      .tuple([number, number])
      .optional()
      .describe("[from, to] to choose the zoom yourself. Leave out to zoom to the overlap."),
  })
  .strict();

const histogramBase = z
  .object({
    type: z.literal("histogram"),
    title: blockText(80).optional(),
    unit: blockText(12).optional(),
    edges: z
      .array(number)
      .min(3)
      .max(61)
      .describe("Bucket edges, 3 to 61, none negative, each greater than the one before: 2 to 60 buckets"),
    before: z.array(number).max(60).describe("One count per bucket before the change"),
    after: z.array(number).max(60).describe("One count per bucket after the change"),
    threshold: thresholdSchema.optional().describe("The SLO line. Tellagen computes the share over it."),
    source: trendSourceSchema.optional().describe("Provenance only. The counts stay in before and after."),
  })
  .strict();

const runRef = blockText(80, true);

const runSchema = z
  .object({
    ref: runRef.describe("The run number or id, unique in the block. Marks and the span name runs by ref."),
    result: z.enum(RUN_RESULTS),
    sha: blockText(64).optional(),
    at: rfc3339.optional(),
    trigger: blockText(32).optional().describe("What started the run, for example push or schedule"),
    job: blockText(80).optional().describe("The job that failed"),
    url: httpsLink.optional(),
  })
  .strict();

const runMarkSchema = z
  .object({
    between: z
      .tuple([runRef, runRef])
      .describe("Refs of two neighbouring runs, the second right after the first"),
    change_ref: z.enum(RUN_MARK_CHANGES).describe("regression for the change that broke it, fix for the one that fixed it"),
    sha: blockText(64).optional(),
    at: rfc3339.optional(),
    title: blockText(80).optional(),
  })
  .strict();

const runSpanSchema = z
  .object({
    from: runRef,
    to: runRef.describe("Not a run before from"),
    label: blockText(48, true).describe("For example E2E Tests failed"),
  })
  .strict();

const runHistoryBase = z
  .object({
    type: z.literal("run_history"),
    title: blockText(80).optional(),
    repo: repoField.optional(),
    branch: blockText(80).optional(),
    runs: z.array(runSchema).min(2).max(30).describe("2 to 30 runs, oldest first"),
    runs_not_shown: z
      .number()
      .int()
      .min(0)
      .max(MAX_RUNS_NOT_SHOWN)
      .optional()
      .describe("How many runs of a longer history you left out. Only when the server lists figure_extras_v1."),
    marks: z.array(runMarkSchema).max(4).optional().describe("At most four changes between neighbouring runs"),
    span: runSpanSchema.optional().describe("A stretch of runs bracketed under the strip"),
  })
  .strict();

const MAX_DIFF_LINE_NO = 10_000_000;

const diffLineNo = z.number().int().min(1).max(MAX_DIFF_LINE_NO);

const diffLineSchema = z
  .object({
    op: z.enum(["+", "-", "context"]).describe("+ for an added line, - for a removed one, context for an unchanged line (only when the server lists diff_lines_v1)"),
    text: codeLine(160).describe("The line as it is in the change, indentation kept, up to 160 characters"),
    old_no: diffLineNo.optional().describe("Line number in the old file: removed and context lines only. Only with diff_lines_v1, on every line or on none."),
    new_no: diffLineNo.optional().describe("Line number in the new file: added and context lines only. Only with diff_lines_v1, on every line or on none."),
  })
  .strict();

const diffBase = z
  .object({
    type: z.literal("diff"),
    title: blockText(80).optional(),
    path: blockText(200, true).describe("The file the lines are from"),
    repo: repoField.optional(),
    ref: blockText(64, true).describe("The commit sha or ref"),
    at: rfc3339.optional(),
    additions: wholeCount.describe("Added lines in the whole change, from the commit or pull request"),
    deletions: wholeCount.describe("Removed lines in the whole change, from the commit or pull request"),
    hunks: z
      .array(z.array(diffLineSchema).min(1))
      .min(1)
      .max(6)
      .describe("1 to 6 hunks, at most 12 changed lines (+ and -) in all. Send every line of a short change, each removed line next to the line that replaced it."),
  })
  .strict();


const logSourceSchema = z
  .object({
    kind: blockText(80).optional().describe("logql for Loki"),
    datasource: blockText(80).optional().describe("The Grafana data source uid or name, so the page can open Explore"),
    // Only source.query may hold line breaks and tabs.
    query: z
      .string()
      .max(2000)
      .refine((value) => !CODE_UNSAFE.test(value.replace(/\n/g, "")), { message: "must not contain control characters other than line breaks and tabs" })
      .optional(),
    from: rfc3339.optional(),
    to: rfc3339.optional(),
  })
  .strict();

// A log line keeps its indentation and may hold tabs; other control characters are refused.
const logTextLine = codeLine(MAX_LOG_TEXT).refine((value) => value.trim() !== "", { message: "is required" });

const logLineSchema = z
  .object({
    time: rfc3339,
    level: z.enum(["error", "warn", "info", "debug", "other"]),
    text: logTextLine,
    fields: z
      .record(blockText(MAX_LOG_FIELD_VALUE, true))
      .superRefine((fields, ctx) => {
        const keys = Object.keys(fields);
        if (keys.length > MAX_LOG_FIELDS) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: `at most ${MAX_LOG_FIELDS} fields (got ${keys.length})` });
        }
        for (const key of keys) {
          const trimmed = key.trim();
          if (trimmed === "" || charCount(trimmed) > MAX_LOG_FIELD_KEY || BLOCK_UNSAFE.test(trimmed)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: `the field name "${key.slice(0, 20).replace(/[\u0000-\u001f]/g, " ")}" must be 1 to ${MAX_LOG_FIELD_KEY} characters, on one line` });
          }
        }
        const trimmedKeys = keys.map((key) => key.trim());
        if (new Set(trimmedKeys).size !== trimmedKeys.length) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: "has two field names that are the same once trimmed" });
        }
      })
      .optional(),
    relation: z.enum(["matches_event", "context", "unrelated"]).optional(),
    note: blockText(MAX_LOG_NOTE).optional(),
  })
  .strict();

const logCount = z.number().int().min(0).max(MAX_LOG_COUNT);

const logLinesBase = z
  .object({
    type: z.literal("log_lines"),
    title: blockText(80).optional(),
    source: logSourceSchema.optional(),
    matched: logCount.describe("How many lines matched the query in the range"),
    scanned: logCount.optional().describe("How many lines the query looked at. Not below matched."),
    event_at: rfc3339.optional().describe("The moment of the event the lines are about"),
    lines: z.array(logLineSchema).max(MAX_LOG_LINES).optional(),
    lines_not_shown: logCount.optional().describe("How many matches are not in lines"),
  })
  .strict();

/** Exported for the step figure schema of tellagen_complete_investigation. */
export const checksBlockSchema = checksBase;
export const rangeOverlapBlockSchema = rangeOverlapBase;
export const histogramBlockSchema = histogramBase;
export const runHistoryBlockSchema = runHistoryBase;
export const diffBlockSchema = diffBase;
export const logLinesBlockSchema = logLinesBase;

export type FigureRuleIssue = { path: Array<string | number>; message: string };

const formatEdge = (n: number): string => String(n);

/**
 * The rules of a diff's hunks that span lines, with the API's messages: the
 * budget counts changed lines only, a hunk holds at most 2 unchanged lines at
 * each edge and 4 between two changes, and line numbers sit on every line or
 * on none and count up through the diff.
 */
function diffRuleIssues(hunks: DiffLine[][]): FigureRuleIssue[] {
  const issues: FigureRuleIssue[] = [];
  const add = (path: Array<string | number>, message: string) => issues.push({ path, message });
  let changedInAll = 0;
  let numbered = 0;
  let plain = 0;
  let lastOld = 0;
  let lastNew = 0;

  for (const [i, hunk] of hunks.entries()) {
    let context = 0;
    let changed = 0;
    for (const [j, line] of hunk.entries()) {
      if (line.op === "context") {
        context++;
      } else {
        const limit = changed === 0 ? MAX_DIFF_CONTEXT_EDGE : MAX_DIFF_CONTEXT_GAP;
        if (context > limit) {
          const where = changed === 0 ? "before the first changed line" : "between two changed lines";
          add(["hunks", i], `at most ${limit} context lines ${where} of a hunk (got ${context})`);
        }
        context = 0;
        changed++;
        changedInAll++;
      }

      const hasOld = line.old_no !== undefined;
      const hasNew = line.new_no !== undefined;
      let fits = true;
      if (hasOld && line.op === "+") {
        add(["hunks", i, j, "old_no"], "is only for removed and context lines");
        fits = false;
      }
      if (hasNew && line.op === "-") {
        add(["hunks", i, j, "new_no"], "is only for added and context lines");
        fits = false;
      }
      if (line.op === "context" && hasOld !== hasNew) {
        add(["hunks", i, j], "a context line needs old_no and new_no together");
        fits = false;
      }
      if (!fits) continue;
      if (!hasOld && !hasNew) {
        plain++;
        continue;
      }
      numbered++;
      if (hasOld) {
        if (line.old_no! <= lastOld) add(["hunks", i, j, "old_no"], `must be greater than the previous old_no (${lastOld})`);
        lastOld = line.old_no!;
      }
      if (hasNew) {
        if (line.new_no! <= lastNew) add(["hunks", i, j, "new_no"], `must be greater than the previous new_no (${lastNew})`);
        lastNew = line.new_no!;
      }
    }
    if (changed === 0) add(["hunks", i], "needs at least 1 changed line (op + or -)");
    else if (context > MAX_DIFF_CONTEXT_EDGE) {
      add(["hunks", i], `at most ${MAX_DIFF_CONTEXT_EDGE} context lines after the last changed line of a hunk (got ${context})`);
    }
  }
  if (changedInAll > MAX_DIFF_CHANGED_LINES) {
    add(["hunks"], `at most ${MAX_DIFF_CHANGED_LINES} changed lines in all (got ${changedInAll})`);
  }
  if (numbered > 0 && plain > 0) add(["hunks"], "line numbers must be on every line or on none");
  return issues;
}

const trendTime = (seconds: number): string => isoTime(seconds);

/**
 * The rules of a trend that span fields, with the messages the API uses: one
 * name for each series and as many values as the first, threshold steps that
 * rise and are not sent with threshold, annotations inside the time axis, and
 * the size of the block.
 */
function trendRuleIssues(block: Record<string, unknown>): FigureRuleIssue[] {
  const issues: FigureRuleIssue[] = [];
  const add = (path: Array<string | number>, message: string) => issues.push({ path, message });
  if (hasNamedSeries(block.series)) {
    const series = block.series as Array<{ name: string; values: unknown[] }>;
    const names = new Map<string, number>();
    const points = series[0]!.values.length;
    series.forEach((entry, i) => {
      const name = entry.name.trim();
      const first = names.get(name);
      if (first !== undefined) add(["series", i, "name"], `is the name of series[${first}]; every series needs its own name`);
      else names.set(name, i);
      if (i > 0 && entry.values.length !== points) add(["series", i, "values"], `needs ${points} points like series[0] (got ${entry.values.length})`);
    });
  }
  const steps = block.thresholds as Array<{ from: number }> | undefined;
  if (steps && steps.length > 0 && block.threshold !== undefined) {
    add(["thresholds"], "cannot be combined with threshold; send one of them");
  }
  steps?.forEach((step, i) => {
    if (i > 0 && step.from <= steps[i - 1]!.from) add(["thresholds", i, "from"], `must be above the step before (${steps[i - 1]!.from})`);
  });
  const annotations = block.annotations as Array<{ at: string; end?: string }> | undefined;
  if (annotations && annotations.length > 0) {
    const start = typeof block.start === "string" ? Date.parse(block.start) / 1000 : NaN;
    const step = typeof block.step_seconds === "number" ? block.step_seconds : NaN;
    if (!Number.isFinite(start) || !Number.isFinite(step)) {
      add(["annotations"], "need start and step_seconds, so each annotation has a place on the time axis");
    } else {
      const to = start + (trendPointCount(block) - 1) * step;
      const outside = `must be inside the figure's range (${trendTime(start)} to ${trendTime(to)})`;
      annotations.forEach((annotation, i) => {
        const at = Date.parse(annotation.at) / 1000;
        if (at < start || at > to) add(["annotations", i, "at"], outside);
        if (annotation.end !== undefined) {
          const end = Date.parse(annotation.end) / 1000;
          if (end <= at) add(["annotations", i, "end"], "must be after at");
          else if (end < start || end > to) add(["annotations", i, "end"], outside);
        }
      });
    }
  }
  // Measured as Tellagen measures the stored block, with a margin left free.
  const bytes = storedJsonBytes(block);
  if (bytes > MAX_TREND_BYTES_SENT) {
    add(
      [],
      `is too large (${bytes} bytes as Tellagen counts them; a trend is at most ${MAX_TREND_BYTES} bytes, and ${TREND_BYTES_MARGIN} of them are kept free: send fewer series or fewer points)`,
    );
  }
  return issues;
}

/**
 * The rules of range_overlap, histogram, run_history and diff that span
 * fields, with the messages the API uses. The block has passed its schema.
 */
export function figureRuleIssues(block: { type: string } & Record<string, unknown>): FigureRuleIssue[] {
  const issues: FigureRuleIssue[] = [];
  const add = (path: Array<string | number>, message: string) => issues.push({ path, message });

  if (block.type === "trend") issues.push(...trendRuleIssues(block));

  if (block.type === "range_overlap") {
    const b = block as unknown as z.infer<typeof rangeOverlapBase>;
    let bounded = false;
    if (b.min !== undefined && b.max === undefined) add(["max"], "is required when min is set");
    else if (b.max !== undefined && b.min === undefined) add(["min"], "is required when max is set");
    else if (b.min !== undefined && b.max !== undefined) {
      if (b.min >= b.max) add(["max"], "must be greater than min");
      else bounded = true;
    }
    for (const [i, row] of b.rows.entries()) {
      if (row.from > row.to) add(["rows", i, "to"], "must not be below from");
      if (bounded) {
        const within = `must be within min and max (${formatEdge(b.min!)} to ${formatEdge(b.max!)})`;
        if (row.from < b.min! || row.from > b.max!) add(["rows", i, "from"], within);
        if (row.to < b.min! || row.to > b.max!) add(["rows", i, "to"], within);
      }
    }
    if (b.window && b.window[0] >= b.window[1]) add(["window"], "must have from below to");
  }

  if (block.type === "histogram") {
    const b = block as unknown as z.infer<typeof histogramBase>;
    for (const [i, edge] of b.edges.entries()) {
      if (edge < 0) add(["edges", i], "must not be negative");
      else if (i > 0 && edge <= b.edges[i - 1]!) add(["edges", i], "must be greater than the edge before it");
    }
    const buckets = b.edges.length - 1;
    for (const key of ["before", "after"] as const) {
      const counts = b[key];
      if (counts.length !== buckets) {
        add([key], `needs exactly ${buckets} counts (got ${counts.length})`);
        continue;
      }
      let valid = true;
      for (const [i, count] of counts.entries()) {
        if (count < 0) {
          add([key, i], "must not be negative");
          valid = false;
        }
      }
      if (valid && counts.reduce((sum, c) => sum + c, 0) <= 0) add([key], "must add up to more than 0");
    }
  }

  if (block.type === "run_history") {
    const b = block as unknown as z.infer<typeof runHistoryBase>;
    const index = new Map<string, number>();
    for (const [i, run] of b.runs.entries()) {
      const ref = run.ref.trim();
      if (index.has(ref)) add(["runs", i, "ref"], "is already used by another run of this block");
      else index.set(ref, i);
    }
    for (const [k, mark] of (b.marks ?? []).entries()) {
      const at = mark.between.map((ref) => index.get(ref.trim()));
      mark.between.forEach((ref, j) => {
        if (at[j] === undefined) add(["marks", k, "between", j], "is not the ref of a run of this block");
      });
      if (at[0] !== undefined && at[1] !== undefined && at[1] !== at[0] + 1) {
        add(["marks", k, "between"], "must name two neighbouring runs, the second right after the first");
      }
    }
    if (b.span) {
      const from = index.get(b.span.from.trim());
      const to = index.get(b.span.to.trim());
      if (from === undefined) add(["span", "from"], "is not the ref of a run of this block");
      if (to === undefined) add(["span", "to"], "is not the ref of a run of this block");
      if (from !== undefined && to !== undefined && from > to) add(["span", "to"], "must not be a run before from");
    }
  }

  if (block.type === "diff") {
    const b = block as unknown as z.infer<typeof diffBase>;
    issues.push(...diffRuleIssues(b.hunks));
  }

  if (block.type === "log_lines") {
    const b = block as unknown as z.infer<typeof logLinesBase>;
    const shown = b.lines?.length ?? 0;
    if (b.scanned !== undefined && b.scanned < b.matched) add(["scanned"], "must not be below matched");
    if (shown > b.matched) add(["lines"], `has ${shown} lines but matched is ${b.matched}`);
    else if (b.matched > 0 && shown === 0) {
      add(["lines"], "needs at least 1 line when matched is above 0; send matched 0 for a query with no result");
    } else if ((b.lines_not_shown ?? 0) > b.matched - shown) {
      add(["lines_not_shown"], "must not be more than the matches that are not in lines");
    }
    if (b.matched === 0) {
      if (b.scanned === undefined) add(["scanned"], "is required when matched is 0, so the empty result says how much was searched");
      if (b.source?.from === undefined || b.source?.to === undefined) {
        add(["source"], "needs from and to when matched is 0, so the empty result says where and when it searched");
      }
    }
    const from = b.source?.from === undefined ? undefined : Date.parse(b.source.from);
    const to = b.source?.to === undefined ? undefined : Date.parse(b.source.to);
    if (from !== undefined && to !== undefined && from > to) add(["source", "to"], "must not be before from");
  }
  return issues;
}

/** Where a block sits on a timeline event. Not together. */
const placementFields = {
  slot: z.literal("summary").optional().describe("Draw the block above the note. Not together with anchor."),
  anchor: z.string().max(80).optional().describe("The exact heading text in the note the block sits under. Not together with slot."),
  postmortem: z.boolean().optional().describe("false keeps the block out of the postmortem. Leave out otherwise."),
};

/**
 * One block as the timeline tools accept it. Cross-field rules (a trend's
 * start and step_seconds travel together, a table row has one cell per
 * column) are checked by validateBlock and by the API.
 */
export const timelineBlockSchema = z.discriminatedUnion("type", [
  statsBase.extend(placementFields),
  compareBase.extend(placementFields),
  trendBase.extend(placementFields),
  tableBase.extend(placementFields),
  checksBase.extend(placementFields),
  changesBase.extend(placementFields),
  rangeOverlapBase.extend(placementFields),
  histogramBase.extend(placementFields),
  runHistoryBase.extend(placementFields),
  diffBase.extend(placementFields),
  logLinesBase.extend(placementFields),
]);

/**
 * The light check the timeline tools apply to `blocks`. The full schema above
 * would add about 8 KB to each tool listing, and the API validates every block
 * itself (400 invalid_block names the field), so the tools only check that the
 * type is one the API accepts. tellagen_build_figure does the full check.
 */
export const timelineBlockRefSchema = z.object({ type: z.enum(TIMELINE_BLOCK_TYPES) }).passthrough();

/** One raw sample of a range query, as a trend and a stats sparkline take it. */
const samplePoint = z
  .object({
    t: z
      .union([z.string(), z.number()])
      .describe("ISO 8601 time, or Unix time in seconds or milliseconds"),
    v: z
      .union([z.number(), z.string()])
      .nullable()
      .describe("The value. A numeric string such as a Prometheus value is accepted; null, NaN and gaps are skipped."),
  })
  .strict();

/** Stats with the extra input the builder understands: the samples behind a value. */
const statsInput = statsBase.extend({
  items: z
    .array(
      statsItemBase.extend({
        points: z
          .array(samplePoint)
          .min(1)
          .max(5000)
          .optional()
          .describe(
            "The samples of the range query the value came from. The builder turns them into the sparkline of the tile (spark): at most 60 values, oldest first, with the time they span. Only when the server lists stat_sparklines_v1; otherwise they are left out. Send points or spark, not both.",
          ),
      }),
    )
    .min(1)
    .max(MAX_STATS_ITEMS)
    .describe(STATS_ITEMS_NOTE),
});

// A [time, value] pair. Not z.tuple: its JSON Schema (an array under "items") is not valid 2020-12.
const promPair = z.array(z.union([z.string(), z.number(), z.null()])).length(2);

/** One series of a Prometheus range result. */
const prometheusSeries = z
  .object({
    metric: z.record(z.string(), z.unknown()).optional(),
    values: z
      .array(z.union([promPair, samplePoint]))
      .min(1)
      .max(5000),
  })
  .passthrough();

const prometheusInput = z.preprocess(prometheusResultList, z.array(prometheusSeries).min(1).max(200));

/** A trend with the extra inputs the builder understands. */
const trendInput = z
  .object({
    type: z.literal("trend"),
    title: z.string().max(80).optional(),
    unit: z
      .string()
      .max(12)
      .optional()
      .describe(
        "Free text such as ms, or a Grafana unit id (percent, percentunit, bytes, decbytes, s, ms, reqps, short). A Tellagen without figure_series_v1 gets an id as text (percentunit as %, with the values times 100).",
      ),
    series: trendSeriesField
      .optional()
      .describe(
        "Values already on an even grid: a list of numbers, or with figure_series_v1 a list of {name, labels, values}. Send with start and step_seconds. Or send points or prometheus instead.",
      ),
    prometheus: prometheusInput
      .optional()
      .describe(
        "A Prometheus range result as the query returned it: the result list [{metric, values: [[time, \"value\"], ...]}], or {result} or {data: {result}}. Every series goes on one even grid. With figure_series_v1 the builder keeps up to 8 series, the highest peak first, each named by legend and with the labels of the result. Without it, only the series with the highest peak.",
      ),
    legend: z
      .string()
      .max(200)
      .optional()
      .describe("A Grafana legend template for prometheus, for example {{pod}} or {{route}} {{code}}. Default: {{host}}, else {{instance}}, else the label set."),
    thresholds: thresholdStepsSchema.optional(),
    annotations: z
      .array(
        z
          .object({
            at: z.union([z.string(), z.number()]).describe("ISO time, or Unix time in seconds or milliseconds"),
            end: z.union([z.string(), z.number()]).optional().describe("The end of a range, after at"),
            text: blockText(MAX_TREND_ANNOTATION_TEXT, true),
            source: z.enum(ANNOTATION_SOURCES).optional().describe("Where the time came from. Default other."),
          })
          .strict(),
      )
      .max(30)
      .optional()
      .describe(
        "Events by time from a tool result: an alert firing span, a deploy, a merged pull request. At most 10 inside the range. A range is cut to the figure. Needs figure_series_v1; otherwise they become marks (at most three).",
      ),
    start: z.string().datetime().optional(),
    step_seconds: z.number().int().min(1).max(86400).optional(),
    points: z
      .array(samplePoint)
      .min(2)
      .max(5000)
      .optional()
      .describe("Raw samples from a range query. Tellagen puts them on an even grid of at most max_points."),
    events: z
      .array(z.object({ at: z.union([z.string(), z.number()]), label: text(1, 48) }).strict())
      .max(10)
      .optional()
      .describe("Events by time, such as a deploy or a rollback. Converted to marks. At most three may fall inside the range."),
    marks: trendBase.shape.marks.describe("Marks by index into series, when you already know the indexes. Use events with points."),
    max_points: z.number().int().min(2).max(MAX_TREND_POINTS).optional().describe("Most points to keep. Default 240."),
    reduce: z
      .enum(["mean", "max", "min", "last"])
      .optional()
      .describe("How samples that share a step combine. Default mean. Use max for error rate or latency spikes so the peak survives."),
    precision: z.number().int().min(1).max(12).optional().describe("Significant digits to keep. Default 4."),
    max: positive.optional(),
    threshold: thresholdSchema.optional(),
    source: trendSourceSchema.optional(),
  })
  .strict();

const tableInput = z
  .object({
    type: z.literal("table"),
    title: z.string().max(80).optional(),
    columns: z.array(z.object({ label: text(1, 80) }).strict()).min(1).max(6),
    rows: z
      .array(z.object({ cells: z.array(z.union([z.string(), z.number()])) }).strict())
      .min(1)
      .max(12),
  })
  .strict();

/** A number as a tool returns it: a JSON number or a numeric string. */
const measured = z.union([z.number(), z.string()]);

/** A histogram, either as the contract has it or as cumulative le buckets. */
const histogramInput = z
  .object({
    type: z.literal("histogram"),
    title: blockText(80).optional(),
    unit: blockText(12).optional(),
    edges: histogramBase.shape.edges.optional().describe("Bucket edges. Send with before and after. Or send buckets instead."),
    before: histogramBase.shape.before.optional(),
    after: histogramBase.shape.after.optional(),
    buckets: z
      .array(
        z
          .object({
            le: measured.describe('The upper bound, as the le label of a Prometheus bucket: a number, or "+Inf" for the last one'),
            before: measured.describe("Cumulative count of the before window at this le (observations <= le)"),
            after: measured.describe("Cumulative count of the after window at this le"),
          })
          .strict(),
      )
      .min(2)
      .max(61)
      .optional()
      .describe("Cumulative bucket counts of two equal windows, one entry per le, as sum by (le) (increase(..._bucket[window])) returns them. Tellagen turns them into edges and one count per bucket."),
    lower_edge: z
      .number()
      .finite()
      .min(0)
      .max(MAX_ABS)
      .optional()
      .describe("With buckets: where the first bucket starts. Default 0."),
    overflow: z
      .enum(["reject", "drop"])
      .optional()
      .describe('With buckets: what to do with observations above the last finite le (the +Inf bucket). A histogram has no open bucket. Default reject; drop leaves them out and says so in notes.'),
    threshold: thresholdSchema.optional(),
    source: trendSourceSchema.optional(),
  })
  .strict();

/** Change roles of change_refs, mapped to the three marks a run history draws. */
const ROLE_TO_MARK: Record<string, (typeof RUN_MARK_CHANGES)[number]> = {
  regression: "regression",
  fix: "fix",
  change: "change",
  regression_source: "regression",
  first_bad: "regression",
  rollback: "change",
  last_good: "change",
  verified_by: "change",
  context: "change",
};

const runMarkInput = z
  .object({
    between: runMarkSchema.shape.between.optional(),
    sha: blockText(64)
      .optional()
      .describe("The commit of the change. Without between, the mark goes before the first run built from this sha."),
    change_ref: z
      .enum(Object.keys(ROLE_TO_MARK) as [string, ...string[]])
      .describe("regression, fix or change. A change_refs role is accepted too: regression_source and first_bad become regression, fix stays fix, any other role becomes change."),
    at: rfc3339.optional(),
    title: blockText(80).optional(),
  })
  .strict();

/** One workflow run as the GitHub Actions REST API or gh run list --json returns it. */
const githubRunInput = z
  .object({
    id: z.union([z.number(), z.string()]).optional(),
    databaseId: z.union([z.number(), z.string()]).optional(),
    run_number: z.number().int().optional(),
    number: z.number().int().optional(),
    head_sha: z.string().optional(),
    headSha: z.string().optional(),
    conclusion: z.string().nullable().optional(),
    status: z.string().nullable().optional(),
    run_started_at: z.string().optional(),
    startedAt: z.string().optional(),
    created_at: z.string().optional(),
    createdAt: z.string().optional(),
    event: z.string().optional(),
    html_url: z.string().optional(),
    url: z.string().optional(),
    job: z.string().optional().describe("The failing job, from the run's jobs list. GitHub's run list does not carry it."),
  })
  .passthrough();

const runHistoryInput = z
  .object({
    type: z.literal("run_history"),
    title: blockText(80).optional(),
    repo: repoField.optional(),
    branch: blockText(80).optional(),
    runs: runHistoryBase.shape.runs.optional().describe("2 to 30 runs, oldest first. Or send github_runs instead."),
    github_runs: z
      .array(githubRunInput)
      .min(2)
      .max(30)
      .optional()
      .describe("Workflow runs exactly as the GitHub Actions list returns them (REST or gh run list --json). Tellagen maps each to a run and puts them oldest first."),
    runs_not_shown: runHistoryBase.shape.runs_not_shown,
    marks: z.array(runMarkInput).max(4).optional(),
    span: runSpanSchema.optional(),
  })
  .strict();

const diffInput = z
  .object({
    type: z.literal("diff"),
    title: blockText(80).optional(),
    path: diffBase.shape.path,
    repo: repoField.optional(),
    ref: diffBase.shape.ref,
    at: rfc3339.optional(),
    additions: diffBase.shape.additions,
    deletions: diffBase.shape.deletions,
    hunks: diffBase.shape.hunks.optional().describe("1 to 6 hunks, at most 12 changed lines in all. Or send patch instead."),
    patch: z
      .string()
      .max(200_000)
      .optional()
      .describe(
        "A unified diff, as the patch of a GitHub commit or pull request file. A change of 12 or fewer changed lines is sent whole. A longer one needs select_hunks.",
      ),
    select_hunks: z
      .array(z.number().int().min(1))
      .max(MAX_SELECTED_HUNKS)
      .optional()
      .describe("With patch: the numbers (1 is the first @@ header) of the hunks the claim cites, in file order, when the change has more than 12 changed lines."),
  })
  .strict();


const logMarkSchema = z
  .object({
    contains: z.string().min(1).max(200).optional().describe("Marks every line that holds this text (case does not count)"),
    field: z
      .object({ key: z.string().min(1).max(MAX_LOG_FIELD_KEY), value: z.string().min(1).max(MAX_LOG_FIELD_VALUE) })
      .strict()
      .optional()
      .describe("Marks every line whose JSON or logfmt field, or whose stream label, has this value, for example company_id 578"),
    relation: z.enum(["matches_event", "context", "unrelated"]),
    note: blockText(MAX_LOG_NOTE).optional().describe("Why the line is what its relation says, for example Company 578, 11 hours after the event"),
  })
  .strict()
  .refine((mark) => mark.contains !== undefined || mark.field !== undefined, { message: "send contains or field" });

const logLinesInput = z
  .object({
    type: z.literal("log_lines"),
    title: blockText(80).optional(),
    query: z.string().max(2000).optional().describe("The LogQL that ran. It becomes source.query so the page can open it in Grafana Explore."),
    datasource: blockText(80).optional().describe("The Grafana data source uid or name the query ran against"),
    kind: blockText(80).optional().describe("Defaults to logql when query is sent"),
    from: rfc3339.optional().describe("Start of the range the query searched. Defaults to the start of the run window."),
    to: rfc3339.optional().describe("End of the range. Defaults to the end of the run window, or now for an open one."),
    streams: z
      .unknown()
      .optional()
      .describe("The streams of a Loki result, as returned: [{stream: {labels}, values: [[time, line], ...]}]. The whole Loki response body is accepted too."),
    entries: z
      .array(z.record(z.unknown()))
      .max(5000)
      .optional()
      .describe("Or a flat list of entries: [{timestamp, line, labels}], as the Grafana log tools return them."),
    matched: logCount
      .optional()
      .describe("How many lines the query matched in the range, when it is more than you send (the query had a limit). Defaults to the number of lines you send."),
    scanned: logCount.optional().describe("How many lines the query looked at (query_loki_stats entries). Always send it with matched 0."),
    event_at: rfc3339.optional().describe("The moment of the event, so the page can say how far a line is from it"),
    match: z
      .array(z.string().min(1).max(200))
      .max(8)
      .optional()
      .describe("Terms that show the event. Lines that hold one are marked matches_event and come first."),
    marks: z
      .array(logMarkSchema)
      .max(12)
      .optional()
      .describe("Mark lines by text or by a field: lines of another tenant, company or request are unrelated, with a note that says why. The first mark that fits a line wins."),
    field_keys: z
      .array(z.string().min(1).max(MAX_LOG_FIELD_KEY))
      .max(MAX_LOG_FIELDS)
      .optional()
      .describe("The fields to show on each line, in order. Without it the builder takes up to six from the line and its labels."),
  })
  .strict();

/** What tellagen_build_figure accepts. */
export const figureInputSchema = z.discriminatedUnion("type", [
  statsInput,
  compareBase,
  trendInput,
  tableInput,
  checksBase,
  changesBase,
  rangeOverlapBase,
  histogramInput,
  runHistoryInput,
  diffInput,
  logLinesInput,
]);

export type FigureInput = z.infer<typeof figureInputSchema>;

/** The four figure types whose fields the tool listing leaves to the guide. */
export const GUIDE_ONLY_FIGURE_TYPES = ["range_overlap", "histogram", "run_history", "diff", "log_lines"] as const;

/**
 * The figure as tellagen_build_figure lists it. The six original types carry
 * their full schema; the four newer ones only their type, so the listing stays
 * small (their fields are in the figure guide). buildFigure checks every type
 * in full with figureInputSchema and names each bad field.
 */
export const figureToolInputSchema = z.discriminatedUnion("type", [
  statsInput,
  compareBase,
  trendInput,
  tableInput,
  checksBase,
  changesBase,
  z
    .object({ type: z.enum(GUIDE_ONLY_FIGURE_TYPES) })
    .passthrough()
    .describe(
      "range_overlap, histogram, run_history, diff or log_lines, with the fields in resource://tellagen/figure-guide. Checked in full when the tool runs.",
    ),
]);

export type BuildFigureInput = {
  placement: FigurePlacement;
  figure: unknown;
  slot?: "summary";
  anchor?: string;
  postmortem?: boolean;
};

export type BuildFigureResult =
  | {
      ok: true;
      type: string;
      placement: FigurePlacement;
      block: Record<string, unknown>;
      summary: string;
      notes: string[];
      use: string;
    }
  | { ok: false; issues: string[] };

const issuesOf = (error: z.ZodError): string[] =>
  error.issues.map((issue) => {
    const path = issue.path.join(".");
    return path ? `${path}: ${issue.message}` : issue.message;
  });

/**
 * Checks one block against the contract, including the rules that span
 * fields. Returns the problems, empty when the block is valid.
 */
export function validateBlock(block: unknown): string[] {
  const parsed = timelineBlockSchema.safeParse(block);
  if (!parsed.success) return issuesOf(parsed.error);
  const b = parsed.data;
  const issues: string[] = [];
  if (b.slot && b.anchor) issues.push("slot: send slot or anchor, not both");
  if (b.type === "trend") {
    if ((b.start === undefined) !== (b.step_seconds === undefined)) {
      issues.push("start: send start and step_seconds together, or neither");
    }
    const points = trendPointCount(b);
    for (const [k, m] of (b.marks ?? []).entries()) {
      if (m.i >= points) {
        issues.push(`marks.${k}.i: ${m.i} is past the end of series, which has ${points} values`);
      }
    }
  }
  if (b.type === "table") {
    for (const [k, row] of b.rows.entries()) {
      if (row.cells.length !== b.columns.length) {
        issues.push(`rows.${k}.cells: ${row.cells.length} cells for ${b.columns.length} columns, one cell per column`);
      }
    }
  }
  if (b.type === "changes") {
    for (const [k, row] of b.rows.entries()) {
      if (row.from === undefined && row.to === undefined) {
        issues.push(`rows.${k}: send from, to, or both`);
      }
    }
  }
  for (const issue of figureRuleIssues(b)) {
    issues.push(`${issue.path.length > 0 ? issue.path.join(".") : "figure"}: ${issue.message}`);
  }
  return issues;
}

const roundSig = (v: number, digits: number): number => Number(v.toPrecision(digits));

const median = (xs: number[]): number => {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

type TrendInput = z.infer<typeof trendInput>;

type Built = { block: Record<string, unknown>; notes: string[] } | { issues: string[] };

type Reduce = "mean" | "max" | "min" | "last";

/** The even grid of the samples of one series: its first time, the step and the number of steps. */
type Grid = { t0: number; step: number; count: number };

function gridOf(raw: RawSample[], stepSeconds: number | undefined, maxPoints: number | undefined): Grid | { issue: string } {
  const t0 = Math.floor(raw[0]!.t);
  const span = raw[raw.length - 1]!.t - t0;
  if (span <= 0) return { issue: "the samples all share one time" };
  const limit = Math.min(MAX_TREND_POINTS, maxPoints ?? 240);
  const spacing = Math.max(1, Math.round(median(raw.slice(1).map((p, i) => p.t - raw[i]!.t).filter((d) => d > 0))));
  const step = Math.max(stepSeconds ?? spacing, Math.ceil(span / (limit - 1)));
  if (step > 86400) return { issue: `the range is too long for ${limit} points at one day or less per step. Send a shorter range.` };
  return { t0, step, count: Math.floor(span / step) + 1 };
}

/** The first series on its grid, with the notes about skipped samples and filled steps. */
function gridValues(raw: RawSample[], grid: Grid, combine: Reduce, digits: number, notes: string[], what = ""): number[] {
  const values = bucketValues(raw, grid.t0, grid.step, grid.count, combine, true);
  const filled = fillGaps(values);
  if (filled > 0) {
    notes.push(`${filled} empty step${filled === 1 ? "" : "s"}${what} were filled with a straight line between neighbours. Say so in the step if it matters.`);
    if (filled / grid.count > 0.2) notes.push("More than a fifth of the steps were filled. Check the query range and step before you rely on this chart.");
  }
  if (raw.length !== grid.count) {
    notes.push(`${raw.length} samples${what} became ${grid.count} points at ${grid.step} s, combined with ${combine}.`);
  }
  return (values as number[]).map((v) => roundSig(v, digits));
}

/**
 * The series of a Prometheus range result on one grid: the first series is the
 * one with the highest peak and sets the grid; up to seven more follow by
 * peak, each only when it has values over the whole grid. Names come from the
 * legend template and the labels of the result.
 */
function prometheusSeriesOf(
  input: TrendInput,
  digits: number,
  notes: string[],
): { series: Array<{ name: string; labels?: Record<string, string>; values: number[] }>; grid: Grid } | { issues: string[] } {
  const read = readPrometheus(input.prometheus as Parameters<typeof readPrometheus>[0]);
  const skipped = read.reduce((sum, s) => sum + s.skipped, 0);
  if (skipped > 0) notes.push(`${skipped} sample${skipped === 1 ? "" : "s"} had no usable time or value and were skipped.`);
  const usable = read
    .filter((s) => s.samples.length >= 2 && s.samples[s.samples.length - 1]!.t > s.samples[0]!.t)
    .map((s) => ({ ...s, peak: peakOf(s.samples.map((p) => p.v)) }));
  const unusable = read.length - usable.length;
  if (unusable > 0) notes.push(`${unusable} series had fewer than two samples at different times and were left out.`);
  if (usable.length === 0) return { issues: ["prometheus: no series has two samples with a time and a value"] };
  usable.sort((a, b) => b.peak - a.peak);

  const combine = input.reduce ?? "mean";
  const grid = gridOf(usable[0]!.samples, input.step_seconds, input.max_points);
  if ("issue" in grid) return { issues: [`prometheus: ${grid.issue}`] };
  const kept: Array<{ labels: Record<string, unknown> | undefined; values: number[] }> = [
    { labels: usable[0]!.labels, values: gridValues(usable[0]!.samples, grid, combine, digits, notes, " of the first series") },
  ];
  const passedOver: string[] = [];
  for (const candidate of usable.slice(1)) {
    if (kept.length === MAX_TREND_SERIES) break;
    const aligned = alignedSeries(candidate.samples, grid.t0, grid.step, grid.count, combine);
    if ("why" in aligned) {
      passedOver.push(aligned.why);
      continue;
    }
    kept.push({ labels: candidate.labels, values: aligned.values.map((v) => roundSig(v, digits)) });
  }
  if (passedOver.length > 0) {
    notes.push(`${passedOver.length} series were left out because each ${[...new Set(passedOver)].join(" or ")}. Build a figure of its own for one that matters.`);
  }
  const tooMany = usable.length - kept.length - passedOver.length;
  if (tooMany > 0) notes.push(`A trend holds ${MAX_TREND_SERIES} series: the ${tooMany} with the lowest peaks were left out.`);

  let labelsChanged = false;
  const labels = kept.map((s) => {
    const result = seriesLabels(s.labels);
    labelsChanged ||= result.changed;
    return result.labels;
  });
  if (labelsChanged) {
    notes.push(`Labels were kept as Tellagen takes them: on one line, at most ${MAX_TREND_SERIES_LABELS} a series by name, a value cut to ${MAX_TREND_LABEL_VALUE} characters.`);
  }
  const names = legendNames(labels, input.legend);
  const series = kept.map((s, i) => ({
    name: names[i]!,
    ...(Object.keys(labels[i]!).length > 0 ? { labels: labels[i] } : {}),
    values: s.values,
  }));
  return { series, grid };
}

/** Events by time placed as marks at the step nearest to each. */
function marksOfEvents(
  events: NonNullable<TrendInput["events"]>,
  grid: Grid,
  notes: string[],
): Array<{ i: number; label: string }> | { issues: string[] } {
  const placed: Array<{ i: number; label: string }> = [];
  for (const e of events) {
    const at = toSeconds(e.at);
    const i = at === null ? -1 : Math.round((at - grid.t0) / grid.step);
    if (i < 0 || i >= grid.count) {
      notes.push(`The event "${e.label}" falls outside the range and was left out.`);
      continue;
    }
    placed.push({ i, label: e.label });
  }
  if (placed.length > 3) {
    return { issues: [`events: ${placed.length} events fall inside the range, and a trend carries at most three marks. Keep the ones that explain the shape.`] };
  }
  return placed.sort((a, b) => a.i - b.i);
}

/** Annotations by time, cut to the range of the figure; the ones outside it are left out. */
function annotationsOf(
  annotations: NonNullable<TrendInput["annotations"]>,
  grid: Grid,
  notes: string[],
): Array<Record<string, unknown>> | { issues: string[] } {
  const from = grid.t0;
  const to = grid.t0 + (grid.count - 1) * grid.step;
  const out: Array<{ at: number; end?: number; text: string; source: string }> = [];
  const issues: string[] = [];
  annotations.forEach((annotation, i) => {
    const at = toSeconds(annotation.at);
    const end = annotation.end === undefined ? undefined : toSeconds(annotation.end);
    if (at === null) return issues.push(`annotations.${i}.at: is not a time`);
    if (end === null) return issues.push(`annotations.${i}.end: is not a time`);
    if (end !== undefined && end <= at) return issues.push(`annotations.${i}.end: must be after at`);
    const text = annotation.text.trim();
    if ((end ?? at) < from || at > to) {
      notes.push(`The annotation "${text}" falls outside the range and was left out.`);
      return;
    }
    const start = Math.max(at, from);
    let stop = end === undefined ? undefined : Math.min(end, to);
    if (start !== at || stop !== end) notes.push(`The annotation "${text}" was cut to the range of the figure.`);
    if (stop !== undefined && stop <= start) stop = undefined;
    out.push({ at: start, ...(stop !== undefined ? { end: stop } : {}), text, source: annotation.source ?? "other" });
  });
  if (issues.length > 0) return { issues };
  if (out.length > MAX_TREND_ANNOTATIONS) {
    return { issues: [`annotations: ${out.length} annotations fall inside the range, and a trend carries at most ${MAX_TREND_ANNOTATIONS}. Keep the ones that explain the shape.`] };
  }
  return out
    .sort((a, b) => a.at - b.at)
    .map((a) => ({ at: isoTime(a.at), ...(a.end !== undefined ? { end: isoTime(a.end) } : {}), text: a.text, source: a.source }));
}

function buildTrend(input: TrendInput): Built {
  const notes: string[] = [];
  const digits = input.precision ?? 4;
  const { points, events, series, start, step_seconds, marks, max_points, reduce, precision, prometheus, legend, annotations, ...rest } = input;
  void precision;
  void legend;

  const given = [points && "points", series && "series", prometheus && "prometheus"].filter(Boolean);
  if (given.length > 1) {
    return { issues: [`${given[0]}: send ${given.join(" or ")}, not both`] };
  }
  if (given.length === 0) {
    return { issues: ["points: send points (raw samples with times), prometheus (a range result) or series (values on an even grid)"] };
  }
  let block: Record<string, unknown>;
  let grid: Grid | undefined;
  if (series) {
    if (events && events.length > 0) {
      return { issues: ["events: events need points to place them in time. With series, send marks by index."] };
    }
    const named = hasNamedSeries(series);
    const values = named
      ? (series as Array<{ name: string; labels?: Record<string, string>; values: number[] }>).map((s) => ({ ...s, name: s.name.trim(), values: s.values.map((v) => roundSig(v, digits)) }))
      : (series as number[]).map((v) => roundSig(v, digits));
    block = {
      ...rest,
      series: values,
      ...(start !== undefined ? { start } : {}),
      ...(step_seconds !== undefined ? { step_seconds } : {}),
      ...(marks ? { marks } : {}),
    };
    if (start !== undefined && step_seconds !== undefined) {
      grid = { t0: Date.parse(start) / 1000, step: step_seconds, count: trendPointCount(block) };
    }
  } else if (prometheus) {
    const built = prometheusSeriesOf(input, digits, notes);
    if ("issues" in built) return built;
    grid = built.grid;
    block = { ...rest, series: built.series, start: isoTime(grid.t0), step_seconds: grid.step, ...(marks ? { marks } : {}) };
  } else {
    // Raw samples: sort, drop what has no usable time or value, then put them on an even grid.
    const raw = points!
      .map((p) => ({ t: toSeconds(p.t), v: toValue(p.v) }))
      .filter((p): p is RawSample => p.t !== null && p.v !== null)
      .sort((a, b) => a.t - b.t);
    const dropped = points!.length - raw.length;
    if (dropped > 0) notes.push(`${dropped} sample${dropped === 1 ? "" : "s"} had no usable time or value and were skipped.`);
    if (raw.length < 2) return { issues: ["points: at least two samples with a time and a value are needed"] };
    const found = gridOf(raw, step_seconds, max_points);
    if ("issue" in found) return { issues: [`points: ${found.issue}`] };
    grid = found;
    block = {
      ...rest,
      series: gridValues(raw, grid, reduce ?? "mean", digits, notes),
      start: isoTime(grid.t0),
      step_seconds: grid.step,
      ...(marks ? { marks } : {}),
    };
  }

  if (events && events.length > 0) {
    if (marks && marks.length > 0) return { issues: ["marks: send events or marks, not both"] };
    const placed = marksOfEvents(events, grid!, notes);
    if ("issues" in placed) return placed;
    if (placed.length > 0) block.marks = placed;
  }
  if (annotations && annotations.length > 0) {
    if (!grid) {
      return { issues: ["annotations: need a time axis. Send points or prometheus, or series with start and step_seconds."] };
    }
    const placed = annotationsOf(annotations, grid, notes);
    if ("issues" in placed) return placed;
    if (placed.length > 0) block.annotations = placed;
  }
  if (block.marks !== undefined && (block.marks as unknown[]).length === 0) delete block.marks;
  if (prometheus && hasNamedSeries(block.series)) {
    // The builder picked the series, so it drops the lowest ones until the block fits.
    const series = block.series as unknown[];
    const before = series.length;
    while (series.length > 1 && storedJsonBytes(block) > MAX_TREND_BYTES_SENT) series.pop();
    if (series.length < before) {
      notes.push(`A trend is at most ${MAX_TREND_BYTES} bytes, so the ${before - series.length} series with the lowest peaks were left out. Send fewer points (max_points) to keep more series.`);
    }
  }
  return { block, notes };
}


type StatsInput = z.infer<typeof statsInput>;

/**
 * Stats with a sparkline for each item that came with points: the samples in
 * time order, brought down to at most 60 at an even step from the first to the
 * last, and the time they span. Every value of the sparkline is a sample that
 * was sent: nothing is averaged or made up.
 */
function buildStats(input: StatsInput): Built {
  const notes: string[] = [];
  const issues: string[] = [];
  const items = input.items.map((item, index) => {
    const { points, ...rest } = item;
    if (points === undefined) return rest;
    if (rest.spark !== undefined) {
      issues.push(`items.${index}.points: send points or spark, not both`);
      return rest;
    }
    const raw = points
      .map((p) => ({ t: toSeconds(p.t), v: toValue(p.v) }))
      .filter((p): p is { t: number; v: number } => p.t !== null && p.v !== null)
      .sort((a, b) => a.t - b.t);
    const skipped = points.length - raw.length;
    if (skipped > 0 && raw.length >= MIN_STATS_SPARK_VALUES) {
      notes.push(
        `${skipped} sample${skipped === 1 ? "" : "s"} of "${item.label}" had no usable time or value and ${skipped === 1 ? "was" : "were"} skipped. The sparkline shows the other samples side by side, so it does not show the gap. Say so in the step if it matters.`,
      );
    }
    if (raw.length < MIN_STATS_SPARK_VALUES) {
      notes.push(`"${item.label}" has ${raw.length} usable sample${raw.length === 1 ? "" : "s"}, and a sparkline needs at least ${MIN_STATS_SPARK_VALUES}, so the tile has none.`);
      return rest;
    }
    let kept = raw;
    if (raw.length > MAX_STATS_SPARK_VALUES) {
      kept = Array.from({ length: MAX_STATS_SPARK_VALUES }, (_, i) => raw[Math.round((i * (raw.length - 1)) / (MAX_STATS_SPARK_VALUES - 1))]!);
      notes.push(`The sparkline of "${item.label}" shows ${MAX_STATS_SPARK_VALUES} of its ${raw.length} samples, at an even step from the first to the last.`);
    }
    const span = Math.round(kept[kept.length - 1]!.t - kept[0]!.t);
    const spark: Record<string, unknown> = { values: kept.map((p) => roundSig(p.v, 4)) };
    if (span >= MIN_STATS_SPARK_WINDOW_SECONDS && span <= MAX_STATS_SPARK_WINDOW_SECONDS) spark.window_seconds = span;
    return { ...rest, spark };
  });
  if (issues.length > 0) return { issues };
  return { block: { ...input, items }, notes };
}

const toMeasured = (v: number | string): number | null => {
  const n = typeof v === "number" ? v : Number(v.trim());
  return typeof v === "string" && v.trim() === "" ? null : Number.isFinite(n) ? n : null;
};

const toBound = (le: number | string): number | null => {
  if (typeof le === "string" && /^\+?inf$/i.test(le.trim())) return Number.POSITIVE_INFINITY;
  if (le === Number.POSITIVE_INFINITY) return le;
  return toMeasured(le);
};

type HistogramInput = z.infer<typeof histogramInput>;

/**
 * A histogram from cumulative le buckets: the edges are the lower edge and the
 * finite bounds, and the count of a bucket is the cumulative count at its
 * bound less the one below it. Observations above the last finite bound have
 * no bucket to go in; they are rejected unless overflow is drop.
 */
function buildHistogram(input: HistogramInput): Built {
  const { buckets, lower_edge, overflow, edges, before, after, ...rest } = input;
  if (buckets && (edges || before || after)) {
    return { issues: ["buckets: send buckets, or edges with before and after, not both"] };
  }
  if (!buckets) {
    if (!edges || !before || !after) {
      return { issues: ["edges: send edges with before and after (one count per bucket), or send buckets (cumulative counts per le)"] };
    }
    return { block: { ...rest, edges, before, after }, notes: [] };
  }

  const notes: string[] = [];
  const parsed: Array<{ le: number; before: number; after: number; at: number }> = [];
  const issues: string[] = [];
  for (const [i, bucket] of buckets.entries()) {
    const le = toBound(bucket.le);
    const b = toMeasured(bucket.before);
    const a = toMeasured(bucket.after);
    if (le === null) issues.push(`buckets.${i}.le: must be a number or +Inf`);
    if (b === null) issues.push(`buckets.${i}.before: must be a number`);
    if (a === null) issues.push(`buckets.${i}.after: must be a number`);
    if (le !== null && b !== null && a !== null) parsed.push({ le, before: b, after: a, at: i });
  }
  if (issues.length > 0) return { issues };
  parsed.sort((x, y) => x.le - y.le);
  for (let i = 1; i < parsed.length; i += 1) {
    if (parsed[i]!.le === parsed[i - 1]!.le) return { issues: [`buckets.${parsed[i]!.at}.le: ${parsed[i]!.le} is sent twice`] };
  }
  const finite = parsed.filter((p) => Number.isFinite(p.le));
  const open = parsed.find((p) => !Number.isFinite(p.le));
  if (finite.length < 2) return { issues: ["buckets: at least two buckets with a finite le are needed"] };
  if (finite.length > 60) return { issues: [`buckets: ${finite.length} finite buckets; a histogram has at most 60. Query a coarser set of buckets.`] };

  const lower = lower_edge ?? 0;
  if (lower >= finite[0]!.le) {
    return { issues: [`lower_edge: ${lower} must be below the first le (${finite[0]!.le})`] };
  }
  if (lower_edge === undefined) notes.push(`The first bucket starts at 0 (lower_edge) and ends at ${finite[0]!.le}.`);

  const counts = { before: [] as number[], after: [] as number[] };
  for (const key of ["before", "after"] as const) {
    const top = Math.max(1, ...parsed.map((p) => Math.abs(p[key])));
    const noise = top * 1e-9;
    let previous = 0;
    for (const p of finite) {
      let count = p[key] - previous;
      if (count < 0) {
        if (-count > noise) {
          return { issues: [`buckets.${p.at}.${key}: cumulative counts must not go down as le grows (${p[key]} after ${previous})`] };
        }
        count = 0;
      }
      counts[key].push(Number(count.toPrecision(12)));
      previous = p[key];
    }
    if (open) {
      const above = open[key] - previous;
      if (above > noise) {
        if (overflow !== "drop") {
          return {
            issues: [
              `buckets: ${Number(above.toPrecision(12))} ${key} observations are above the last finite le (${finite[finite.length - 1]!.le}), in the +Inf bucket. A histogram has no open bucket: query a higher bucket, or set overflow to drop to leave them out and say so in the step.`,
            ],
          };
        }
        notes.push(`${Number(above.toPrecision(12))} ${key} observations above ${finite[finite.length - 1]!.le} (the +Inf bucket) were left out. Say so in the step.`);
      } else if (above < -noise) {
        return { issues: [`buckets.${open.at}.${key}: the +Inf count is below the count at the last finite le`] };
      }
    }
  }

  const block: Record<string, unknown> = {
    ...rest,
    edges: [lower, ...finite.map((p) => p.le)],
    before: counts.before,
    after: counts.after,
  };
  notes.push(`${buckets.length} cumulative buckets became ${finite.length} bucket counts per window.`);
  return { block, notes };
}

type RunHistoryInput = z.infer<typeof runHistoryInput>;
type GithubRun = z.infer<typeof githubRunInput>;

const GITHUB_RESULTS: Record<string, (typeof RUN_RESULTS)[number]> = {
  success: "success",
  failure: "failure",
  timed_out: "failure",
  startup_failure: "failure",
  cancelled: "cancelled",
};
const GITHUB_UNFINISHED = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);

const webUrl = (value: string | undefined): string | undefined => {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.hostname.startsWith("api.") ? value : undefined;
  } catch {
    return undefined;
  }
};

function runFromGithub(run: GithubRun, i: number): { run?: Record<string, unknown>; issue?: string; mapped?: string } {
  const number = run.run_number ?? run.number;
  const id = run.id ?? run.databaseId;
  const ref = number !== undefined ? `#${number}` : id !== undefined ? String(id) : "";
  if (!ref) return { issue: `github_runs.${i}: needs run_number or id` };
  const conclusion = (run.conclusion ?? "").trim().toLowerCase();
  const status = (run.status ?? "").trim().toLowerCase();
  let result: string | undefined;
  let mapped: string | undefined;
  if (conclusion === "") {
    if (status === "" || GITHUB_UNFINISHED.has(status)) result = "pending";
  } else {
    result = GITHUB_RESULTS[conclusion];
    if (result && conclusion !== result) mapped = `${ref} ${conclusion} is drawn as ${result}`;
  }
  if (!result) {
    const what = conclusion || status;
    return { issue: `github_runs.${i}.conclusion: "${what}" has no run_history result (success, failure, cancelled, pending). Leave the run out, or send runs yourself.` };
  }
  const out: Record<string, unknown> = { ref, result };
  const sha = run.head_sha ?? run.headSha;
  if (sha) out.sha = sha;
  const at = run.run_started_at ?? run.startedAt ?? run.created_at ?? run.createdAt;
  if (at) out.at = at;
  if (run.event) out.trigger = run.event;
  if (run.job) out.job = run.job;
  const url = webUrl(run.html_url) ?? webUrl(run.url);
  if (url) out.url = url;
  return { run: out, mapped };
}

/** A run history, from runs or from the GitHub Actions run list; marks may be placed by sha. */
function buildRunHistory(input: RunHistoryInput): Built {
  const { github_runs, runs, marks, ...rest } = input;
  if (github_runs && runs) return { issues: ["runs: send runs or github_runs, not both"] };
  if (!github_runs && !runs) return { issues: ["runs: send runs (oldest first) or github_runs (as GitHub lists them)"] };
  const notes: string[] = [];
  let list: Array<Record<string, unknown>>;
  if (github_runs) {
    const issues: string[] = [];
    const mapped: string[] = [];
    list = [];
    for (const [i, run] of github_runs.entries()) {
      const out = runFromGithub(run, i);
      if (out.issue) issues.push(out.issue);
      if (out.mapped) mapped.push(out.mapped);
      if (out.run) list.push(out.run);
    }
    if (issues.length > 0) return { issues };
    if (mapped.length > 0) notes.push(`${mapped.join("; ")}.`);
    if (list.every((run) => typeof run.at === "string" && Number.isFinite(Date.parse(run.at as string)))) {
      const sorted = [...list].sort((a, b) => Date.parse(a.at as string) - Date.parse(b.at as string));
      if (sorted.some((run, i) => run !== list[i])) notes.push("The runs were put oldest first by their start time.");
      list = sorted;
    } else {
      notes.push("Some runs have no start time, so they are kept in the order sent. Runs must be oldest first.");
    }
  } else {
    list = runs!.map((run) => ({ ...run }));
  }

  const outMarks: Array<Record<string, unknown>> = [];
  for (const [k, mark] of (marks ?? []).entries()) {
    const change = ROLE_TO_MARK[mark.change_ref]!;
    if (change !== mark.change_ref) notes.push(`marks.${k}: change_ref ${mark.change_ref} is drawn as ${change}.`);
    let between = mark.between;
    if (!between) {
      const sha = mark.sha?.trim().toLowerCase();
      if (!sha) return { issues: [`marks.${k}: send between (two neighbouring run refs) or the sha of the change`] };
      const first = list.findIndex((run) => {
        const runSha = typeof run.sha === "string" ? run.sha.trim().toLowerCase() : "";
        return runSha !== "" && (runSha.startsWith(sha) || sha.startsWith(runSha));
      });
      if (first <= 0) {
        return {
          issues: [
            first === 0
              ? `marks.${k}.sha: the first run is already built from ${mark.sha}, so there is no run before it. Send between, or add the run before it.`
              : `marks.${k}.sha: no run is built from ${mark.sha}. Send between with the two runs the change falls between.`,
          ],
        };
      }
      between = [String(list[first - 1]!.ref), String(list[first]!.ref)];
    }
    const out: Record<string, unknown> = { between, change_ref: change };
    if (mark.sha) out.sha = mark.sha;
    if (mark.at) out.at = mark.at;
    if (mark.title) out.title = mark.title;
    outMarks.push(out);
  }

  const block: Record<string, unknown> = { ...rest, runs: list };
  if (outMarks.length > 0) block.marks = outMarks;
  return { block, notes };
}

type DiffInput = z.infer<typeof diffInput>;

/** What the server that will take the figure accepts. */
export type FigureOptions = {
  /** The server lists figure_extras_v1: a stats title, more than 4 stats and runs_not_shown. */
  figureExtras?: boolean;
  /** The server lists stat_sparklines_v1: a stats item may carry a spark. */
  statSparklines?: boolean;
  /** The server lists figure_limits_v1: a compare row may carry a limit. */
  figureLimits?: boolean;
  /** The server lists diff_lines_v1: a diff may carry unchanged lines and line numbers. */
  diffLines?: boolean;
  /** The server lists log_lines_v1: it takes a log_lines figure. */
  logLines?: boolean;
  /** The server lists figure_series_v1: a trend may carry several named series, threshold steps, annotations and a Grafana unit id. */
  figureSeries?: boolean;
  /** The window of the run, the default range of a log_lines figure. */
  window?: RunWindow;
  /** The clock, for the end of an open window. */
  now?: Date;
};

/**
 * The hunks of a diff, from a unified patch or as the agent wrote them. A
 * server without diff_lines_v1 gets only + and - lines, with no numbers.
 */
function buildDiff(input: DiffInput, options: FigureOptions): Built {
  const { patch, hunks, select_hunks: selectHunks, ...rest } = input;
  const diffLines = options.diffLines === true;
  if (patch !== undefined && hunks) return { issues: ["patch: send patch or hunks, not both"] };
  if (patch === undefined && selectHunks) return { issues: ["select_hunks: only with patch"] };
  const notes: string[] = [];
  let out: DiffLine[][];
  if (patch === undefined) {
    if (!hunks) return { issues: ["hunks: send hunks (at most 12 changed lines) or patch (a unified diff)"] };
    out = hunks;
    if (!diffLines && hasDiffLineDetail(out)) {
      out = withoutDiffLineDetail(out);
      notes.push("Unchanged lines and line numbers were left out: this Tellagen does not list diff_lines_v1 in server_capabilities.");
    }
  } else {
    if (patch.split(/\r?\n/).filter((line) => line.startsWith("diff --git ")).length > 1) {
      return { issues: [`patch: holds more than one file. Send the patch of ${input.path} only.`] };
    }
    const built = diffHunksFromPatch(patch, { diffLines, selectHunks });
    if ("issues" in built) return built;
    out = built.hunks;
    notes.push(...built.notes);
  }
  notes.push(...diffShapeAdvice(out, input.additions, input.deletions));
  return { block: { ...rest, hunks: out }, notes };
}


type LogLinesInput = z.infer<typeof logLinesInput>;

/**
 * A log_lines block from the result of a Loki query. The builder reads the
 * lines, parses the level, keeps at most 8 (the ones that show the event
 * first), and counts what is left out. Counts and times come from the result
 * or from what the agent sent; a range the agent did not send is the run
 * window, and the notes say so.
 */
function buildLogLines(input: LogLinesInput, options: FigureOptions): Built {
  const { streams, entries: rawEntries, query, datasource, kind, from, to, matched, scanned, event_at, match, marks, field_keys, ...rest } = input;
  const notes: string[] = [];
  const read = readLogEntries({ streams, entries: rawEntries });
  if (read.issues.length > 0) return { issues: read.issues.slice(0, 8) };
  if (streams === undefined && rawEntries === undefined) {
    return {
      issues: [
        "streams: send the streams of the Loki result, or entries, even for a query with no result (an empty list, with matched 0, scanned, from and to).",
      ],
    };
  }

  const eventMs = event_at === undefined ? undefined : Date.parse(event_at);
  const selection = selectLogLines(read.entries, {
    match,
    marks,
    fieldKeys: field_keys,
    eventAt: eventMs,
  });
  notes.push(...selection.notes);
  const total = selection.total;
  // Values beyond the input cap were counted, not kept: they are matches too.
  const overflow = read.overflow;
  if (overflow > 0) {
    notes.push(`The result held ${total + overflow} lines; only the first ${total} were read. The rest are counted in matched and lines_not_shown.`);
  }
  const matchedCount = matched ?? total + overflow;
  if (matched === undefined) {
    notes.push(
      `matched is the ${total + overflow} lines you sent. If the query had a limit and more lines matched, send matched with the real count.`,
    );
  } else if (matched < total + overflow) {
    return { issues: [`matched: ${matched} is below the ${total + overflow} lines you sent. Send the number the query matched in the range.`] };
  }

  const source: Record<string, string> = {};
  if (query !== undefined && query.trim() !== "") source.query = redactLogText(query.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, " "));
  if (datasource !== undefined && datasource.trim() !== "") source.datasource = datasource;
  if (kind !== undefined && kind.trim() !== "") source.kind = kind;
  else if (source.query !== undefined) source.kind = "logql";

  let rangeFrom = from;
  let rangeTo = to;
  const window = options.window;
  if (window !== undefined && (rangeFrom === undefined || rangeTo === undefined)) {
    const used: string[] = [];
    if (rangeFrom === undefined) {
      rangeFrom = window.from;
      used.push("from");
    }
    if (rangeTo === undefined) {
      rangeTo = windowEnd(window, options.now);
      used.push("to");
    }
    notes.push(
      `${used.join(" and ")} ${used.length === 1 ? "was" : "were"} set to the run window because you sent none. If the query ran over another range, send from and to.`,
    );
  }
  if (rangeFrom !== undefined) source.from = rangeFrom;
  if (rangeTo !== undefined) source.to = rangeTo;
  if (window !== undefined && rangeFrom !== undefined && rangeTo !== undefined && (from !== undefined || to !== undefined)) {
    const start = Date.parse(rangeFrom);
    const end = Date.parse(rangeTo);
    const lowest = Date.parse(window.baseline_from ?? window.from);
    const highest = window.to === undefined ? Number.POSITIVE_INFINITY : Date.parse(window.to);
    if (Number.isFinite(start) && Number.isFinite(end) && (start < lowest || end > highest)) {
      notes.push(
        "The range reaches outside the run window and its baseline. Search for the cause inside the window; if the signal really starts outside it, send window_suggestion with the result.",
      );
    }
  }

  const lines = selection.lines;
  if (matchedCount > 0 && lines.length === 0) {
    return { issues: ["streams: the result holds no usable line, but matched is above 0. Send the lines the query returned."] };
  }
  const block: Record<string, unknown> = { ...rest, matched: matchedCount };
  if (Object.keys(source).length > 0) block.source = source;
  if (scanned !== undefined) block.scanned = scanned;
  if (event_at !== undefined) block.event_at = event_at;
  block.lines = lines;
  const notShown = matchedCount - lines.length;
  if (notShown > 0) block.lines_not_shown = notShown;
  if (matchedCount === 0 && scanned === undefined) {
    return {
      issues: [
        "scanned: send how many lines the query looked at (for example from query_loki_stats) with matched 0. An empty result without the range and the count is not proof.",
      ],
    };
  }
  if (lines.some((line) => line.relation === "unrelated")) {
    notes.push("A line marked unrelated is not proof: never use its text as the quote of a finding.");
  }
  if (lines.length > 0 && lines.every((line) => line.relation === undefined) && match === undefined && marks === undefined) {
    notes.push("No line is marked. Send match terms for the lines that show the event, and marks for a line of another tenant, company or request, so a reader can tell proof from noise.");
  }
  return { block, notes };
}

/**
 * A diff block as a server without diff_lines_v1 takes it: no unchanged lines
 * and no line numbers. Any other block is returned as it is.
 */
export function withoutDiffLineDetailInBlock(block: unknown): { block: unknown; stripped: boolean } {
  if (typeof block !== "object" || block === null || Array.isArray(block)) return { block, stripped: false };
  const record = block as Record<string, unknown>;
  if (record.type !== "diff" || !Array.isArray(record.hunks)) return { block, stripped: false };
  const hunks = record.hunks.map((hunk) => (Array.isArray(hunk) ? hunk : [])) as DiffLine[][];
  if (!hasDiffLineDetail(hunks)) return { block, stripped: false };
  return { block: { ...record, hunks: withoutDiffLineDetail(hunks) }, stripped: true };
}

/**
 * A stats or run_history block as a server without figure_extras_v1 takes it:
 * no stats title, at most four stats and no runs_not_shown. Any other block is
 * returned as it is. `what` names each thing that was left out.
 */
export function withoutFigureExtrasInBlock(block: unknown): { block: unknown; what: string[] } {
  if (typeof block !== "object" || block === null || Array.isArray(block)) return { block, what: [] };
  const record = { ...(block as Record<string, unknown>) };
  const what: string[] = [];
  if (record.type === "stats") {
    if (record.title !== undefined) {
      delete record.title;
      what.push("the title");
    }
    if (Array.isArray(record.items) && record.items.length > MAX_STATS_TILES) {
      what.push(`${record.items.length - MAX_STATS_TILES} figures after the fourth`);
      record.items = record.items.slice(0, MAX_STATS_TILES);
    }
  } else if (record.type === "run_history" && record.runs_not_shown !== undefined) {
    delete record.runs_not_shown;
    what.push("runs_not_shown");
  }
  return what.length > 0 ? { block: record, what } : { block, what };
}

/**
 * A stats block as a server without stat_sparklines_v1 takes it: no `spark` on
 * an item. Any other block is returned as it is. `what` says what was left out.
 */
export function withoutStatSparklinesInBlock(block: unknown): { block: unknown; what: string[] } {
  if (typeof block !== "object" || block === null || Array.isArray(block)) return { block, what: [] };
  const record = block as Record<string, unknown>;
  if (record.type !== "stats" || !Array.isArray(record.items)) return { block, what: [] };
  let count = 0;
  const items = record.items.map((item) => {
    if (typeof item !== "object" || item === null || !("spark" in item)) return item;
    count += 1;
    const { spark: _spark, ...rest } = item as Record<string, unknown>;
    return rest;
  });
  if (count === 0) return { block, what: [] };
  return { block: { ...record, items }, what: [count === 1 ? "the sparkline of 1 number" : `the sparklines of ${count} numbers`] };
}

/**
 * A compare block as a server without figure_limits_v1 takes it: no `limit`
 * on a row. A row that had only a limit has no before then, so `unusable` is
 * true and the figure cannot be sent. Any other block is returned as it is.
 */
export function withoutFigureLimitsInBlock(block: unknown): { block: unknown; what: string[]; unusable: boolean } {
  if (typeof block !== "object" || block === null || Array.isArray(block)) return { block, what: [], unusable: false };
  const record = block as Record<string, unknown>;
  if (record.type !== "compare" || !Array.isArray(record.rows) || !record.rows.some((row) => typeof row === "object" && row !== null && "limit" in row)) {
    return { block, what: [], unusable: false };
  }
  let unusable = false;
  const rows = record.rows.map((row) => {
    if (typeof row !== "object" || row === null) return row;
    const { limit: _limit, ...rest } = row as Record<string, unknown>;
    if (rest.before === undefined) unusable = true;
    return rest;
  });
  return { block: { ...record, rows }, what: ["the row limits"], unusable };
}

/** Whether a block is a log_lines figure. */
export function isLogLinesBlock(block: unknown): boolean {
  return typeof block === "object" && block !== null && (block as { type?: unknown }).type === "log_lines";
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const describe = (block: Record<string, unknown>): string => {
  switch (block.type) {
    case "trend": {
      const points = trendPointCount(block);
      const marks = (block.marks as unknown[] | undefined)?.length ?? 0;
      const at = block.step_seconds ? ` at ${block.step_seconds} s` : "";
      if (!usesFigureSeries(block)) return `trend of ${points} points${at} with ${plural(marks, "mark")}`;
      const series = hasNamedSeries(block.series) ? (block.series as Array<{ name: string }>) : [];
      const names = series.length > 0 ? `${series.length} series (${series.map((s) => s.name).join(", ")}) of ` : "";
      const steps = (block.thresholds as unknown[] | undefined)?.length ?? 0;
      const annotations = (block.annotations as unknown[] | undefined)?.length ?? 0;
      return `trend of ${names}${points} points${at} with ${plural(marks, "mark")}, ${plural(steps, "threshold step")} and ${plural(annotations, "annotation")}`;
    }
    case "compare":
      return `compare with ${(block.rows as unknown[]).length} row${(block.rows as unknown[]).length === 1 ? "" : "s"}`;
    case "stats": {
      const items = block.items as Array<Record<string, unknown>>;
      const sparks = items.filter((item) => item.spark !== undefined).length;
      return `stats with ${items.length} number${items.length === 1 ? "" : "s"}${sparks > 0 ? `, ${sparks} with a sparkline` : ""}`;
    }
    case "table":
      return `table of ${(block.rows as unknown[]).length} rows by ${(block.columns as unknown[]).length} columns`;
    case "checks":
      return `checks with ${(block.items as unknown[]).length} items`;
    case "range_overlap": {
      // For the agent only: Tellagen computes and draws the overlap itself.
      const rows = block.rows as Array<{ from: number; to: number }>;
      const from = Math.max(...rows.map((r) => r.from));
      const to = Math.min(...rows.map((r) => r.to));
      const unit = typeof block.unit === "string" ? ` ${block.unit}` : "";
      return `range_overlap of ${rows.length} rows; ${from <= to ? `they overlap from ${from} to ${to}${unit}` : "they do not all overlap"}`;
    }
    case "histogram": {
      const total = (key: string) => Number((block[key] as number[]).reduce((a, c) => a + c, 0).toPrecision(12));
      return `histogram of ${(block.edges as unknown[]).length - 1} buckets, ${total("before")} observations before and ${total("after")} after`;
    }
    case "run_history": {
      const runs = block.runs as Array<{ result: string }>;
      const count = (result: string) => runs.filter((r) => r.result === result).length;
      const marks = (block.marks as unknown[] | undefined)?.length ?? 0;
      return `run_history of ${runs.length} runs (${count("success")} passed, ${count("failure")} failed, ${count("cancelled")} cancelled, ${count("pending")} pending) with ${plural(marks, "mark")}`;
    }
    case "diff": {
      const lines = (block.hunks as DiffLine[][]).flat();
      const changed = lines.filter((l) => l.op !== "context").length;
      const context = lines.length - changed;
      const numbered = lines.some((l) => l.old_no !== undefined || l.new_no !== undefined);
      return `diff of ${block.path} at ${block.ref}: +${block.additions} -${block.deletions} in the whole change, ${plural(changed, "changed line")} shown${context > 0 ? ` with ${plural(context, "unchanged line")}` : ""}${numbered ? " and line numbers" : ""}`;
    }
    case "log_lines": {
      const lines = (block.lines as LogLine[] | undefined) ?? [];
      const counts = relationCounts(lines);
      const marked = [
        counts.matches_event > 0 ? `${counts.matches_event} matching the event` : "",
        counts.context > 0 ? `${counts.context} context` : "",
        counts.unrelated > 0 ? `${counts.unrelated} unrelated` : "",
      ].filter((part) => part !== "");
      const scanned = typeof block.scanned === "number" ? ` of ${block.scanned} scanned` : "";
      return `log_lines: ${block.matched} lines matched${scanned}, ${plural(lines.length, "line")} shown${marked.length > 0 ? ` (${marked.join(", ")})` : ""}`;
    }
    default:
      return `changes with ${(block.rows as unknown[]).length} rows`;
  }
};

/**
 * Turns the numbers an agent already read from a tool result into a figure
 * Tellagen accepts. It reshapes and checks. It has no data source of its own
 * and never makes up a value.
 */
export function buildFigure(input: BuildFigureInput, options: FigureOptions = {}): BuildFigureResult {
  const parsed = figureInputSchema.safeParse(input.figure);
  if (!parsed.success) return { ok: false, issues: issuesOf(parsed.error) };
  const figure = parsed.data;

  if (input.placement === "step_figure") {
    if (!(STEP_FIGURE_TYPES as readonly string[]).includes(figure.type)) {
      return {
        ok: false,
        issues: [`type: a step figure is ${STEP_FIGURE_TYPES.join(", ")}. A ${figure.type} block is a timeline block, so use placement "timeline_block" or pick one of those.`],
      };
    }
    if (input.slot || input.anchor || input.postmortem !== undefined) {
      return { ok: false, issues: ["slot: slot, anchor and postmortem place a block on a timeline event. A step figure has no placement."] };
    }
  }

  const notes: string[] = [];
  let block: Record<string, unknown>;
  const take = (built: Built): BuildFigureResult | null => {
    if ("issues" in built) return { ok: false, issues: built.issues };
    block = built.block;
    notes.push(...built.notes);
    return null;
  };
  if (figure.type === "trend") {
    const failed = take(buildTrend(figure));
    if (failed) return failed;
  } else if (figure.type === "stats") {
    const failed = take(buildStats(figure));
    if (failed) return failed;
  } else if (figure.type === "histogram") {
    const failed = take(buildHistogram(figure));
    if (failed) return failed;
  } else if (figure.type === "run_history") {
    const failed = take(buildRunHistory(figure));
    if (failed) return failed;
  } else if (figure.type === "diff") {
    const failed = take(buildDiff(figure, options));
    if (failed) return failed;
  } else if (figure.type === "log_lines") {
    if (options.logLines !== true) {
      return {
        ok: false,
        issues: [
          `type: this Tellagen does not list ${LOG_LINES_CAPABILITY} in server_capabilities, so it would drop a log_lines figure. Show the log evidence as a checks or stats figure, and put the lines in the finding's evidence_summary.`,
        ],
      };
    }
    const failed = take(buildLogLines(figure, options));
    if (failed) return failed;
  } else if (figure.type === "table") {
    block = {
      ...figure,
      rows: figure.rows.map((r) => ({ cells: r.cells.map((c) => (typeof c === "number" ? String(c) : c)) })),
    };
  } else {
    block = { ...figure };
  }
  block = Object.fromEntries(Object.entries(block!).filter(([, v]) => v !== undefined));
  if (block.type === "trend") {
    if (options.figureSeries !== true) {
      const stripped = withoutFigureSeriesInBlock(block);
      if (stripped.what.length > 0) {
        block = stripped.block as Record<string, unknown>;
        notes.push(
          `Left out ${stripped.what.join(" and ")}: this Tellagen does not list ${FIGURE_SERIES_CAPABILITY} in server_capabilities, so it takes one series. Name the others in the step, or show them in a compare figure.`,
        );
      }
    }
    if (!usesFigureSeries(block)) {
      // A trend of one unnamed series prints its unit as text, so a Grafana unit id goes as its symbol.
      const unit = withUnitAsText(block);
      if (unit.changed) {
        block = unit.block;
        notes.push(`The unit ${String(figure.type === "trend" ? figure.unit : "")} was sent as ${block.unit === undefined ? "no unit" : `"${String(block.unit)}"`}, because a trend of one unnamed series shows its unit as text.`);
      }
    }
  }
  if (options.figureExtras !== true) {
    const stripped = withoutFigureExtrasInBlock(block);
    if (stripped.what.length > 0) {
      block = stripped.block as Record<string, unknown>;
      notes.push(`Left out ${stripped.what.join(" and ")}: this Tellagen does not list ${FIGURE_EXTRAS_CAPABILITY} in server_capabilities.`);
    }
  }

  if (options.statSparklines !== true) {
    const stripped = withoutStatSparklinesInBlock(block);
    if (stripped.what.length > 0) {
      block = stripped.block as Record<string, unknown>;
      notes.push(`Left out ${stripped.what.join(" and ")}: this Tellagen does not list ${STAT_SPARKLINES_CAPABILITY} in server_capabilities.`);
    }
  }

  if (options.figureLimits !== true) {
    const stripped = withoutFigureLimitsInBlock(block);
    if (stripped.what.length > 0) {
      if (stripped.unusable) {
        return {
          ok: false,
          issues: [`rows: this Tellagen does not list ${FIGURE_LIMITS_CAPABILITY} in server_capabilities, so a row needs before. Send the value before the change, or leave the limit out of the figure and say it in the caption.`],
        };
      }
      block = stripped.block as Record<string, unknown>;
      notes.push(`Left out ${stripped.what.join(" and ")}: this Tellagen does not list ${FIGURE_LIMITS_CAPABILITY} in server_capabilities.`);
    }
  }

  if (input.placement === "timeline_block") {
    if (input.slot) block.slot = input.slot;
    if (input.anchor) block.anchor = input.anchor;
    if (input.postmortem !== undefined) block.postmortem = input.postmortem;
  }

  const issues = validateBlock(block);
  if (issues.length > 0) return { ok: false, issues };

  if (input.placement === "step_figure") {
    const bytes = new TextEncoder().encode(JSON.stringify(block)).length;
    const limit = maxStepFigureBytes(block.type, block);
    if (bytes > limit) {
      return {
        ok: false,
        issues: [`figure: ${bytes} bytes; a step figure holds at most ${limit}. Send fewer points, runs or rows, or put it on a timeline event.`],
      };
    }
  }

  return {
    ok: true,
    type: String(block.type),
    placement: input.placement,
    block,
    summary: describe(block),
    notes,
    use:
      input.placement === "step_figure"
        ? "Put this object in result_summary.causal_paths[].steps[].figure. One figure per step. It needs the diagnosis structure the pickup advertises as diagnosis_structure_v1. A Tellagen older than these figure types drops a checks, range_overlap, histogram, run_history, diff or log_lines figure and says so in the completion warnings (figure_invalid)."
        : "Put this object in the blocks array of tellagen_post_timeline_event or tellagen_update_timeline_event. An update replaces the whole array, so send every block you want to keep.",
  };
}
