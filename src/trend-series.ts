/**
 * A trend of several series (figure_series_v1): named series with the labels
 * of the query result they came from, threshold steps, annotations on the time
 * axis and a Grafana unit id. A Tellagen that lists figure_series_v1 in
 * server_capabilities takes this shape. Any other Tellagen takes one unnamed
 * series of numbers, so withoutFigureSeriesInBlock turns the shape back into
 * that one.
 *
 * The limits mirror the Tellagen API's own trend validation, which stays the
 * source of truth.
 */

/** The server takes several series, threshold steps, annotations and a Grafana unit id on a trend. */
export const FIGURE_SERIES_CAPABILITY = "figure_series_v1";

export const MAX_TREND_SERIES = 8;
export const MAX_TREND_SERIES_NAME = 80;
export const MAX_TREND_SERIES_LABELS = 10;
export const MAX_TREND_LABEL_KEY = 64;
export const MAX_TREND_LABEL_VALUE = 160;
export const MAX_TREND_THRESHOLDS = 4;
export const MAX_TREND_ANNOTATIONS = 10;
export const MAX_TREND_ANNOTATION_TEXT = 80;
/** The most JSON one trend block takes. Eight series of 500 points fit only with short numbers. */
export const MAX_TREND_BYTES = 40_960;
/**
 * The bytes the builder leaves free under MAX_TREND_BYTES. Tellagen measures
 * the block it stores, which can spell a value a little longer than the block
 * that was sent (a time with an offset is stored in UTC, for example), so the
 * builder and the check stop this much short of the limit.
 */
export const TREND_BYTES_MARGIN = 256;
/** The most bytes a trend may take as this server measures it. */
export const MAX_TREND_BYTES_SENT = MAX_TREND_BYTES - TREND_BYTES_MARGIN;
/** A mark label of the older shape. */
const MAX_MARK_LABEL = 48;
const MAX_MARKS = 3;
/** The share of filled steps above which a series is not drawn beside the first one. */
const MAX_FILLED_SHARE = 0.2;

/** Grafana unit ids that Tellagen reads as that unit on a figure_series_v1 trend. */
export const GRAFANA_UNITS = ["percent", "percentunit", "bytes", "decbytes", "s", "ms", "reqps", "short"] as const;
export const THRESHOLD_TONES = ["warning", "critical"] as const;
export const ANNOTATION_SOURCES = ["alert", "github", "timeline", "grafana", "other"] as const;

export type GrafanaUnit = (typeof GRAFANA_UNITS)[number];
export type ThresholdTone = (typeof THRESHOLD_TONES)[number];
export type AnnotationSource = (typeof ANNOTATION_SOURCES)[number];

export type TrendSeries = { name: string; labels?: Record<string, string>; values: number[] };
export type ThresholdStep = { from: number; tone: ThresholdTone };
export type TrendAnnotation = { at: string; end?: string; text: string; source: AnnotationSource };

export const isGrafanaUnit = (unit: unknown): unit is GrafanaUnit =>
  typeof unit === "string" && (GRAFANA_UNITS as readonly string[]).includes(unit);

/* ------------------------------------------------------------------ */
/* Times, values and text                                             */
/* ------------------------------------------------------------------ */

/** An ISO time, or Unix time in seconds or milliseconds (also as a numeric string), in seconds. */
export const toSeconds = (t: string | number): number | null => {
  if (typeof t === "number") {
    if (!Number.isFinite(t)) return null;
    return t >= 1e11 ? t / 1000 : t;
  }
  const trimmed = t.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return toSeconds(Number(trimmed));
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? null : ms / 1000;
};

