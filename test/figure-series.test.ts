import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stepFigureSchema } from "../src/diagnosis-structure.js";
import { buildFigure, maxStepFigureBytes, validateBlock, withoutFigureSeriesInBlock } from "../src/figures.js";
import { FIGURE_GUIDE } from "../src/tools/figures.js";
import {
  fixedNumber,
  legendNames,
  MAX_TREND_BYTES,
  MAX_TREND_BYTES_SENT,
  seriesLabels,
  storedJsonBytes,
  TREND_BYTES_MARGIN,
  unitAsText,
  withUnitAsText,
} from "../src/trend-series.js";
import { createToolHarness, jsonResponse } from "./helpers/harness.js";
import { structuredSummary } from "./helpers/diagnosis-fixtures.js";

const here = dirname(fileURLToPath(import.meta.url));

// Made-up data: a range of five one-minute samples from 2026-11-02T14:00:00Z.
const T0 = Date.parse("2026-11-02T14:00:00Z") / 1000;
const at = (minute: number) => T0 + minute * 60;
const samples = (values: Array<number | null>, from = 0) =>
  values.map((v, i) => [at(from + i), v === null ? null : String(v)] as [number, string | null]);
const prom = (metric: Record<string, string>, values: Array<number | null>, from = 0) => ({ metric, values: samples(values, from) });

const threeHosts = [
  prom({ host: "db-2", job: "node" }, [40, 41, 42, 41, 40]),
  prom({ host: "db-1", job: "node" }, [61, 72, 91.4, 88, 80]),
  prom({ host: "db-3", job: "node" }, [50, 52, 55, 54, 60]),
];

type Options = Parameters<typeof buildFigure>[1];
const build = (figure: Record<string, unknown>, figureSeries = true, placement: "step_figure" | "timeline_block" = "step_figure", options: Options = {}) =>
  buildFigure({ placement, figure: { type: "trend", ...figure } }, { figureSeries, ...options });

const ok = (result: ReturnType<typeof buildFigure>) => {
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) throw new Error("not ok");
  return result;
};
const issues = (result: ReturnType<typeof buildFigure>) => (result.ok ? "" : result.issues.join("\n"));

