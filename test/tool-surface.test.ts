/**
 * What a client sees of the server: the tool list, the schemas, the refusals
 * and the notices. Each test talks to the server through an MCP client.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { Ajv2020 } from "ajv/dist/2020.js";

import { httpDefaults, TellagenClient } from "../src/client.js";
import { createServer, type CreateServerOptions } from "../src/server.js";
import { startTellagenServer } from "../src/start.js";
import { TOOL_CATALOG } from "../src/tools/catalog.js";
import { jsonResponse } from "./helpers/harness.js";

const API = "https://test.api.tellagen.com";
const ALL_SCOPES = [
  "incidents:read",
  "incidents:write",
  "slack_context:read",
  "services:read",
  "teams:read",
  "custom_fields:read",
  "customer_revenue:read",
];
const PROPOSE_TOOLS = [
  "tellagen_propose_severity",
  "tellagen_propose_status",
  "tellagen_propose_role",
  "tellagen_propose_status_update",
];

type Route = (url: URL, init: RequestInit) => Response | Promise<Response>;

let requests: Array<{ method: string; url: URL; body: unknown }>;
let routes: Record<string, Route>;
const saved = { ...httpDefaults };

beforeEach(() => {
  requests = [];
  routes = {};
  httpDefaults.baseDelayMs = 1;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    requests.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[`${method} ${url.pathname}`];
    if (route) return route(url, init ?? {});
    return jsonResponse({ code: "not_found", message: "not found" }, 404);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(httpDefaults, saved);
});

interface Answer {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

async function open(options: CreateServerOptions = {}, start = false) {
  const api = new TellagenClient({ apiUrl: API, apiKey: "tllg_test" });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "surface-test", version: "1.0.0" });
  let listChanged = 0;
  mcp.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    listChanged += 1;
  });
  let server;
  if (start) {
    server = await startTellagenServer(api, serverSide, options);
    await mcp.connect(clientSide);
  } else {
    server = createServer(api, options);
    await Promise.all([server.connect(serverSide), mcp.connect(clientSide)]);
  }
  return {
    api,
    mcp,
    listChanged: () => listChanged,
    tools: async () => (await mcp.listTools()).tools,
    names: async () => (await mcp.listTools()).tools.map((tool) => tool.name),
    call: async (name: string, args: Record<string, unknown> = {}) => {
      const result = (await mcp.callTool({ name, arguments: args })) as Answer;
      const text = result.content[0]!.text;
      return { isError: result.isError === true, text, json: () => JSON.parse(text) };
    },
    close: async () => {
      await mcp.close();
      await server.close();
    },
  };
}

const signedIn = () => jsonResponse({ user: { id: 1 } });

/** A server started as the entry point does it, with a key of one kind. */
async function openWithKey(kind: string, scopes: string[] = ALL_SCOPES, options: CreateServerOptions = { toolsets: "all" }) {
  routes["GET /api/v1/auth/me"] = signedIn;
  routes["GET /api/v1/auth/capabilities"] = () => jsonResponse({ auth: "api_key", key: { id: 3, kind }, scopes });
  return open(options, true);
}