/** A sample value: a number or a numeric string. Null, a blank string and NaN have no value. */
export const toValue = (v: number | string | null | undefined): number | null => {
  if (v === null || v === undefined) return null;
  // Number("") is 0: a blank string is a sample with no value, not a zero.
  if (typeof v === "string" && v.trim() === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

/** RFC 3339 in UTC, without the milliseconds when there are none. */
export const isoTime = (seconds: number): string =>
  new Date(Math.round(seconds * 1000)).toISOString().replace(/\.000Z$/, "Z");

/** Control characters, separators, bidirectional controls and the spaces Tellagen refuses in a name. */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u00a0\u2007\u202f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

/** One line: unsafe characters become spaces, runs of spaces become one. */
export const oneLine = (value: string): string => value.replace(UNSAFE, " ").replace(/\s+/g, " ").trim();

const chars = (value: string): string[] => [...value];

/** At most max characters (code points), cut at the end. */
export const cutChars = (value: string, max: number): string => {
  const list = chars(value);
  return list.length <= max ? value : list.slice(0, max).join("").trimEnd();
};

const formatNumber = (n: number): string => String(Number(n.toPrecision(6)));

/* ------------------------------------------------------------------ */
/* Labels and legend names                                            */
/* ------------------------------------------------------------------ */

/**
 * The labels of a query result as a series keeps them: on one line, sorted by
 * name, a name of at most 64 characters, a value cut to 160, at most 10.
 * `changed` says that a label was left out or cut.
 */
export function seriesLabels(metric: Record<string, unknown> | undefined): { labels: Record<string, string>; changed: boolean } {
  const labels: Record<string, string> = Object.create(null) as Record<string, string>;
  let changed = false;
  if (!metric) return { labels: {}, changed };
  const keys = Object.keys(metric).sort();
  let kept = 0;
  for (const key of keys) {
    const raw = metric[key];
    const name = oneLine(key);
    const value = typeof raw === "string" ? oneLine(raw) : "";
    if (name === "" || value === "" || chars(name).length > MAX_TREND_LABEL_KEY || name in labels || kept === MAX_TREND_SERIES_LABELS) {
      changed = true;
      continue;
    }
    const cut = cutChars(value, MAX_TREND_LABEL_VALUE);
    if (cut !== value) changed = true;
    labels[name] = cut;
    kept += 1;
  }
  return { labels: { ...labels }, changed };
}

/** The labels the way Grafana names a series with no legend: metric{key="value", ...}. */
export function labelSet(labels: Record<string, string>, place: number): string {
  const metric = labels.__name__ ?? "";
  const parts = Object.keys(labels)
    .filter((key) => key !== "__name__")
    .sort()
    .map((key) => `${key}=${JSON.stringify(labels[key])}`);
  if (parts.length > 0) return `${metric}{${parts.join(", ")}}`;
  if (metric !== "") return metric;
  return `Series ${place + 1}`;
}

const LEGEND_LABELS = ["host", "instance"];

/** A Grafana legend template filled from labels: {{host}} becomes the host. A missing label is empty. */
export function fillLegend(template: string, labels: Record<string, string>): string {
  return oneLine(template.replace(/\{\{\s*([^{}\s]+)\s*\}\}/g, (_, key: string) => labels[key] ?? ""));
}

/**
 * The name of each series. With a legend template, the template; without
 * one, {{host}} when every series has a host, else {{instance}} when every one
 * has an instance, else the label set. A name that comes out empty, or that two
 * series share, falls back to the label set, and then to a number. Every name
 * is at most 80 characters.
 */
export function legendNames(labelsList: Array<Record<string, string>>, legend?: string): string[] {
  let template = legend?.trim() ? legend : undefined;
  if (template === undefined) {
    const key = LEGEND_LABELS.find((label) => labelsList.every((labels) => (labels[label] ?? "") !== ""));
    if (key) template = `{{${key}}}`;
  }
  let names = labelsList.map((labels, i) => {
    const filled = template === undefined ? "" : fillLegend(template, labels);
    return filled !== "" ? filled : labelSet(labels, i);
  });
  if (template !== undefined && new Set(names).size !== names.length) {
    names = labelsList.map((labels, i) => labelSet(labels, i));
  }
  const seen = new Set<string>();
  return names.map((base) => {
    let name = cutChars(base, MAX_TREND_SERIES_NAME);
    for (let n = 2; seen.has(name); n += 1) {
      const suffix = ` #${n}`;
      name = cutChars(base, MAX_TREND_SERIES_NAME - suffix.length) + suffix;
    }
    seen.add(name);
    return name;
  });
}

/* ------------------------------------------------------------------ */
/* Prometheus range results                                           */
/* ------------------------------------------------------------------ */

export type RawSample = { t: number; v: number };
export type RawSeries = { labels: Record<string, unknown> | undefined; samples: RawSample[]; skipped: number };

/**
 * The list of series of a Prometheus range result: the result array itself,
 * `{ result }`, or the whole answer `{ data: { result } }`.
 */
export function prometheusResultList(input: unknown): unknown {
  if (Array.isArray(input)) return input;
  if (typeof input !== "object" || input === null) return input;
  const record = input as Record<string, unknown>;
  if (Array.isArray(record.result)) return record.result;
  const data = record.data;
  if (typeof data === "object" && data !== null && Array.isArray((data as Record<string, unknown>).result)) {
    return (data as Record<string, unknown>).result;
  }
  return input;
}

/** A [time, value] pair, or the same as an object. A pair with no time is skipped like one with no value. */
type SampleInput = Array<string | number | null> | { t: string | number; v: string | number | null };

/** Each series of the result with its samples in time order. A sample with no time or value is skipped. */
export function readPrometheus(result: Array<{ metric?: Record<string, unknown>; values: SampleInput[] }>): RawSeries[] {
  return result.map((series) => {
    const samples = series.values
      .map((sample) => {
        const [t, v] = Array.isArray(sample) ? sample : [sample.t, sample.v];
        return { t: typeof t === "string" || typeof t === "number" ? toSeconds(t) : null, v: toValue(v) };
      })
      .filter((s): s is RawSample => s.t !== null && s.v !== null)
      .sort((a, b) => a.t - b.t);
    return { labels: series.metric, samples, skipped: series.values.length - samples.length };
  });
}

/* ------------------------------------------------------------------ */
/* Putting samples on an even grid                                    */
/* ------------------------------------------------------------------ */

export type Reduce = "mean" | "max" | "min" | "last";

/**
 * The samples on the grid t0, t0 + step, ... (count steps). Samples that share
 * a step combine with reduce. With clamp, a sample before or after the grid
 * goes to its first or last step; without, it is left out.
 */
export function bucketValues(samples: RawSample[], t0: number, step: number, count: number, reduce: Reduce, clamp: boolean): Array<number | null> {
  const buckets: number[][] = Array.from({ length: count }, () => []);
  for (const p of samples) {
    const at = Math.round((p.t - t0) / step);
    if (!clamp && (at < 0 || at >= count)) continue;
    buckets[Math.min(count - 1, Math.max(0, at))]!.push(p.v);
  }
  return buckets.map((b) => {
    if (b.length === 0) return null;
    if (reduce === "max") return Math.max(...b);
    if (reduce === "min") return Math.min(...b);
    if (reduce === "last") return b[b.length - 1]!;
    return b.reduce((a, c) => a + c, 0) / b.length;
  });
}

/** Fills each empty step between two steps with a value on a straight line, in place. Returns how many it filled. */
export function fillGaps(values: Array<number | null>): number {
  let filled = 0;
  let previous = -1;
  for (let i = 0; i < values.length; i += 1) {
    if (values[i] === null) continue;
    if (previous >= 0 && i - previous > 1) {
      const a = values[previous]!;
      const b = values[i]!;
      for (let k = previous + 1; k < i; k += 1) {
        values[k] = a + ((b - a) * (k - previous)) / (i - previous);
        filled += 1;
      }
    }
    previous = i;
  }
  return filled;
}

/**
 * A series beside the first one, on the first one's grid. It must have a value
 * at the first and the last step (a trend has no gaps at its ends) and no more
 * than a fifth of its steps filled. Otherwise it says why it is left out.
 */
export function alignedSeries(samples: RawSample[], t0: number, step: number, count: number, reduce: Reduce): { values: number[] } | { why: string } {
  const values = bucketValues(samples, t0, step, count, reduce, false);
  if (values[0] === null || values[count - 1] === null) {
    return { why: "has samples for only part of the time of the first series" };
  }
  const filled = fillGaps(values);
  if (filled / count > MAX_FILLED_SHARE) return { why: "has more than a fifth of its steps missing" };
  return { values: values as number[] };
}

/** The highest value of a series. */
export const peakOf = (values: readonly number[]): number => values.reduce((a, b) => Math.max(a, b), -Infinity);

/* ------------------------------------------------------------------ */
/* The shape of a block                                               */
/* ------------------------------------------------------------------ */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a trend's series is the list of named series objects. */
export const hasNamedSeries = (series: unknown): series is unknown[] =>
  Array.isArray(series) && series.length > 0 && isRecord(series[0]);

const nonEmptyList = (value: unknown): boolean => Array.isArray(value) && value.length > 0;

/** Whether a block is a trend that uses a field of figure_series_v1. */
export function usesFigureSeries(block: unknown): boolean {
  if (!isRecord(block) || block.type !== "trend") return false;
  return hasNamedSeries(block.series) || nonEmptyList(block.thresholds) || nonEmptyList(block.annotations);
}

/** The number of points of a trend: of its one series, or of its first named series. */
export function trendPointCount(block: { series?: unknown }): number {
  const series = block.series;
  if (!Array.isArray(series)) return 0;
  if (hasNamedSeries(series)) {
    const values = (series[0] as { values?: unknown }).values;
    return Array.isArray(values) ? values.length : 0;
  }
  return series.length;
}

/**
 * A unit as an older Tellagen prints it: as text after the number. A Grafana
 * unit id becomes its symbol, and percentunit (0 to 1) becomes a percent, so
 * its values are multiplied by `factor`. Any other unit is kept.
 */
export function unitAsText(unit: unknown): { unit?: string; factor: number } {
  if (typeof unit !== "string") return { factor: 1 };
  switch (unit) {
    case "percent":
      return { unit: "%", factor: 1 };
    case "percentunit":
      return { unit: "%", factor: 100 };
    case "bytes":
    case "decbytes":
      return { unit: "B", factor: 1 };
    case "reqps":
      return { unit: "req/s", factor: 1 };
    case "short":
      return { factor: 1 };
  }
  return { unit, factor: 1 };
}

const scaled = (v: number, factor: number): number => (factor === 1 ? v : Number((v * factor).toPrecision(12)));

/**
 * A trend block in the older shape, unchanged values aside: the unit as text
 * (a Grafana unit id becomes its symbol). `changed` says the unit changed.
 */
export function withUnitAsText(block: Record<string, unknown>): { block: Record<string, unknown>; changed: boolean } {
  if (!isGrafanaUnit(block.unit)) return { block, changed: false };
  const { unit, factor } = unitAsText(block.unit);
  // s and ms read the same as text.
  if (unit === block.unit && factor === 1) return { block, changed: false };
  const out: Record<string, unknown> = { ...block };
  if (unit === undefined) delete out.unit;
  else out.unit = unit;
  if (factor !== 1) {
    if (Array.isArray(out.series)) out.series = (out.series as number[]).map((v) => scaled(v, factor));
    if (typeof out.max === "number") out.max = scaled(out.max, factor);
    if (isRecord(out.threshold) && typeof out.threshold.value === "number") {
      out.threshold = { ...out.threshold, value: scaled(out.threshold.value, factor) };
    }
  }
  return { block: out, changed: true };
}

const toneWord = (tone: unknown): string => (tone === "critical" ? "Critical" : "Warning");

/**
 * A trend block as a server without figure_series_v1 takes it: the first
 * series only, the critical threshold step (else the lowest one) as the
 * threshold line, the annotations as marks (at most three in all), and a
 * Grafana unit id as text. Any other block is returned as it is. `what` names
 * each thing that was left out or changed.
 */
export function withoutFigureSeriesInBlock(block: unknown): { block: unknown; what: string[] } {
  if (!usesFigureSeries(block)) return { block, what: [] };
  let out: Record<string, unknown> = { ...(block as Record<string, unknown>) };
  const what: string[] = [];
  if (hasNamedSeries(out.series)) {
    const series = out.series as Array<Record<string, unknown>>;
    const first = series[0]!;
    out.series = Array.isArray(first.values) ? first.values : [];
    what.push(
      series.length > 1
        ? `${series.length - 1} series after the first ("${String(first.name ?? "")}")`
        : `the series name ("${String(first.name ?? "")}")`,
    );
  }
  const { factor } = unitAsText(out.unit);
  if (nonEmptyList(out.thresholds)) {
    const steps = (out.thresholds as Array<Record<string, unknown>>).filter((s) => typeof s.from === "number");
    const chosen = steps.find((s) => s.tone === "critical") ?? steps[0];
    if (chosen && out.threshold === undefined) {
      const from = chosen.from as number;
      out.threshold = { value: from, label: `${toneWord(chosen.tone)} from ${formatNumber(scaled(from, factor))}` };
    }
    what.push(steps.length > 1 ? `${steps.length - 1} of the ${steps.length} threshold steps` : "the threshold tone");
  }
  delete out.thresholds;
  if (nonEmptyList(out.annotations)) {
    const annotations = out.annotations as Array<Record<string, unknown>>;
    const start = typeof out.start === "string" ? Date.parse(out.start) / 1000 : NaN;
    const step = typeof out.step_seconds === "number" ? out.step_seconds : NaN;
    const count = Array.isArray(out.series) ? out.series.length : 0;
    const marks = Array.isArray(out.marks) ? [...(out.marks as Array<{ i: number; label: string }>)] : [];
    let kept = 0;
    for (const annotation of annotations) {
      if (marks.length >= MAX_MARKS) break;
      const at = typeof annotation.at === "string" ? Date.parse(annotation.at) / 1000 : NaN;
      const i = Math.round((at - start) / step);
      if (!Number.isFinite(i) || i < 0 || i >= count) continue;
      marks.push({ i, label: cutChars(oneLine(String(annotation.text ?? "")), MAX_MARK_LABEL) || "Event" });
      kept += 1;
    }
    if (marks.length > 0) out.marks = marks.sort((a, b) => a.i - b.i);
    what.push(`the annotations (${kept} of ${annotations.length} kept as marks)`);
  }
  delete out.annotations;
  const unit = withUnitAsText(out);
  out = unit.block;
  if (unit.changed) what.push("the Grafana unit id (sent as text)");
  return { block: out, what };
}

/* ------------------------------------------------------------------ */
/* Size as Tellagen measures it                                       */
/* ------------------------------------------------------------------ */

/**
 * A number as Tellagen writes it: the shortest digits that read back as the
 * number, in fixed notation (Go's FormatFloat with 'f' and -1). 1e-7 is
 * 0.0000001 and 1e21 is written out in full. -0 is 0.
 */
export function fixedNumber(n: number): string {
  if (n === 0) return "0";
  const plain = String(n);
  if (!/e/i.test(plain)) return plain;
  const [mantissa, exponentText] = n.toExponential().split("e") as [string, string];
  const negative = mantissa.startsWith("-");
  const digits = mantissa.replace("-", "").replace(".", "");
  const exponent = Number(exponentText);
  let out: string;
  if (exponent < 0) {
    out = `0.${"0".repeat(-exponent - 1)}${digits}`;
  } else if (digits.length <= exponent + 1) {
    out = digits + "0".repeat(exponent + 1 - digits.length);
  } else {
    out = `${digits.slice(0, exponent + 1)}.${digits.slice(exponent + 1)}`;
  }
  return negative ? `-${out}` : out;
}

const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

/**
 * The bytes a JSON value takes as Tellagen measures a stored block: its
 * canonical JSON as PostgreSQL prints it, with one space after every comma and
 * colon between values, and numbers in fixed notation. A key with no value is
 * left out, as JSON leaves it out.
 */
export function storedJsonBytes(value: unknown): number {
  if (value === null) return 4;
  switch (typeof value) {
    case "number":
      return Number.isFinite(value) ? fixedNumber(value).length : 4;
    case "boolean":
      return value ? 4 : 5;
    case "string":
      return utf8Bytes(JSON.stringify(value));
    case "object": {
      if (Array.isArray(value)) {
        if (value.length === 0) return 2;
        // "[", the values with ", " between them, "]".
        return 2 + value.reduce((sum: number, item) => sum + storedJsonBytes(item === undefined ? null : item), 0) + 2 * (value.length - 1);
      }
      const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined && typeof v !== "function");
      if (entries.length === 0) return 2;
      // "{", each "key": value, ", " between them, "}".
      return 2 + entries.reduce((sum, [k, v]) => sum + utf8Bytes(JSON.stringify(k)) + 2 + storedJsonBytes(v), 0) + 2 * (entries.length - 1);
    }
  }
  return 0;
}