describe("a trend of several series from a Prometheus result", () => {
  it("puts every series on one grid, the highest peak first, named by host with the labels of the result", () => {
    const result = ok(build({ title: "Memory by host", unit: "percent", prometheus: threeHosts }));
    expect(result.block.start).toBe("2026-11-02T14:00:00Z");
    expect(result.block.step_seconds).toBe(60);
    expect(result.block.series).toEqual([
      { name: "db-1", labels: { host: "db-1", job: "node" }, values: [61, 72, 91.4, 88, 80] },
      { name: "db-3", labels: { host: "db-3", job: "node" }, values: [50, 52, 55, 54, 60] },
      { name: "db-2", labels: { host: "db-2", job: "node" }, values: [40, 41, 42, 41, 40] },
    ]);
    expect(result.block.unit).toBe("percent");
    expect(result.summary).toBe("trend of 3 series (db-1, db-3, db-2) of 5 points at 60 s with 0 marks, 0 threshold steps and 0 annotations");
    expect(result.notes).toEqual([]);
  });

  it("skips NaN, +Inf and -Inf, and a series of only NaN never leads the peak order", () => {
    const result = ok(
      build({
        prometheus: [
          { metric: { host: "nan" }, values: [[at(0), "NaN"], [at(1), "NaN"], [at(2), "NaN"]] },
          { metric: { host: "odd" }, values: [[at(0), "1"], [at(1), "+Inf"], [at(2), "-Inf"], [at(3), "NaN"], [at(4), "2"]] },
          { metric: { host: "low" }, values: samples([0.5, 0.5, 0.5, 0.5, 0.5]) },
        ],
      }),
    );
    const series = result.block.series as Array<{ name: string; values: number[] }>;
    expect(series.map((s) => s.name)).toEqual(["odd", "low"]);
    // Only the first and the last sample of "odd" are numbers, so the grid has their spacing.
    expect(result.block.step_seconds).toBe(240);
    expect(series[0]!.values).toEqual([1, 2]);
    expect(series[1]!.values).toEqual([0.5, 0.5]);
    const notes = result.notes.join(" ");
    expect(notes).toContain("6 samples had no usable time or value");
    expect(notes).toContain("1 series had fewer than two samples");
  });

  it("reads the result list, {result} and the whole answer {data: {result}}", () => {
    const list = ok(build({ prometheus: threeHosts })).block;
    expect(ok(build({ prometheus: { resultType: "matrix", result: threeHosts } })).block).toEqual(list);
    expect(ok(build({ prometheus: { status: "success", data: { resultType: "matrix", result: threeHosts } } })).block).toEqual(list);
  });

  it("takes samples as {t, v} too, and skips a sample with no value", () => {
    const series = [
      { metric: { host: "a" }, values: [{ t: at(0), v: "1" }, { t: at(1), v: "2" }, { t: at(2), v: null }, { t: at(3), v: "4" }, { t: at(4), v: "5" }] },
    ];
    const result = ok(build({ prometheus: series }));
    expect((result.block.series as Array<{ values: number[] }>)[0]!.values).toEqual([1, 2, 3, 4, 5]);
    expect(result.notes.join(" ")).toContain("1 sample had no usable time or value");
    expect(result.notes.join(" ")).toContain("1 empty step");
  });

  it("names series by a legend template, and by the label set when a name is shared or empty", () => {
    const pods = [prom({ pod: "api-7", code: "500" }, [1, 9]), prom({ pod: "api-8", code: "500" }, [1, 2])];
    expect((ok(build({ prometheus: pods, legend: "{{pod}} {{ code }}" })).block.series as Array<{ name: string }>).map((s) => s.name)).toEqual([
      "api-7 500",
      "api-8 500",
    ]);
    expect((ok(build({ prometheus: pods, legend: "{{code}}" })).block.series as Array<{ name: string }>).map((s) => s.name)).toEqual([
      '{code="500", pod="api-7"}',
      '{code="500", pod="api-8"}',
    ]);
  });

  it("falls back to {{instance}}, then the label set, then a number", () => {
    expect(legendNames([{ instance: "a:9100" }, { instance: "b:9100" }])).toEqual(["a:9100", "b:9100"]);
    expect(legendNames([{ host: "a", instance: "x" }, { instance: "y" }])).toEqual(["x", "y"]);
    expect(legendNames([{ __name__: "up", job: "node" }, { __name__: "up" }, {}])).toEqual(['up{job="node"}', "up", "Series 3"]);
    expect(legendNames([{}, {}], "{{missing}}")).toEqual(["Series 1", "Series 2"]);
    expect(legendNames([{ host: "x".repeat(90) }, { host: "x".repeat(91) }])).toEqual(["x".repeat(80), `${"x".repeat(77)} #2`]);
  });

  it("keeps labels as Tellagen takes them: sorted, one line, at most 10, a value of at most 160", () => {
    const metric: Record<string, string> = { b: "two\nlines", a: "v".repeat(200), empty: "" };
    for (let i = 0; i < 12; i += 1) metric[`k${String(i).padStart(2, "0")}`] = "x";
    const { labels, changed } = seriesLabels(metric);
    expect(changed).toBe(true);
    expect(Object.keys(labels)).toEqual(["a", "b", "k00", "k01", "k02", "k03", "k04", "k05", "k06", "k07"]);
    expect(labels.a).toBe("v".repeat(160));
    expect(labels.b).toBe("two lines");
    expect(seriesLabels({ __proto__: "x", constructor: "y" } as unknown as Record<string, string>).labels).toMatchObject({ constructor: "y" });
  });

  it("keeps eight series by peak and says how many it left out", () => {
    const many = Array.from({ length: 11 }, (_, i) => prom({ host: `h${i}` }, [i, i + 1]));
    const result = ok(build({ prometheus: many }));
    const names = (result.block.series as Array<{ name: string }>).map((s) => s.name);
    expect(names).toEqual(["h10", "h9", "h8", "h7", "h6", "h5", "h4", "h3"]);
    expect(result.notes.join(" ")).toContain("the 3 with the lowest peaks were left out");
  });

  it("leaves out a series that does not cover the time of the first, or misses too many steps", () => {
    const result = ok(
      build({
        prometheus: [
          prom({ host: "full" }, [9, 9, 9, 9, 9, 9]),
          prom({ host: "late" }, [1, 1, 1], 3),
          prom({ host: "holes" }, [1, null, null, null, null, 1]),
          prom({ host: "fine" }, [2, 2, null, 2, 2, 2]),
        ],
      }),
    );
    expect((result.block.series as Array<{ name: string }>).map((s) => s.name)).toEqual(["full", "fine"]);
    const notes = result.notes.join(" ");
    expect(notes).toContain("2 series were left out");
    expect(notes).toContain("has samples for only part of the time of the first series");
    expect(notes).toContain("has more than a fifth of its steps missing");
  });

  it("refuses a result with no usable series, and a result sent with points", () => {
    expect(issues(build({ prometheus: [prom({ host: "a" }, [1])] }))).toContain("prometheus: no series has two samples");
    expect(issues(build({ prometheus: threeHosts, points: [{ t: at(0), v: 1 }, { t: at(1), v: 2 }] }))).toContain("not both");
    expect(issues(build({ prometheus: [] }))).toContain("prometheus");
  });

  it("drops the lowest series until the block fits in 40,960 bytes", () => {
    const long = (seed: number) => Array.from({ length: 500 }, (_, i) => seed + i / 1000 + 0.123456);
    const big = Array.from({ length: 8 }, (_, k) => prom({ host: `host-${k}` }, long(1000 * (k + 1))));
    const result = ok(build({ prometheus: big, precision: 10, max_points: 500 }, true, "timeline_block"));
    const kept = (result.block.series as unknown[]).length;
    expect(kept).toBeLessThan(8);
    expect(storedJsonBytes(result.block)).toBeLessThanOrEqual(MAX_TREND_BYTES_SENT);
    expect(result.notes.join(" ")).toContain(`the ${8 - kept} series with the lowest peaks were left out`);
  });
});

