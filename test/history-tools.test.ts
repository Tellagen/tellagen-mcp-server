/** Similar incidents, action items and the published postmortem. */
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_TOOLSETS, TOOL_CATALOG } from "../src/tools/catalog.js";
import { createToolHarness, jsonResponse } from "./helpers/harness.js";

/** A fake Tellagen that answers by path and records every request. */
function fakeTellagen(routes: Record<string, (url: URL) => Response>) {
  const requests: URL[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    requests.push(url);
    const route = routes[url.pathname];
    if (!route) return jsonResponse({ code: "not_found", message: "not found" }, 404);
    return route(url);
  });
  return requests;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the default tools", () => {
  it("hold the incident brief and the three reads of the past", () => {
    for (const name of [
      "tellagen_get_incident_brief",
      "tellagen_list_similar_incidents",
      "tellagen_list_action_items",
      "tellagen_get_postmortem",
    ]) {
      const entry = TOOL_CATALOG.find((tool) => tool.name === name)!;
      expect(DEFAULT_TOOLSETS, name).toContain(entry.toolset);
      expect(entry.effect, name).toBe("read");
      expect(entry.scopes, name).toEqual(["incidents:read"]);
    }
  });
});

describe("tellagen_list_similar_incidents", () => {
  const match = (id: number) => ({
    id,
    human_id: `INC-${id}`,
    title: `Checkout errors ${id}`,
    severity: "sev2",
    status: "resolved",
    reasons: ["same service"],
    root_cause: "Pool too small",
  });

  it("returns the closest matches, what the plan hides, and marks the text as data", async () => {
    fakeTellagen({
      "/api/v1/incidents/42/similar": () =>
        jsonResponse({ matches: [match(1), match(2), match(3), match(4), match(5), match(6)], hidden_count: 2, history_days: 90 }),
    });
    const harness = createToolHarness();
    const out = harness.json(await harness.callTool("tellagen_list_similar_incidents", { incident_id: 42 }));
    expect(out.untrusted_data).toBe(true);
    expect(out.matched).toBe(6);
    expect(out.matches).toHaveLength(5);
    expect(out.matches[0]).toEqual(match(1));
    expect(out.hidden_count).toBe(2);
    expect(out.note).toContain("90 days");
  });

  it("takes a limit, and says so when nothing matches", async () => {
    fakeTellagen({ "/api/v1/incidents/42/similar": () => jsonResponse({ matches: [], hidden_count: 0 }) });
    const harness = createToolHarness();
    const out = harness.json(await harness.callTool("tellagen_list_similar_incidents", { incident_id: 42, limit: 2 }));
    expect(out.matched).toBe(0);
    expect(out.matches).toEqual([]);
    expect(out).not.toHaveProperty("note");
  });

  it("says that an older Tellagen has no such route", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("404 page not found", { status: 404 }));
    const harness = createToolHarness();
    const result = await harness.callTool("tellagen_list_similar_incidents", { incident_id: 42 });
    expect(result.isError).toBe(true);
    expect(harness.json(result).hint).toContain("no similar incidents yet");
  });
});

describe("tellagen_list_action_items", () => {
  const action = (id: number, extra: Record<string, unknown> = {}) => ({
    id,
    title: `Action ${id}`,
    description: "x".repeat(900),
    status: "open",
    priority: "high",
    created_by: "kim@example.com",
    supporting_evidence: [{ url: "https://example.com" }],
    ...extra,
  });

  it("lists the unfinished items as short rows", async () => {
    const requests = fakeTellagen({
      "/api/v1/incidents/42/actions": () => jsonResponse({ actions: [action(1, { assignee_user_id: 7, due_at: "2026-12-30T00:00:00Z" })], total: 1 }),
    });
    const harness = createToolHarness();
    const out = harness.json(await harness.callTool("tellagen_list_action_items", { incident_id: 42 }));
    expect(requests.at(-1)!.search).toBe("");
    expect(out.untrusted_data).toBe(true);
    expect(out.total).toBe(1);
    expect(out.action_items[0]).toEqual({
      id: 1,
      title: "Action 1",
      description: `${"x".repeat(300)}…`,
      status: "open",
      priority: "high",
      assignee_user_id: 7,
      due_at: "2026-12-30T00:00:00Z",
    });
  });

  it("asks for every status when the caller wants all of them", async () => {
    const requests = fakeTellagen({ "/api/v1/incidents/42/actions": () => jsonResponse({ actions: [], total: 0 }) });
    const harness = createToolHarness();
    await harness.callTool("tellagen_list_action_items", { incident_id: 42, status: "all" });
    expect(requests.at(-1)!.searchParams.getAll("status")).toEqual(["open", "in_progress", "blocked", "waiting", "completed", "canceled"]);
  });
});

