import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { z } from "zod";

import { httpDefaults, TellagenClient } from "../src/client.js";
import { createServer } from "../src/server.js";
import { TOOL_CATALOG } from "../src/tools/catalog.js";
import { createToolHarness, jsonResponse } from "./helpers/harness.js";

const API = "https://test.api.tellagen.com";
const PROPOSE_TOOLS = [
  "tellagen_propose_severity",
  "tellagen_propose_status",
  "tellagen_propose_role",
  "tellagen_propose_status_update",
];

let fetchSpy: ReturnType<typeof vi.spyOn>;
const saved = { ...httpDefaults };
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch");
  httpDefaults.baseDelayMs = 1;
});
afterEach(() => {
  fetchSpy.mockRestore();
  Object.assign(httpDefaults, saved);
});

type Harness = ReturnType<typeof createToolHarness>;
const schemaOf = (harness: Harness, name: string) => harness.getTool(name).config.inputSchema as unknown as z.ZodObject<z.ZodRawShape>;
const lastCall = () => {
  const call = fetchSpy.mock.calls.at(-1)!;
  const init = call[1] as RequestInit;
  return {
    url: String(call[0]),
    method: init.method,
    headers: init.headers as Record<string, string>,
    body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
  };
};
const proposed = (decision: string, extra: Record<string, unknown> = {}) =>
  jsonResponse(
    { decision, ...(decision === "pending" || decision === "held" ? { suggestion: { id: 31, kind: "status", state: "pending", revision: 1, evidence: { quote: "x" }, confidence: 0.9 } } : {}), ...extra },
    decision === "pending" || decision === "held" ? 201 : 200,
  );

const CALLS: Array<{ tool: string; kind: string; input: Record<string, unknown>; payload: Record<string, unknown> }> = [
  {
    tool: "tellagen_propose_severity",
    kind: "severity",
    input: { severity: "sev2", reason: "Checkout fails for 12 percent of orders." },
    payload: { severity: "sev2", reason: "Checkout fails for 12 percent of orders." },
  },
  {
    tool: "tellagen_propose_status",
    kind: "status",
    input: { status: "resolved", reason: "Error rate is back to normal.", resolution_note: "Rolled back the deploy.", recovered_at: "2026-12-10T10:00:00Z" },
    payload: { status: "resolved", reason: "Error rate is back to normal.", resolution_note: "Rolled back the deploy.", recovered_at: "2026-12-10T10:00:00Z" },
  },
  {
    tool: "tellagen_propose_role",
    kind: "roles",
    input: { role: "comms", user_id: 12, reason: "She wrote the last two customer updates." },
    payload: { role: "comms", user_id: 12, reason: "She wrote the last two customer updates." },
  },
  {
    tool: "tellagen_propose_status_update",
    kind: "status_update",
    input: {
      current_impact: "Some orders fail.",
      current_action: "We are rolling back.",
      next_update_at: "2099-01-01T10:00:00Z",
      slack_incident_channel: true,
      slack_channel_ids: ["C0123"],
    },
    payload: {
      current_impact: "Some orders fail.",
      current_action: "We are rolling back.",
      next_update_at: "2099-01-01T10:00:00Z",
      slack_incident_channel: true,
      slack_channel_ids: ["C0123"],
    },
  },
];