describe("threshold steps and annotations", () => {
  it("keeps rising steps and turns times into annotations inside the range", () => {
    const result = ok(
      build({
        prometheus: threeHosts,
        thresholds: [{ from: 80, tone: "warning" }, { from: 90, tone: "critical" }],
        annotations: [
          { at: at(2), text: "Deploy 4b7a2d1", source: "github" },
          { at: "2026-11-02T14:01:00Z", end: at(3), text: "Alert firing", source: "alert" },
          { at: at(1) * 1000, text: "Paged the owner" },
        ],
      }),
    );
    expect(result.block.thresholds).toEqual([{ from: 80, tone: "warning" }, { from: 90, tone: "critical" }]);
    expect(result.block.annotations).toEqual([
      { at: "2026-11-02T14:01:00Z", end: "2026-11-02T14:03:00Z", text: "Alert firing", source: "alert" },
      { at: "2026-11-02T14:01:00Z", text: "Paged the owner", source: "other" },
      { at: "2026-11-02T14:02:00Z", text: "Deploy 4b7a2d1", source: "github" },
    ]);
    expect(result.summary).toContain("2 threshold steps and 3 annotations");
  });

  it("leaves out an annotation outside the range and cuts a range to it", () => {
    const result = ok(
      build({
        prometheus: threeHosts,
        annotations: [
          { at: at(-30), text: "Long before", source: "timeline" },
          { at: at(-1), end: at(10), text: "Maintenance", source: "other" },
        ],
      }),
    );
    expect(result.block.annotations).toEqual([{ at: "2026-11-02T14:00:00Z", end: "2026-11-02T14:04:00Z", text: "Maintenance", source: "other" }]);
    expect(result.notes.join(" ")).toContain('The annotation "Long before" falls outside the range');
    expect(result.notes.join(" ")).toContain('The annotation "Maintenance" was cut to the range');
  });

  it("refuses steps that do not rise, a step list with threshold, a range that ends before it starts and eleven annotations", () => {
    expect(issues(build({ prometheus: threeHosts, thresholds: [{ from: 90, tone: "warning" }, { from: 80, tone: "critical" }] }))).toContain(
      "thresholds.1.from: must be above the step before (90)",
    );
    expect(issues(build({ prometheus: threeHosts, threshold: { value: 80 }, thresholds: [{ from: 70, tone: "warning" }] }))).toContain(
      "thresholds: cannot be combined with threshold",
    );
    expect(issues(build({ prometheus: threeHosts, annotations: [{ at: at(2), end: at(1), text: "x" }] }))).toContain("annotations.0.end: must be after at");
    const eleven = Array.from({ length: 11 }, (_, i) => ({ at: at(i % 5), text: `Event ${i}` }));
    expect(issues(build({ prometheus: threeHosts, annotations: eleven }))).toContain("a trend carries at most 10");
    expect(issues(build({ prometheus: threeHosts, thresholds: [{ from: 1, tone: "info" }] }))).toContain("thresholds.0.tone");
  });

  it("needs a time axis for annotations", () => {
    expect(issues(build({ series: [1, 2, 3], annotations: [{ at: at(0), text: "Deploy" }] }))).toContain("annotations: need a time axis");
  });
});