describe("tellagen_get_postmortem", () => {
  const listPath = "/api/v1/incidents/42/postmortem/versions";
  const rendered = (id: number, body: string, redaction = "none") =>
    jsonResponse({ format: "markdown", version: { id, incident_id: 42 }, redaction, body, attachments: [{ url: "https://signed.example" }] });
  const listOf = (...ids: number[]) =>
    jsonResponse({ versions: ids.map((id) => ({ id, label: String(id), created_at: "2026-12-10T10:00:00Z" })), next_cursor: null });

  it("renders the newest submitted version across the pages of the list", async () => {
    const requests = fakeTellagen({
      [listPath]: (url) =>
        url.searchParams.get("after")
          ? listOf(9)
          : jsonResponse({ versions: [{ id: 3, label: "3" }], next_cursor: "abc" }),
      "/api/v1/postmortems/9/render": () => rendered(9, "# Checkout outage\nThe pool ran out.", "redacted"),
    });
    const harness = createToolHarness();
    const out = harness.json(await harness.callTool("tellagen_get_postmortem", { incident_id: 42 }));
    expect(requests[0]!.searchParams.get("kind")).toBe("submitted");
    expect(requests.at(-1)!.searchParams.get("format")).toBe("markdown");
    expect(out).toMatchObject({
      untrusted_data: true,
      published: true,
      version_id: 9,
      version: "9",
      submitted_at: "2026-12-10T10:00:00Z",
      markdown: "# Checkout outage\nThe pool ran out.",
      versions: [{ id: 3, label: "3" }, { id: 9, label: "9" }],
    });
    expect(out.redaction).toContain("Money figures are left out");
    expect(out).not.toHaveProperty("next_offset");
    // A signed link works with no key, so it never reaches the model.
    expect(JSON.stringify(out)).not.toContain("signed.example");
  });

  it("cuts a long document and reads on from the offset", async () => {
    fakeTellagen({
      [listPath]: () => listOf(3),
      "/api/v1/postmortems/3/render": () => rendered(3, "a".repeat(20_000) + "b".repeat(5_000)),
    });
    const harness = createToolHarness();
    const first = harness.json(await harness.callTool("tellagen_get_postmortem", { incident_id: 42 }));
    expect(first.markdown).toHaveLength(20_000);
    expect(first.next_offset).toBe(20_000);
    const rest = harness.json(await harness.callTool("tellagen_get_postmortem", { incident_id: 42, offset: first.next_offset }));
    expect(rest.markdown).toBe("b".repeat(5_000));
    expect(rest).not.toHaveProperty("next_offset");
  });

  it("says that there is no submitted postmortem yet", async () => {
    fakeTellagen({ [listPath]: () => listOf() });
    const harness = createToolHarness();
    const out = harness.json(await harness.callTool("tellagen_get_postmortem", { incident_id: 42 }));
    expect(out.published).toBe(false);
    expect(out.message).toContain("no submitted postmortem");
  });

  it("never renders a version that is not a submitted one of this incident", async () => {
    const requests = fakeTellagen({
      // An older Tellagen ignores kind and lists the draft too.
      [listPath]: () => jsonResponse({ versions: [{ id: 3, version_kind: "submitted" }, { id: 5, version_kind: "draft" }] }),
      "/api/v1/postmortems/5/render": () => rendered(5, "secret draft"),
    });
    const harness = createToolHarness();
    const result = await harness.callTool("tellagen_get_postmortem", { incident_id: 42, version_id: 5 });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("not a submitted version");
    expect(requests.map((url) => url.pathname)).toEqual([listPath]);
  });
});