describe("the propose tools", () => {
  it.each(CALLS)("$tool sends its kind, its payload and the incident revision", async ({ tool, kind, input, payload }) => {
    const harness = createToolHarness();
    fetchSpy.mockResolvedValueOnce(proposed("pending"));
    const result = await harness.callTool(tool, { incident_id: 42, incident_revision: 7, ...input });
    expect(result.isError).toBeUndefined();
    expect(lastCall()).toMatchObject({
      url: `${API}/api/v1/incidents/42/ai-suggestions`,
      method: "POST",
      body: { kind, payload, incident_revision: 7 },
    });
    expect(Object.keys(lastCall().body).sort()).toEqual(["incident_revision", "kind", "payload"]);
    const answer = harness.json(result);
    expect(answer.decision).toBe("pending");
    expect(answer.proposal).toEqual({ id: 31, kind: "status", state: "pending", revision: 1 });
    expect(answer.note).toBe("The proposal waits for a person in Tellagen. Do not make the change another way. Go on with other work.");
  });

  it("requires the incident revision in every schema, with its description", () => {
    const harness = createToolHarness();
    for (const name of PROPOSE_TOOLS) {
      const schema = schemaOf(harness, name);
      expect(schema.shape.incident_revision, name).toBeDefined();
      expect(schema.shape.incident_revision.description).toBe(
        "The revision of the incident that you read, from tellagen_get_incident_brief or tellagen_get_incident.",
      );
      const call = CALLS.find((c) => c.tool === name)!;
      expect(schema.safeParse({ incident_id: 1, ...call.input }).success, `${name} without the revision`).toBe(false);
      expect(schema.safeParse({ incident_id: 1, incident_revision: 1, ...call.input }).success, name).toBe(true);
    }
  });

  it("refuses a field that the kind does not have, and no tool has evidence, confidence, source or dedupe_key", () => {
    const harness = createToolHarness();
    for (const name of PROPOSE_TOOLS) {
      const schema = schemaOf(harness, name);
      const call = CALLS.find((c) => c.tool === name)!;
      const valid = { incident_id: 1, incident_revision: 1, ...call.input };
      for (const field of ["evidence", "confidence", "source", "dedupe_key", "payload", "kind"]) {
        expect(Object.keys(schema.shape), `${name} ${field}`).not.toContain(field);
        expect(schema.safeParse({ ...valid, [field]: "x" }).success, `${name} refuses ${field}`).toBe(false);
      }
    }
    // A field of one kind is refused by another.
    expect(schemaOf(harness, "tellagen_propose_severity").safeParse({ incident_id: 1, incident_revision: 1, severity: "sev1", reason: "x", status: "closed" }).success).toBe(false);
  });

  it("has no field for an email group: Tellagen refuses one from an agent key, and a person chooses the groups", () => {
    const harness = createToolHarness();
    const schema = schemaOf(harness, "tellagen_propose_status_update");
    const valid = { incident_id: 1, incident_revision: 1, current_impact: "Some orders fail.", current_action: "We are rolling back." };
    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ ...valid, email_group_ids: [4] }).success).toBe(false);
    expect(harness.getTool("tellagen_propose_status_update").config.description).toContain("A person chooses the email groups");
    expect(harness.getTool("tellagen_get_status_update_share_options").config.description).not.toContain("the email groups, with their IDs");
  });

  it("limits the reason to 400 characters", () => {
    const harness = createToolHarness();
    const schema = schemaOf(harness, "tellagen_propose_severity");
    const input = { incident_id: 1, incident_revision: 1, severity: "sev1" };
    expect(schema.safeParse({ ...input, reason: "x".repeat(400) }).success).toBe(true);
    expect(schema.safeParse({ ...input, reason: "x".repeat(401) }).success).toBe(false);
    expect(schema.safeParse({ ...input, reason: "  " }).success).toBe(false);
  });

  it("tellagen_propose_role refuses a role outside the four", async () => {
    const harness = createToolHarness();
    const schema = schemaOf(harness, "tellagen_propose_role");
    for (const role of ["manager", "tech_lead", "comms", "scribe"]) {
      expect(schema.safeParse({ incident_id: 1, incident_revision: 1, user_id: 3, reason: "x", role }).success, role).toBe(true);
    }
    for (const role of ["owner", "lead", "responder", "Manager"]) {
      expect(schema.safeParse({ incident_id: 1, incident_revision: 1, user_id: 3, reason: "x", role }).success, role).toBe(false);
    }
  });

  describe("tellagen_propose_status", () => {
    const base = { incident_id: 42, incident_revision: 7, reason: "It is over." };

    it("refuses closed with no close_reason before any request, and refuses a close field with resolved", async () => {
      const harness = createToolHarness();
      const closed = await harness.callTool("tellagen_propose_status", { ...base, status: "closed" });
      expect(closed.isError).toBe(true);
      expect(JSON.parse(closed.content[0]!.text).message).toContain("close_reason is required");
      const resolved = await harness.callTool("tellagen_propose_status", { ...base, status: "resolved", close_reason: "false_alarm" });
      expect(resolved.isError).toBe(true);
      expect(JSON.parse(resolved.content[0]!.text).message).toContain("belong to the status closed");
      const stage = await harness.callTool("tellagen_propose_status", { ...base, status: "Monitoring", resolution_note: "x" });
      expect(stage.isError).toBe(true);
      const duplicate = await harness.callTool("tellagen_propose_status", { ...base, status: "closed", close_reason: "duplicate" });
      expect(duplicate.isError).toBe(true);
      expect(JSON.parse(duplicate.content[0]!.text).message).toContain("related_incident_id is required");
      const wrongRelated = await harness.callTool("tellagen_propose_status", { ...base, status: "closed", close_reason: "false_alarm", related_incident_id: 3 });
      expect(wrongRelated.isError).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("sends a close with its reason, comment and related incident", async () => {
      const harness = createToolHarness();
      fetchSpy.mockResolvedValueOnce(proposed("pending"));
      await harness.callTool("tellagen_propose_status", {
        ...base,
        status: "closed",
        close_reason: "duplicate",
        close_comment: "Same cause as the one this morning.",
        related_incident_id: 40,
      });
      expect(lastCall().body).toEqual({
        kind: "status",
        incident_revision: 7,
        payload: { status: "closed", reason: "It is over.", close_reason: "duplicate", close_comment: "Same cause as the one this morning.", related_incident_id: 40 },
      });
    });

    it("sends a move to another stage with only the reason", async () => {
      const harness = createToolHarness();
      fetchSpy.mockResolvedValueOnce(proposed("pending"));
      await harness.callTool("tellagen_propose_status", { ...base, status: "Monitoring" });
      expect(lastCall().body.payload).toEqual({ status: "Monitoring", reason: "It is over." });
    });
  });

  it.each([
    ["pending", "The proposal waits for a person in Tellagen. Do not make the change another way. Go on with other work."],
    ["held", "The proposal waits for a person in Tellagen. Do not make the change another way. Go on with other work."],
    ["replaced", "The earlier draft was replaced."],
    ["never", "This workspace does not take this kind of proposal. Tell the person in your answer."],
    ["disabled", "This workspace does not take this kind of proposal. Tell the person in your answer."],
    ["backlog_full", "Too many proposals wait on this incident. Wait until a person decides some."],
  ])("gives the decision %s its fixed sentence", async (decision, sentence) => {
    const harness = createToolHarness();
    fetchSpy.mockResolvedValueOnce(proposed(decision));
    const answer = harness.json(await harness.callTool("tellagen_propose_severity", { incident_id: 42, incident_revision: 7, severity: "sev2", reason: "x" }));
    expect(answer.decision).toBe(decision);
    expect(answer.note).toBe(sentence);
  });

  it("says that the same proposal exists, and that a person said no when the API says it was dismissed", async () => {
    const harness = createToolHarness();
    const input = { incident_id: 42, incident_revision: 7, severity: "sev2", reason: "x" };
    fetchSpy.mockResolvedValueOnce(proposed("duplicate", { details: { id: 31, state: "pending" } }));
    const waiting = harness.json(await harness.callTool("tellagen_propose_severity", input));
    expect(waiting.note).toBe("The same proposal exists already.");
    expect(waiting.details).toEqual({ id: 31, state: "pending" });
    fetchSpy.mockResolvedValueOnce(proposed("duplicate", { details: { id: 31, state: "dismissed" } }));
    const dismissed = harness.json(await harness.callTool("tellagen_propose_severity", input));
    expect(dismissed.note).toBe("The same proposal exists already. A person said no. Do not propose it again unless something new happened.");
  });

  it("returns the count of waiting proposals only when the API sends the list, and makes no second request", async () => {
    const harness = createToolHarness();
    const input = { incident_id: 42, incident_revision: 7, severity: "sev2", reason: "x" };
    fetchSpy.mockResolvedValueOnce(proposed("pending", { pending: [{ id: 1 }, { id: 2 }, { id: 3 }] }));
    expect(harness.json(await harness.callTool("tellagen_propose_severity", input)).waiting).toBe(3);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fetchSpy.mockResolvedValueOnce(proposed("pending"));
    expect(harness.json(await harness.callTool("tellagen_propose_severity", input))).not.toHaveProperty("waiting");
  });

  it("gives the hint with the new revision after 409 incident_changed, and sends no second request", async () => {
    const harness = createToolHarness();
    fetchSpy.mockResolvedValue(
      jsonResponse({ code: "incident_changed", message: "The incident changed after you read it.", details: { current_revision: 12 } }, 409),
    );
    const result = await harness.callTool("tellagen_propose_status", { incident_id: 42, incident_revision: 7, status: "resolved", reason: "x" });
    expect(result.isError).toBe(true);
    const answer = JSON.parse(result.content[0]!.text);
    expect(answer.code).toBe("incident_changed");
    expect(answer.hint).toBe(
      "The incident changed after you read it. Read the brief again, check that the proposal still makes sense, and propose with the new revision (12).",
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("repeats a call after a 503, because the API stores the same proposal once", async () => {
    const harness = createToolHarness();
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ code: "unavailable", message: "try later" }, 503))
      .mockResolvedValueOnce(proposed("pending"));
    const result = await harness.callTool("tellagen_propose_severity", { incident_id: 42, incident_revision: 7, severity: "sev2", reason: "x" });
    expect(result.isError).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("gives the hint of agent_key_required for a key that is not an agent key", async () => {
    const harness = createToolHarness();
    fetchSpy.mockResolvedValueOnce(jsonResponse({ code: "agent_key_required", message: "Only an agent key proposes a change." }, 403));
    const result = await harness.callTool("tellagen_propose_role", { incident_id: 42, incident_revision: 7, role: "scribe", user_id: 3, reason: "x" });
    expect(JSON.parse(result.content[0]!.text).hint).toBe("This tool needs an agent key. An admin makes one in Settings.");
  });
});

/**
 * The kinds that POST /api/v1/incidents/{id}/ai-suggestions takes from an agent key. The route
 * says: "kind must be status, severity, roles, field, timeline_entry, action_item, summary or
 * status_update." A kind outside this list is refused, so a tool must never send one.
 */
const KINDS_AN_AGENT_KEY_MAY_PROPOSE = ["status", "severity", "roles", "field", "timeline_entry", "action_item", "summary", "status_update"];

describe("what the propose tools send", () => {
  it("sends a kind that the backend accepts from an agent key, for every propose tool of the catalog", async () => {
    const harness = createToolHarness();
    const proposeTools = TOOL_CATALOG.filter((entry) => entry.propose === true).map((entry) => entry.name);
    expect(proposeTools.length).toBeGreaterThan(0);
    for (const name of proposeTools) {
      const call = CALLS.find((c) => c.tool === name);
      expect(call, `${name} has a call in this test`).toBeDefined();
      fetchSpy.mockResolvedValueOnce(proposed("pending"));
      await harness.callTool(name, { incident_id: 42, incident_revision: 7, ...call!.input });
      expect(KINDS_AN_AGENT_KEY_MAY_PROPOSE, `${name} sends ${lastCall().body.kind}`).toContain(lastCall().body.kind);
    }
    expect(CALLS.map((c) => c.tool).sort()).toEqual([...proposeTools].sort());
  });

  it("has no tool that declares an incident, in the catalog or on the server", () => {
    const harness = createToolHarness();
    for (const name of ["tellagen_propose_declaration", "tellagen_declare_incident_from_alert"]) {
      expect(TOOL_CATALOG.some((entry) => entry.name === name), name).toBe(false);
      expect(() => harness.getTool(name), name).toThrow(/not registered/);
    }
  });

  it("says plainly that a person declares the incident when a key is refused with the decision declare", async () => {
    const harness = createToolHarness();
    for (const details of [{ decision: "declare" }, { decision: "declare", propose_with: { method: "POST", path: "/api/v1/incidents/{id}/ai-suggestions", kind: "declaration" } }]) {
      fetchSpy.mockClear();
      fetchSpy.mockResolvedValueOnce(jsonResponse({ incident: { id: 42, revision: 3 } })).mockResolvedValueOnce(
        jsonResponse({ code: "requires_person", message: "A person declares an incident.", details }, 403),
      );
      const hint = JSON.parse((await harness.callTool("tellagen_update_incident", { incident_id: 42, title: "x" })).content[0]!.text).hint as string;
      expect(hint).toBe("A person declares the incident in Tellagen. There is nothing to propose. Do not look for another way to make the change. Tell the person what you found.");
      expect(hint).not.toMatch(/tellagen_(propose|declare)/);
    }
  });
});

describe("tellagen_list_proposals and the share options", () => {
  it("lists the waiting proposals by default, with the revision of each", async () => {
    const harness = createToolHarness();
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({
        suggestions: [
          {
            id: 31,
            incident_id: 42,
            kind: "severity",
            state: "pending",
            revision: 2,
            incident_revision: 7,
            payload: { severity: "sev2", reason: "x" },
            source: "agent",
            evidence: { quote: "hidden" },
            confidence: 0.4,
            dedupe_key: "agent:severity:sev2",
            proposed_by: { agent_name: "Triage agent", person_name: "Dana" },
            created_at: "2026-12-10T09:00:00Z",
          },
        ],
        behavior: { enabled: true, level: "suggest" },
      }),
    );
    const result = await harness.callTool("tellagen_list_proposals", { incident_id: 42 });
    expect(lastCall()).toMatchObject({ url: `${API}/api/v1/incidents/42/ai-suggestions?state=pending`, method: "GET" });
    const answer = harness.json(result);
    expect(answer.count).toBe(1);
    expect(answer.proposals[0]).toEqual({
      id: 31,
      kind: "severity",
      state: "pending",
      revision: 2,
      incident_revision: 7,
      payload: { severity: "sev2", reason: "x" },
      source: "agent",
      proposed_by: { agent_name: "Triage agent", person_name: "Dana" },
      proposed_at: "2026-12-10T09:00:00Z",
    });
    expect(answer.untrusted_data).toBe(true);
  });

  it("asks for the states a caller names and refuses an unknown state", async () => {
    const harness = createToolHarness();
    fetchSpy.mockResolvedValueOnce(jsonResponse({ suggestions: [] }));
    await harness.callTool("tellagen_list_proposals", { incident_id: 42, state: "dismissed,accepted" });
    expect(lastCall().url).toBe(`${API}/api/v1/incidents/42/ai-suggestions?state=dismissed%2Caccepted`);
    const schema = schemaOf(harness, "tellagen_list_proposals");
    expect(schema.safeParse({ incident_id: 1, state: "pending,applied" }).success).toBe(true);
    expect(schema.safeParse({ incident_id: 1, state: "waiting" }).success).toBe(false);
    expect(schema.safeParse({ incident_id: 1, state: "pending;drop" }).success).toBe(false);
  });

  it("reads the share options", async () => {
    const harness = createToolHarness();
    fetchSpy.mockResolvedValueOnce(jsonResponse({ delivery_enabled: true, slack: { announcement_channels: [{ id: "C1", name: "status" }] } }));
    const result = await harness.callTool("tellagen_get_status_update_share_options", { incident_id: 42 });
    expect(lastCall()).toMatchObject({ url: `${API}/api/v1/incidents/42/status-update-share-options`, method: "GET" });
    expect(harness.json(result).slack.announcement_channels[0].id).toBe("C1");
  });
});

describe("a refusal of a decision names the propose tool", () => {
  it("names tellagen_propose_status after requires_person with the kind status, and says to turn the set on when it is off", async () => {
    const refusal = () =>
      jsonResponse(
        {
          code: "requires_person",
          message: "A person resolves, closes and reopens an incident.",
          details: { decision: "status", propose_with: { method: "POST", path: "/api/v1/incidents/{id}/ai-suggestions", kind: "status" } },
        },
        403,
      );
    const all = createToolHarness();
    fetchSpy.mockResolvedValueOnce(jsonResponse({ incident: { id: 42, revision: 3 } })).mockResolvedValueOnce(refusal());
    const on = JSON.parse((await all.callTool("tellagen_update_incident", { incident_id: 42, title: "x" })).content[0]!.text);
    expect(on.hint).toContain("Use tellagen_propose_status to propose it.");
    expect(on.hint).not.toContain("tellagen_enable_toolset");

    // A client that listed only the default sets.
    const api = new TellagenClient({ apiUrl: API, apiKey: "tllg_test" });
    const server = createServer(api);
    const mcp = new Client({ name: "refusal-test", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), mcp.connect(b)]);
    try {
      fetchSpy.mockClear();
      const fetchQueue = [jsonResponse({ incident: { id: 42, revision: 3 } }), refusal()];
      fetchSpy.mockImplementation(async (url) => (String(url).endsWith("/auth/me") ? jsonResponse({ user: { id: 1 } }) : fetchQueue.shift()!));
      const result = (await mcp.callTool({ name: "tellagen_update_incident", arguments: { incident_id: 42, title: "x" } })) as { content: Array<{ text: string }> };
      const off = JSON.parse(result.content[result.content.length - 1]!.text);
      expect(off.hint).toContain("Use tellagen_propose_status to propose it.");
      expect(off.hint).toContain("First call tellagen_enable_toolset with response.");
    } finally {
      await mcp.close();
      await server.close();
    }
  });

  it("names no tool when a refusal has no propose_with", async () => {
    const harness = createToolHarness();
    fetchSpy.mockResolvedValueOnce(jsonResponse({ incident: { id: 42, revision: 3 } })).mockResolvedValueOnce(
      jsonResponse({ code: "requires_person", message: "A person chooses a fix.", details: { decision: "fix" } }, 403),
    );
    const answer = JSON.parse((await harness.callTool("tellagen_update_incident", { incident_id: 42, title: "x" })).content[0]!.text);
    expect(answer.hint).toBe("Only a person does this in Tellagen. There is nothing to propose. Tell the person what you found.");
    expect(answer.hint).not.toMatch(/tellagen_(propose|enable)/);
  });

  it("changes the description of tellagen_update_incident to name the two propose tools", () => {
    const harness = createToolHarness();
    const description = (harness.getTool("tellagen_update_incident").config as { description?: string }).description ?? "";
    expect(description).toContain("tellagen_propose_status");
    expect(description).toContain("tellagen_propose_severity");
    expect(description).not.toContain("Tell the person what you found and let them decide");
  });
});

describe("the catalog entries of the proposal tools", () => {
  it("keeps the propose tools out of the read effect, and marks each as repeatable", () => {
    for (const name of PROPOSE_TOOLS) {
      const entry = TOOL_CATALOG.find((e) => e.name === name)!;
      expect(entry.toolset).toBe("response");
      expect(entry.effect).toBe("add");
      expect(entry.idempotent).toBe(true);
    }
  });
});