describe("named series sent on a grid", () => {
  const named = [
    { name: "db-1", labels: { host: "db-1" }, values: [1, 2, 3] },
    { name: "db-2", values: [3, 2, 1] },
  ];

  it("keeps them as they are for a server that lists figure_series_v1", () => {
    const result = ok(build({ series: named, start: "2026-11-02T14:00:00Z", step_seconds: 60 }));
    expect(result.block.series).toEqual(named);
  });

  it("names the field and the series, with the API's messages", () => {
    expect(issues(build({ series: [named[0], { ...named[1], name: "db-1" }] }))).toContain(
      "series.1.name: is the name of series[0]; every series needs its own name",
    );
    expect(issues(build({ series: [named[0], { name: "db-2", values: [1, 2] }] }))).toContain("series.1.values: needs 3 points like series[0] (got 2)");
    const nine = Array.from({ length: 9 }, (_, i) => ({ name: `s${i}`, values: [1, 2] }));
    expect(issues(build({ series: nine }))).toContain("series");
    expect(issues(build({ series: [{ name: "a", labels: { k: "v".repeat(161) }, values: [1, 2] }] }))).toContain("series.0.labels.k: at most 160 characters");
    const labels = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, "v"]));
    expect(issues(build({ series: [{ name: "a", labels, values: [1, 2] }] }))).toContain("at most 10 labels");
    expect(issues(build({ series: [{ name: " ", values: [1, 2] }] }))).toContain("series.0.name: is required");
    expect(issues(build({ series: [{ name: "a", values: [1, 2], min: 1 }] }))).toContain("series.0");
  });

  it("refuses a trend over 40,960 bytes on a timeline event and as a step figure", () => {
    const values = Array.from({ length: 500 }, (_, i) => 123456.789 + i);
    const series = Array.from({ length: 8 }, (_, k) => ({ name: `host-${k}`, values }));
    expect(issues(build({ series, precision: 12 }, true, "timeline_block"))).toContain("a trend is at most 40960 bytes");
    const small = ok(build({ series: series.slice(0, 2), precision: 12 })).block;
    expect(new TextEncoder().encode(JSON.stringify(small)).length).toBeGreaterThan(16 * 1024 - 8000);
    expect(maxStepFigureBytes("trend", small)).toBe(48 * 1024);
    expect(maxStepFigureBytes("trend", { type: "trend", series: [1, 2] })).toBe(16 * 1024);
  });
});