describe("unknown arguments", () => {
  it("are refused by every tool, and nothing is sent", async () => {
    const session = await open({ toolsets: "all" });
    try {
      for (const tool of await session.tools()) {
        if (tool.name === "tellagen_sign_in") continue;
        const result = await session.call(tool.name, { no_such_argument: true });
        expect(result.isError, tool.name).toBe(true);
        expect(result.text, tool.name).toContain("no_such_argument");
        expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
      }
      const signIn = await session.call("tellagen_sign_in", { no_such_argument: true });
      expect(signIn.isError).toBe(true);
      expect(requests).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it("name the arguments the tool does take", async () => {
    const session = await open();
    try {
      const result = await session.call("tellagen_list_incidents", { state: "active" });
      expect(result.text).toContain("state");
      expect(result.text).toContain("tellagen_list_incidents takes: status, severity, service");
    } finally {
      await session.close();
    }
  });

  it.each(["severity", "status", "close_reason"])("say who changes %s when an agent key sends it", async (field) => {
    const session = await openWithKey("agent");
    try {
      await session.tools();
      const result = await session.call("tellagen_update_incident", { incident_id: 1, [field]: "x" });
      expect(result.isError).toBe(true);
      expect(result.text).toContain(field === "severity" ? "tellagen_propose_severity" : "tellagen_propose_status");
      expect(requests.some((request) => request.method === "PATCH")).toBe(false);
    } finally {
      await session.close();
    }
  });

  it.each(["personal", "integration"])("say to ask a person when a %s key sends a severity", async (kind) => {
    const session = await openWithKey(kind);
    try {
      await session.tools();
      const result = await session.call("tellagen_update_incident", { incident_id: 1, severity: "sev1" });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("Ask a person");
      expect(result.text).not.toContain("tellagen_propose");
    } finally {
      await session.close();
    }
  });

  it("say both ways when the kind of the key is not known", async () => {
    const session = await open();
    try {
      const result = await session.call("tellagen_update_incident", { incident_id: 1, status: "resolved" });
      expect(result.text).toContain("tellagen_propose_status");
      expect(result.text).toContain("ask a person");
    } finally {
      await session.close();
    }
  });

  it("say that the customer impact has no proposal", async () => {
    const session = await openWithKey("agent");
    try {
      await session.tools();
      const result = await session.call("tellagen_update_incident", { incident_id: 1, customer_impact_status: "none" });
      expect(result.text).toContain("Ask a person");
    } finally {
      await session.close();
    }
  });
});

describe("tool schemas and titles", () => {
  it("are valid JSON Schema 2020-12", async () => {
    const session = await open({ toolsets: "all" });
    try {
      const ajv = new Ajv2020({ strict: false, validateFormats: false });
      const tools = await session.tools();
      expect(tools.length).toBeGreaterThanOrEqual(TOOL_CATALOG.length);
      for (const tool of tools) {
        // The metaschema of 2020-12, whatever draft the schema says it is.
        const { $schema: _draft, ...schema } = tool.inputSchema as Record<string, unknown>;
        expect(ajv.validateSchema(schema), `${tool.name}: ${ajv.errorsText(ajv.errors)}`).toBe(true);
      }
    } finally {
      await session.close();
    }
  });

  it("give every tool a title of its own", async () => {
    const session = await open({ toolsets: "all" });
    try {
      const tools = await session.tools();
      for (const tool of tools) {
        expect(tool.title, tool.name).toBeTruthy();
        expect(tool.title!.length, tool.name).toBeLessThanOrEqual(60);
        expect(tool.annotations?.title, tool.name).toBe(tool.title);
      }
      expect(new Set(tools.map((tool) => tool.title)).size).toBe(tools.length);
    } finally {
      await session.close();
    }
  });
});

describe("tools/list_changed", () => {
  it("is sent once for one toolset, once for all, and not for a toolset that is on", async () => {
    const session = await open();
    try {
      await session.tools();
      const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
      expect(session.listChanged()).toBe(0);
      await session.call("tellagen_enable_toolset", { toolset: "response" });
      await settled();
      expect(session.listChanged()).toBe(1);
      await session.call("tellagen_enable_toolset", { toolset: "response" });
      await settled();
      expect(session.listChanged()).toBe(1);
      await session.call("tellagen_enable_toolset", { toolset: "all" });
      await settled();
      expect(session.listChanged()).toBe(2);
    } finally {
      await session.close();
    }
  });
});

describe("a tool that is not listed", () => {
  it("names the toolset to turn on", async () => {
    const session = await open();
    try {
      const result = await session.call("tellagen_get_timeline_event", { timeline_event_id: 1 });
      expect(result.isError).toBe(true);
      expect(result.json()).toMatchObject({ code: "toolset_off", toolset: "timeline" });
      expect(result.json().hint).toContain('tellagen_enable_toolset with {"toolset":"timeline"}');
      expect(requests).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it("says that the key cannot use it", async () => {
    const session = await openWithKey("personal");
    try {
      await session.tools();
      const result = await session.call("tellagen_propose_severity", {});
      expect(result.json()).toMatchObject({ code: "key_cannot_use_tool" });
      expect(result.json().message).toContain("agent key");
    } finally {
      await session.close();
    }
  });
});

describe("the tools a key can use", () => {
  it("leaves out the propose tools and the report post for a personal key", async () => {
    const session = await openWithKey("personal");
    try {
      const names = await session.names();
      for (const name of [...PROPOSE_TOOLS, "tellagen_post_situation_report"]) expect(names, name).not.toContain(name);
      expect(names).toContain("tellagen_ask");
      expect(names).toContain("tellagen_create_incident");
      expect(names).toContain("tellagen_preview_situation_report");
    } finally {
      await session.close();
    }
  });

  it("lists the propose tools for an agent key, and leaves out ask and create", async () => {
    const session = await openWithKey("agent");
    try {
      const names = await session.names();
      for (const name of [...PROPOSE_TOOLS, "tellagen_post_situation_report", "tellagen_update_incident"]) {
        expect(names, name).toContain(name);
      }
      expect(names).not.toContain("tellagen_ask");
      expect(names).not.toContain("tellagen_create_incident");
    } finally {
      await session.close();
    }
  });

  it("leaves out what the scopes do not cover", async () => {
    const session = await openWithKey("personal", ["incidents:read"]);
    try {
      const names = await session.names();
      expect(names).toContain("tellagen_list_incidents");
      for (const name of [
        "tellagen_update_incident",
        "tellagen_post_finding",
        "tellagen_list_services",
        "tellagen_search",
        "tellagen_get_impact_summary",
      ]) {
        expect(names, name).not.toContain(name);
      }
    } finally {
      await session.close();
    }
  });

  it("keeps the toolset choice: a key adds no tool of a set that is off", async () => {
    const session = await openWithKey("agent", ALL_SCOPES, {});
    try {
      const names = await session.names();
      expect(names).not.toContain("tellagen_propose_severity");
      const answer = (await session.call("tellagen_enable_toolset", { toolset: "response" })).json();
      expect(answer.added_tools).toContain("tellagen_propose_severity");
      expect(await session.names()).toContain("tellagen_propose_severity");
    } finally {
      await session.close();
    }
  });

  it("says which tools of a set the key cannot use", async () => {
    const session = await openWithKey("personal", ALL_SCOPES, {});
    try {
      await session.tools();
      const answer = (await session.call("tellagen_enable_toolset", { toolset: "response" })).json();
      expect(answer.added_tools).not.toContain("tellagen_propose_severity");
      expect(answer.not_usable_with_this_key).toContain("tellagen_propose_severity");
    } finally {
      await session.close();
    }
  });

  it.each([
    ["an older Tellagen has no capabilities route", () => jsonResponse({ code: "unknown" }, 404)],
    ["Tellagen fails", () => jsonResponse({ code: "internal" }, 500)],
    ["the answer has another shape", () => jsonResponse({ auth: "api_key" })],
    ["the caller is a session", () => jsonResponse({ auth: "session", scopes: [] })],
  ])("lists every tool when %s", async (_name, answer) => {
    routes["GET /api/v1/auth/me"] = signedIn;
    routes["GET /api/v1/auth/capabilities"] = answer;
    const session = await open({ toolsets: "all" }, true);
    try {
      expect(await session.names()).toHaveLength(TOOL_CATALOG.length + 2);
    } finally {
      await session.close();
    }
  });

  it("does not wait long for a slow answer, and tells the client when it comes", async () => {
    let answer: (response: Response) => void = () => undefined;
    routes["GET /api/v1/auth/me"] = signedIn;
    routes["GET /api/v1/auth/capabilities"] = () => new Promise<Response>((resolve) => (answer = resolve));
    const session = await open({ toolsets: "all" }, true);
    try {
      const started = Date.now();
      expect(await session.names()).toContain("tellagen_propose_severity");
      expect(Date.now() - started).toBeLessThan(3_000);
      answer(jsonResponse({ auth: "api_key", key: { kind: "personal" }, scopes: ALL_SCOPES }));
      await vi.waitFor(() => expect(session.listChanged()).toBe(1));
      expect(await session.names()).not.toContain("tellagen_propose_severity");
    } finally {
      await session.close();
    }
  });

  it("asks again after the key changes", async () => {
    const session = await openWithKey("personal");
    try {
      expect(await session.names()).not.toContain("tellagen_propose_severity");
      routes["GET /api/v1/auth/capabilities"] = () => jsonResponse({ auth: "api_key", key: { kind: "agent" }, scopes: ALL_SCOPES });
      session.api.setCredentials({ apiUrl: API, apiKey: "tllg_other" });
      await vi.waitFor(async () => expect(await session.names()).toContain("tellagen_propose_severity"));
    } finally {
      await session.close();
    }
  });

  it("gives a key that cannot propose no tool to propose with, in the refusal of Tellagen", async () => {
    routes["GET /api/v1/incidents/1"] = () => jsonResponse({ incident: { id: 1, revision: 4 } });
    routes["PATCH /api/v1/incidents/1"] = () => jsonResponse({ code: "incident_change_requires_person", message: "no" }, 403);
    const session = await openWithKey("personal");
    try {
      await session.tools();
      const result = await session.call("tellagen_update_incident", { incident_id: 1, title: "New" });
      expect(result.isError).toBe(true);
      expect(result.json().hint).not.toContain("tellagen_propose");
      expect(result.json().hint).toContain("Tell the person");
    } finally {
      await session.close();
    }
  });
});

describe("incident numbers", () => {
  const reference = (humanId: string) => `GET /api/v1/incident-references/ir1_${Buffer.from(humanId, "utf8").toString("base64url")}`;

  it("are read as the incident id", async () => {
    routes[reference("INC-20261222-checkout-a1b2")] = () => jsonResponse({ incident: { id: 42 } });
    routes["GET /api/v1/incidents/42"] = () => jsonResponse({ incident: { id: 42 } });
    const session = await open();
    try {
      const result = await session.call("tellagen_get_incident", { incident_id: "INC-20261222-checkout-a1b2" });
      expect(result.isError).toBe(false);
      expect(requests.at(-1)!.url.pathname).toBe("/api/v1/incidents/42");
    } finally {
      await session.close();
    }
  });

  it("are taken in any case of the prefix, and a number as text is the id", async () => {
    routes[reference("INC-7")] = () => jsonResponse({ incident: { id: 9 } });
    routes["GET /api/v1/incidents/9"] = () => jsonResponse({ incident: { id: 9 } });
    routes["GET /api/v1/incidents/12"] = () => jsonResponse({ incident: { id: 12 } });
    const session = await open();
    try {
      expect((await session.call("tellagen_get_incident", { incident_id: "inc-7" })).isError).toBe(false);
      expect((await session.call("tellagen_get_incident", { incident_id: "12" })).isError).toBe(false);
      expect((await session.call("tellagen_get_incident", { incident_id: 12 })).isError).toBe(false);
    } finally {
      await session.close();
    }
  });

  it("that match no incident are an error that says where to find one", async () => {
    const session = await open();
    try {
      const result = await session.call("tellagen_get_incident", { incident_id: "INC-nothing" });
      expect(result.isError).toBe(true);
      expect(result.json()).toMatchObject({ code: "incident_not_found" });
      expect(result.json().hint).toContain("tellagen_list_incidents");
      expect(requests.some((request) => request.url.pathname.startsWith("/api/v1/incidents/"))).toBe(false);
    } finally {
      await session.close();
    }
  });

  it("say so when Tellagen cannot look numbers up", async () => {
    routes[reference("INC-1")] = () => jsonResponse({ code: "unknown" }, 404);
    const session = await open();
    try {
      const result = await session.call("tellagen_get_incident", { incident_id: "INC-1" });
      expect(result.json().message).toContain("numeric incident ID");
    } finally {
      await session.close();
    }
  });

  it("are taken by every tool that takes an incident id", async () => {
    const session = await open({ toolsets: "all" });
    try {
      let checked = 0;
      for (const tool of await session.tools()) {
        const properties = (tool.inputSchema.properties ?? {}) as Record<string, { anyOf?: Array<{ type?: string }> }>;
        for (const name of ["incident_id", "related_incident_id"]) {
          if (!properties[name]) continue;
          checked += 1;
          expect(properties[name]!.anyOf?.map((option) => option.type), `${tool.name}.${name}`).toEqual(["integer", "string"]);
        }
      }
      expect(checked).toBeGreaterThan(20);
    } finally {
      await session.close();
    }
  });
});

describe("errors name the next step", () => {
  it("lists the severity keys when Tellagen refuses a severity", async () => {
    routes["POST /api/v1/incidents"] = () => jsonResponse({ code: "validation_error", message: "invalid severity" }, 400);
    routes["GET /api/v1/configuration/severities"] = () => jsonResponse({ severities: [{ key: "sev1" }, { key: "sev2" }] });
    const session = await open();
    try {
      const result = await session.call("tellagen_create_incident", { title: "x", severity: "critical" });
      expect(result.json()).toMatchObject({ allowed_values: ["sev1", "sev2"] });
    } finally {
      await session.close();
    }
  });

  it("lists the status keys when Tellagen refuses a status", async () => {
    routes["POST /api/v1/incidents"] = () =>
      jsonResponse({ code: "validation_error", message: "status must match a configured workflow stage" }, 400);
    routes["GET /api/v1/configuration/workflow-statuses"] = () => jsonResponse({ workflow_statuses: [{ key: "open" }] });
    const session = await open();
    try {
      const result = await session.call("tellagen_create_incident", { title: "x", status: "nope" });
      expect(result.json()).toMatchObject({ allowed_values: ["open"] });
    } finally {
      await session.close();
    }
  });

  it("names the host that did not answer and the setting that holds it", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(
      Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }),
    );
    const session = await open();
    try {
      const result = await session.call("tellagen_list_incidents", {});
      expect(result.isError).toBe(true);
      expect(result.json()).toMatchObject({ code: "network_error" });
      expect(result.json().message).toContain("test.api.tellagen.com");
      expect(result.json().message).toContain("ENOTFOUND");
      expect(result.json().hint).toContain("TELLAGEN_API_URL");
      expect(result.text).not.toContain("tllg_test");
    } finally {
      await session.close();
    }
  });

  it("gives the syntax of a search filter", async () => {
    routes["GET /api/v1/search"] = () => jsonResponse({ code: "bad_request", message: "invalid filter: severity=sev1" }, 400);
    const session = await open();
    try {
      const tools = await session.tools();
      const search = tools.find((tool) => tool.name === "tellagen_search")!;
      expect(JSON.stringify(search.inputSchema)).toContain("field:operator:value");
      const result = await session.call("tellagen_search", { filters: "severity=sev1" });
      expect(result.json().hint).toContain("severity:=:sev1");
    } finally {
      await session.close();
    }
  });

  it("says where ids come from when a record is not found", async () => {
    const session = await open();
    try {
      const result = await session.call("tellagen_get_incident", { incident_id: 999 });
      expect(result.json().hint).toContain("tellagen_list_incidents");
    } finally {
      await session.close();
    }
  });
});
