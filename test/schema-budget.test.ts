/**
 * Codex cuts a tool schema above 5,000 bytes down to a skeleton with no field
 * descriptions. The core tools therefore advertise a shorter shape than the one
 * they check. These tests hold the budget and keep the two from drifting apart.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Ajv2020 } from "ajv/dist/2020.js";

import { httpDefaults, TellagenClient } from "../src/client.js";
import { createServer, type CreateServerOptions } from "../src/server.js";
import { ADVERTISED, resolveRef, type Pick } from "../src/tools/advertised.js";
import { jsonResponse } from "./helpers/harness.js";

const API = "https://test.api.tellagen.com";
const BUDGET = 5_000;
const CORE = [
  "tellagen_complete_investigation",
  "tellagen_amend_investigation",
  "tellagen_post_finding",
  "tellagen_post_trace_step",
  "tellagen_build_fix_option",
  "tellagen_build_figure",
];
/** Not a tool of a diagnosis, but too large to be listed whole. */
const SHORT = [...CORE, "tellagen_submit_postmortem_runbook_candidates"];

type Schema = Record<string, any>;

let sent: Array<{ method: string; path: string; body: any }>;
const saved = { ...httpDefaults };

beforeEach(() => {
  sent = [];
  httpDefaults.baseDelayMs = 1;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    sent.push({ method: init?.method ?? "GET", path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (init?.method === "PATCH") return jsonResponse({ run: { id: "run-1", status: "completed" } });
    return jsonResponse({ code: "not_found", message: "not found" }, 404);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(httpDefaults, saved);
});

async function open(options: CreateServerOptions = {}) {
  const server = createServer(new TellagenClient({ apiUrl: API, apiKey: "tllg_test" }), { toolsets: "all", ...options });
  const mcp = new Client({ name: "budget-test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const tools = new Map((await mcp.listTools()).tools.map((tool) => [tool.name, tool.inputSchema as Schema]));
  return { mcp, tools };
}

/** The schema as Codex measures it: it adds empty properties to an object and empty items to an array that have none. */
function asCodexReads(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(asCodexReads);
  if (!node || typeof node !== "object") return node;
  const out: Schema = {};
  for (const [key, value] of Object.entries(node as Schema)) out[key] = asCodexReads(value);
  if (out.type === "object" && !out.properties) out.properties = {};
  if (out.type === "array" && !out.items) out.items = {};
  return out;
}

const bytes = (schema: unknown) => Buffer.byteLength(JSON.stringify(asCodexReads(schema)));

describe("the advertised schema of a core tool", () => {
  it.each(CORE)("fits the budget of 5,000 bytes: %s", async (name) => {
    const { tools } = await open();
    expect(bytes(tools.get(name)), `${name} is ${bytes(tools.get(name))} bytes`).toBeLessThanOrEqual(BUDGET);
  });

  it("fits it for every tool the server has, since some clients list them all", async () => {
    const { tools } = await open();
    const over = [...tools].filter(([, schema]) => bytes(schema) > BUDGET).map(([name, schema]) => `${name}: ${bytes(schema)}`);
    expect(over).toEqual([]);
  });

  it("is valid JSON Schema 2020-12 and closed at the top", async () => {
    const { tools } = await open();
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    for (const name of SHORT) {
      const { $schema: _draft, ...schema } = tools.get(name)!;
      expect(ajv.validateSchema(schema), `${name}: ${ajv.errorsText(ajv.errors)}`).toBe(true);
      expect(schema.additionalProperties, name).toBe(false);
    }
  });

  it("keeps a description on each top-level field that has no fixed set of values", async () => {
    const { tools } = await open();
    for (const name of SHORT) {
      for (const [field, schema] of Object.entries(tools.get(name)!.properties as Record<string, Schema>)) {
        expect(schema.description || schema.enum, `${name}.${field}`).toBeTruthy();
      }
    }
  });

  it("shows the shape of the lists a result holds", async () => {
    const { tools } = await open();
    const result = tools.get("tellagen_complete_investigation")!.properties.result_summary;
    expect(Object.keys(result.properties.takeaways.items.properties)).toEqual(expect.arrayContaining(["title", "severity"]));
    expect(Object.keys(result.properties.causal_paths.items.properties.steps.items.properties)).toEqual(
      expect.arrayContaining(["id", "claim", "verification", "finding_ids", "figure"]),
    );
    const finding = tools.get("tellagen_post_finding")!;
    expect(Object.keys(finding.properties.evidence_refs.items.properties)).toEqual(expect.arrayContaining(["source", "result_summary"]));
  });
});

/** A list entry with two forms, read as one object with the fields of both; a field is required when both require it. */
function oneForm(node: Schema, root: Schema): Schema {
  const forms = (node.anyOf as Schema[] | undefined)?.map((form) => resolveRef(form, root));
  if (!forms?.every((form) => form.properties)) return node;
  return {
    type: "object",
    properties: Object.assign({}, ...forms.map((form) => Object.fromEntries(Object.entries(form.properties).filter(([, child]) => !(child as Schema).not)))),
    required: (forms[0]!.required as string[]).filter((key) => forms.every((form) => form.required?.includes(key))),
  };
}

/** Every named field exists in the checked schema with the same values, and no required field is left out. */
function compare(full: Schema, shown: Schema, root: Schema, path: string): string[] {
  const node = resolveRef(full, root);
  const problems: string[] = [];
  if (shown.enum && node.enum) {
    if (JSON.stringify(shown.enum) !== JSON.stringify(node.enum)) problems.push(`${path}: values differ`);
  }
  if (shown.type === "array") {
    if (shown.items?.properties) problems.push(...compare(oneForm(resolveRef(node.items, root), root), shown.items, root, `${path}[]`));
    return problems;
  }
  if (!shown.properties) return problems;
  if (!node.properties) return problems; // a shape given by hand for a union; checked below
  for (const [key, child] of Object.entries(shown.properties as Record<string, Schema>)) {
    if (!node.properties[key]) problems.push(`${path}.${key}: not a field of the tool`);
    else problems.push(...compare(node.properties[key], child, root, `${path}.${key}`));
  }
  for (const key of node.required ?? []) {
    if (!shown.properties[key]) problems.push(`${path}.${key}: required but not shown`);
    else if (!(shown.required ?? []).includes(key)) problems.push(`${path}.${key}: required but not marked`);
  }
  return problems;
}

describe("the advertised shape against the checked one", () => {
  it("names only real fields, with every required one", async () => {
    const short = await open();
    const full = await open({ fullSchemas: true });
    for (const name of Object.keys(ADVERTISED)) {
      expect(short.tools.has(name), name).toBe(true);
      expect(compare(full.tools.get(name)!, short.tools.get(name)!, full.tools.get(name)!, name)).toEqual([]);
    }
    expect(Object.keys(ADVERTISED).sort()).toEqual([...SHORT].sort());
    const candidate = short.tools.get("tellagen_submit_postmortem_runbook_candidates")!.properties.candidates.items;
    expect(candidate.properties.relation.enum).toEqual(["new", "extends"]);
    expect(Object.keys(candidate.properties)).toEqual(expect.arrayContaining(["definition_json", "supporting_evidence", "existing_runbook"]));
    expect(candidate.required).not.toContain("existing_runbook");
  });

  it("names every field of a selection in the tool, so a renamed field cannot vanish silently", async () => {
    const full = await open({ fullSchemas: true });
    const missing: string[] = [];
    const walk = (node: Schema, pick: Pick, root: Schema, path: string) => {
      if (typeof pick === "string" || !pick.f) return;
      let at = resolveRef(node, root);
      if (at.items) at = resolveRef(at.items, root);
      at = oneForm(at, root);
      for (const [key, child] of Object.entries(pick.f)) {
        if (!at.properties?.[key]) missing.push(`${path}.${key}`);
        else walk(at.properties[key], child, root, `${path}.${key}`);
      }
    };
    for (const [name, pick] of Object.entries(ADVERTISED)) walk(full.tools.get(name)!, pick, full.tools.get(name)!, name);
    expect(missing).toEqual([]);
  });

  it("offers the same kinds of guidance and figure types as the tool checks", async () => {
    const short = await open();
    const full = await open({ fullSchemas: true });
    const guidance = full.tools.get("tellagen_post_trace_step")!.properties.guidance.anyOf as Schema[];
    expect(short.tools.get("tellagen_post_trace_step")!.properties.guidance.properties.origin.enum).toEqual(
      guidance.map((variant) => variant.properties.origin.const),
    );
    const figures = full.tools.get("tellagen_build_figure")!.properties.figure.anyOf as Schema[];
    const types = figures.flatMap((variant) => variant.properties.type.enum ?? [variant.properties.type.const]);
    expect(short.tools.get("tellagen_build_figure")!.properties.figure.properties.type.enum).toEqual(types);
  });
});

describe("the fields only a screen reads", () => {
  const minimal = {
    conclusion: { sentence: "Deploy 4412 exhausted the checkout connection pool." },
    customer_impact: { status: "degraded" },
    confidence_percent: 80,
    assessment: { diagnosis_state: "likely" },
    takeaways: [{ title: "Roll back deploy 4412", severity: "high" }],
  };

  it("may be left out, and the server fills them in", async () => {
    const { mcp } = await open();
    const answer = await mcp.callTool({
      name: "tellagen_complete_investigation",
      arguments: { run_id: "run-1", status: "completed", result_summary: minimal },
    });
    expect(answer.isError, JSON.stringify(answer.content)).toBeFalsy();
    const body = sent.find((request) => request.method === "PATCH")!.body.result_summary;
    expect(body.likely_cause_label).toBe("Deploy 4412 exhausted the checkout connection pool.");
    expect(body.customer_impact).toEqual({ status: "degraded", verified: false, label: "" });
    expect(body.takeaways).toEqual([{ id: "t1", title: "Roll back deploy 4412", severity: "high" }]);
    // Tellagen works these out itself; the server never makes them up.
    expect(body.conclusion).toEqual({ sentence: minimal.conclusion.sentence });
    expect(body).not.toHaveProperty("signals_checked");
  });

  it("names no likely cause for an inconclusive result, and keeps what the model sent", async () => {
    const { mcp } = await open();
    await mcp.callTool({
      name: "tellagen_complete_investigation",
      arguments: {
        run_id: "run-1",
        status: "completed",
        result_summary: { ...minimal, assessment: { diagnosis_state: "inconclusive" }, takeaways: undefined, customer_impact: { status: "none", verified: true, label: "No customer saw it" } },
      },
    });
    const body = sent.find((request) => request.method === "PATCH")!.body.result_summary;
    expect(body.likely_cause_label).toBe("");
    expect(body.takeaways).toEqual([]);
    expect(body.customer_impact).toEqual({ status: "none", verified: true, label: "No customer saw it" });
  });

  it("still refuses a result without the judgments", async () => {
    const { mcp } = await open();
    for (const key of ["conclusion", "customer_impact", "confidence_percent"]) {
      const { [key]: _removed, ...without } = minimal as Record<string, unknown>;
      const answer = await mcp.callTool({
        name: "tellagen_complete_investigation",
        arguments: { run_id: "run-1", status: "completed", result_summary: without },
      });
      expect(answer.isError, key).toBe(true);
    }
    expect(sent.filter((request) => request.method === "PATCH")).toEqual([]);
  });
});