describe("the older shape for a server without figure_series_v1", () => {
  it("keeps the series with the highest peak, the critical step as the threshold line and annotations as marks", () => {
    const result = ok(
      build(
        {
          title: "Memory by host",
          unit: "percent",
          prometheus: threeHosts,
          thresholds: [{ from: 80, tone: "warning" }, { from: 90, tone: "critical" }],
          annotations: [
            { at: at(2), text: "Deploy 4b7a2d1 of the checkout service, the one that moved the cache", source: "github" },
            { at: at(1), end: at(3), text: "Alert firing", source: "alert" },
          ],
        },
        false,
      ),
    );
    expect(result.block).toEqual({
      type: "trend",
      title: "Memory by host",
      unit: "%",
      series: [61, 72, 91.4, 88, 80],
      start: "2026-11-02T14:00:00Z",
      step_seconds: 60,
      threshold: { value: 90, label: "Critical from 90" },
      marks: [
        { i: 1, label: "Alert firing" },
        { i: 2, label: "Deploy 4b7a2d1 of the checkout service, the one" },
      ],
    });
    const notes = result.notes.join(" ");
    expect(notes).toContain('2 series after the first ("db-1")');
    expect(notes).toContain("1 of the 2 threshold steps");
    expect(notes).toContain("the annotations (2 of 2 kept as marks)");
    expect(notes).toContain("the Grafana unit id (sent as text)");
    expect(notes).toContain("figure_series_v1");
    expect(validateBlock(result.block)).toEqual([]);
  });

  it("turns percentunit into a percent with the values times 100, and short into no unit", () => {
    const fraction = ok(build({ unit: "percentunit", prometheus: [prom({ host: "a" }, [0.25, 0.5])], thresholds: [{ from: 0.4, tone: "warning" }] }, false));
    expect(fraction.block).toMatchObject({ unit: "%", series: [25, 50], threshold: { value: 40, label: "Warning from 40" } });
    expect(unitAsText("short")).toEqual({ factor: 1 });
    expect(unitAsText("reqps")).toEqual({ unit: "req/s", factor: 1 });
    expect(unitAsText("ms/op")).toEqual({ unit: "ms/op", factor: 1 });
  });

  it("keeps at most three marks in all, the marks that were sent first", () => {
    const block = {
      type: "trend",
      series: [1, 2, 3, 4],
      start: "2026-11-02T14:00:00Z",
      step_seconds: 60,
      marks: [{ i: 0, label: "Start" }, { i: 1, label: "Deploy" }],
      annotations: [
        { at: "2026-11-02T14:02:00Z", text: "A", source: "other" },
        { at: "2026-11-02T14:03:00Z", text: "B", source: "other" },
      ],
    };
    const { block: out, what } = withoutFigureSeriesInBlock(block);
    expect((out as { marks: unknown[] }).marks).toEqual([{ i: 0, label: "Start" }, { i: 1, label: "Deploy" }, { i: 2, label: "A" }]);
    expect(what.join(" ")).toContain("1 of 2 kept as marks");
  });

  it("sends a Grafana unit id of a one-series trend as text even with the capability, because that shape prints its unit", () => {
    const result = ok(build({ unit: "reqps", points: [{ t: at(0), v: 1 }, { t: at(1), v: 2 }] }, true));
    expect(result.block.unit).toBe("req/s");
    expect(result.notes.join(" ")).toContain('sent as "req/s"');
  });

  it("says nothing about s and ms, which read the same as text", () => {
    for (const unit of ["s", "ms"]) {
      const result = ok(build({ unit, points: [{ t: at(0), v: 1 }, { t: at(1), v: 2 }] }, true));
      expect(result.block.unit).toBe(unit);
      expect(result.notes).toEqual([]);
      expect(withUnitAsText({ type: "trend", unit, series: [1, 2] }).changed).toBe(false);
    }
    const fallback = withoutFigureSeriesInBlock({ type: "trend", unit: "ms", series: [{ name: "a", values: [1, 2] }] });
    expect(fallback.what.join(" ")).not.toContain("Grafana unit id");
  });

  it("changes nothing on an older trend", () => {
    const block = { type: "trend", unit: "percent", series: [1, 2] };
    expect(withoutFigureSeriesInBlock(block)).toEqual({ block, what: [] });
  });
});

describe("the backend's own trend blocks", () => {
  const [golden] = JSON.parse(readFileSync(join(here, "fixtures", "figure-blocks", "trend-series.json"), "utf8")) as Array<Record<string, unknown>>;
  const { example: _example, ...block } = golden!;

  it("accepts the golden trend of several series as a timeline block and as a step figure", () => {
    expect(validateBlock(block)).toEqual([]);
    const parsed = stepFigureSchema.safeParse(block);
    expect(parsed.success, JSON.stringify(parsed.success ? "" : parsed.error.issues)).toBe(true);
  });

  // The rejected cases of the API's contract fixture, with its field and message.
  it.each([
    [
      { type: "trend", series: [{ name: "ci-host-1", values: [11.3, 11.4, 23.0] }, { name: "ci-host-3", values: [40, 41] }] },
      "series.1.values: needs 3 points like series[0] (got 2)",
    ],
    [{ type: "trend", series: [38, 41], threshold: { value: 80 }, thresholds: [{ from: 70, tone: "warning" }] }, "thresholds: cannot be combined with threshold; send one of them"],
    [
      {
        type: "trend",
        series: [38, 41],
        start: "2026-11-28T12:00:00Z",
        step_seconds: 60,
        annotations: [{ at: "2026-11-28T13:00:00Z", text: "Deploy", source: "github" }],
      },
      "annotations.0.at: must be inside the figure's range (2026-11-28T12:00:00Z to 2026-11-28T12:01:00Z)",
    ],
  ])("names the field and message the API names (%#)", (figure, message) => {
    expect(validateBlock(figure)).toContain(message);
    const parsed = stepFigureSchema.safeParse(figure);
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`)).toContain(message);
  });

  it("checks a mark against the points of the first series", () => {
    const figure = { type: "trend", series: [{ name: "a", values: [1, 2, 3] }], marks: [{ i: 3, label: "Late" }] };
    expect(validateBlock(figure).join(" ")).toContain("marks.0.i: 3 is past the end of series, which has 3 values");
    expect(stepFigureSchema.safeParse(figure).success).toBe(false);
  });
});

describe("the figure guide", () => {
  it("teaches several series, the legend, units, steps and annotations, and the fallback", () => {
    for (const text of ["figure_series_v1", "prometheus", "{{pod}}", "percentunit", "thresholds", "annotations", "Never send min, max, mean or last"]) {
      expect(FIGURE_GUIDE).toContain(text);
    }
  });

  it("builds the guide's example of several series", () => {
    const example = FIGURE_GUIDE.split("### trend with several series")[1]!.match(/\n {4}(\{ "type": "trend"[\s\S]*?\} \})\n/)![1]!;
    const figure = JSON.parse(example) as Record<string, unknown>;
    const result = ok(buildFigure({ placement: "step_figure", figure }, { figureSeries: true }));
    expect((result.block.series as unknown[]).length).toBe(2);
    expect(result.block.annotations).toHaveLength(1);
  });
});

describe("the tools against a server with and without figure_series_v1", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });
  afterEach(() => {
    fetchSpy.mockRestore();
  });
  const sent = (index: number) => JSON.parse(String((fetchSpy.mock.calls[index]![1] as RequestInit).body));
  const pickup = (capabilities: string[]) => jsonResponse({ run: { id: "run-1" }, request: {}, server_capabilities: capabilities });
  const named = {
    type: "trend",
    series: [
      { name: "db-1", values: [1, 2] },
      { name: "db-2", values: [2, 1] },
    ],
    start: "2026-11-02T14:00:00Z",
    step_seconds: 60,
    thresholds: [{ from: 1.5, tone: "critical" }],
  };
  const summaryWith = (figure: unknown) => {
    const summary = structuredSummary();
    (summary.causal_paths[0]!.steps[0] as Record<string, unknown>).figure = figure;
    return summary;
  };

  it("builds the shape only for a run whose context lists figure_series_v1", async () => {
    const harness = createToolHarness();
    fetchSpy.mockResolvedValueOnce(pickup(["figure_series_v1"])).mockResolvedValueOnce(pickup(["diagnosis_structure_v1"]));
    const call = async (run_id: string) =>
      harness.json(await harness.callTool("tellagen_build_figure", { placement: "step_figure", run_id, figure: { type: "trend", prometheus: threeHosts } }));
    const with_ = await call("run-1");
    expect((with_.block.series as unknown[]).length).toBe(3);
    const without = await call("run-2");
    expect(without.block.series).toEqual([61, 72, 91.4, 88, 80]);
    expect(without.notes.join(" ")).toContain("figure_series_v1");
  });

  it("asks nothing for a trend that uses no field of figure_series_v1", async () => {
    const harness = createToolHarness();
    const out = harness.json(
      await harness.callTool("tellagen_build_figure", { placement: "step_figure", run_id: "run-9", figure: { type: "trend", series: [1, 2] } }),
    );
    expect(out.ok).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("completes with the named series when the pickup lists figure_series_v1", async () => {
    const harness = createToolHarness();
    fetchSpy.mockResolvedValueOnce(pickup(["diagnosis_structure_v1", "figure_series_v1"])).mockResolvedValueOnce(jsonResponse({ run: { id: "run-1" } }));
    await harness.callTool("tellagen_pick_up_investigation", { investigation_run_id: "run-1" });
    const result = await harness.callTool("tellagen_complete_investigation", { run_id: "run-1", status: "completed", result_summary: summaryWith(named) });
    expect(sent(1).result_summary.causal_paths[0].steps[0].figure).toEqual(named);
    expect(harness.json(result).mcp_notice).toBeUndefined();
  });

  it("completes with one series and a notice when the pickup does not list it", async () => {
    const harness = createToolHarness();
    fetchSpy.mockResolvedValueOnce(pickup(["diagnosis_structure_v1"])).mockResolvedValueOnce(jsonResponse({ run: { id: "run-1" } }));
    await harness.callTool("tellagen_pick_up_investigation", { investigation_run_id: "run-1" });
    const result = await harness.callTool("tellagen_complete_investigation", { run_id: "run-1", status: "completed", result_summary: summaryWith(named) });
    expect(sent(1).result_summary.causal_paths[0].steps[0].figure).toEqual({
      type: "trend",
      series: [1, 2],
      start: "2026-11-02T14:00:00Z",
      step_seconds: 60,
      threshold: { value: 1.5, label: "Critical from 1.5" },
    });
    const notice = String(harness.json(result).mcp_notice);
    expect(notice).toContain("figure_series_v1");
    expect(notice).toContain("causal_paths[0].steps[0].figure");
  });

  it("sends a timeline block with one series unless the latest pickup listed figure_series_v1", async () => {
    const harness = createToolHarness();
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ id: 1 }))
      .mockResolvedValueOnce(pickup(["figure_series_v1"]))
      .mockResolvedValueOnce(jsonResponse({ id: 2 }));
    const before = await harness.callTool("tellagen_post_timeline_event", { incident_id: 7, title: "t", body: "b", blocks: [named] });
    expect(sent(0).blocks[0].series).toEqual([1, 2]);
    expect(harness.json(before).mcp_notice).toContain("blocks[0]");
    await harness.callTool("tellagen_pick_up_investigation", { investigation_run_id: "run-1" });
    const after = await harness.callTool("tellagen_post_timeline_event", { incident_id: 7, title: "t", body: "b", blocks: [named] });
    expect(sent(2).blocks[0]).toEqual(named);
    expect(harness.json(after).mcp_notice).toBeUndefined();
  });
});

/*
 * The size Tellagen checks is (Blocks{b}).Size() - 2 in timelineblocks: the
 * block's JSON as PostgreSQL prints it, with a space after every comma and
 * colon and numbers in fixed notation. trend-sizes.json holds that count for
 * each shape below, read from the Tellagen code. To refresh it, run this file
 * with UPDATE_TREND_SIZE_BLOCKS=<file>, measure the blocks of that file with
 * the Tellagen code and write the counts into trend-sizes.json.
 */
describe("the trend size as Tellagen counts it", () => {
  const golden = JSON.parse(readFileSync(join(here, "fixtures", "trend-sizes.json"), "utf8")) as Record<string, number>;
  // Values like a bytes metric: 8 series of 500 points around 1.07e11.
  const bytesMetric = Array.from({ length: 8 }, (_, k) =>
    prom(
      { host: `host-${k}`, job: "node" },
      Array.from({ length: 500 }, (_, i) => 107374182400 + k * 1_000_000_007 + i * 7919 + 0.5),
    ),
  );
  const tiny = Array.from({ length: 3 }, (_, k) => prom({ route: `/r${k}`, code: "500" }, Array.from({ length: 60 }, (_, i) => (i + 1 + k) * 1e-9)));
  const shapes: Record<string, () => Record<string, unknown>> = {
    review_repro: () => ok(build({ unit: "bytes", prometheus: bytesMetric, max_points: 500, precision: 12 }, true, "timeline_block")).block,
    tiny_values: () =>
      ok(
        build({
          title: "Error rate by route",
          prometheus: tiny,
          legend: "{{route}}",
          thresholds: [{ from: 1e-8, tone: "warning" }, { from: 5e-8, tone: "critical" }],
          annotations: [{ at: at(10), end: at(20), text: "Alert firing", source: "alert" }],
          source: { kind: "promql", datasource: "prometheus", query: "sum by (route) (rate(errors_total[5m]))\n/ 1", step: "1m" },
        }),
      ).block,
    unicode_labels: () =>
      ok(
        build(
          { prometheus: [prom({ host: "näide-1", zone: "eu-1" }, [1, -2.5, 3]), prom({ host: "näide-2 ✓", zone: "eu-2" }, [0, -0, 4])] },
          true,
          "timeline_block",
          {},
        ),
      ).block,
    older_shape: () => ok(build({ unit: "ms", points: samples([12.5, 19, 400.25, 33]).map(([t, v]) => ({ t, v })), events: [{ at: at(2), label: "Deploy" }] }, false)).block,
    backend_golden: () => {
      const [block] = JSON.parse(readFileSync(join(here, "fixtures", "figure-blocks", "trend-series.json"), "utf8")) as Array<Record<string, unknown>>;
      return block!;
    },
  };
  const built = Object.fromEntries(Object.entries(shapes).map(([name, make]) => [name, make()]));

  it.skipIf(!process.env.UPDATE_TREND_SIZE_BLOCKS)("writes the blocks for a refresh", () => {
    writeFileSync(process.env.UPDATE_TREND_SIZE_BLOCKS!, JSON.stringify(Object.values(built)));
    writeFileSync(`${process.env.UPDATE_TREND_SIZE_BLOCKS!}.names`, JSON.stringify(Object.keys(built)));
  });

  it.each(Object.keys(shapes))("counts %s as Tellagen does", (name) => {
    expect(golden[name], `trend-sizes.json has no count for ${name}`).toBeTypeOf("number");
    expect(storedJsonBytes(built[name])).toBe(golden[name]);
  });

  it("keeps the review's case under Tellagen's limit, with the margin free", () => {
    const block = built.review_repro!;
    expect((block.series as unknown[]).length).toBeLessThan(8);
    expect(golden.review_repro).toBeLessThanOrEqual(MAX_TREND_BYTES - TREND_BYTES_MARGIN);
    // Compact JSON undercounts it by thousands of bytes, which is how it slipped through.
    expect(golden.review_repro! - new TextEncoder().encode(JSON.stringify(block)).length).toBeGreaterThan(2000);
  });

  it("writes numbers in fixed notation, as Tellagen does", () => {
    expect(fixedNumber(1e-7)).toBe("0.0000001");
    expect(fixedNumber(-1.5e-9)).toBe("-0.0000000015");
    expect(fixedNumber(1e21)).toBe("1000000000000000000000");
    expect(fixedNumber(1.25e22)).toBe("12500000000000000000000");
    expect(fixedNumber(-0)).toBe("0");
    expect(fixedNumber(107374182400.5)).toBe("107374182400.5");
    expect(storedJsonBytes({ a: [1, 2], b: "x" })).toBe('{"a": [1, 2], "b": "x"}'.length);
    expect(storedJsonBytes({ a: undefined, b: [] })).toBe('{"b": []}'.length);
  });
});
