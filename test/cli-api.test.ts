/** `api` and `events`: REST for an agent with a shell. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { apiCommand, apiPath, eventsCommand } from "../src/cli/api.js";
import type { CliIo } from "../src/cli/io.js";
import { runCli } from "../src/cli/main.js";
import { httpDefaults, TellagenClient } from "../src/client.js";
import { jsonResponse } from "./helpers/harness.js";

const API = "https://test.api.tellagen.com";
const saved = { ...httpDefaults };
let requests: Array<{ method: string; url: string; headers: Record<string, string>; body?: string }>;
let answers: Array<() => Response>;

beforeEach(() => {
  requests = [];
  answers = [];
  httpDefaults.baseDelayMs = 1;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    requests.push({ method: init?.method ?? "GET", url: String(input), headers: init?.headers as Record<string, string>, body: init?.body as string | undefined });
    return (answers.shift() ?? (() => jsonResponse({ code: "not_found", message: "not found" }, 404)))();
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(httpDefaults, saved);
});

function setup(stdin = "") {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { env: {}, stdout: (text) => out.push(text), stderr: (text) => err.push(text), readStdin: async () => stdin };
  const client = new TellagenClient({ apiUrl: API, apiKey: "tllg_test" });
  return { io, out, err, deps: { client, sleep: async () => {} } };
}

describe("api", () => {
  it("sends a GET with the key to the signed-in Tellagen and prints the JSON", async () => {
    answers = [() => jsonResponse({ incidents: [{ id: 1 }] })];
    const t = setup();
    expect(await apiCommand(["get", "/api/v1/incidents?limit=2"], t.io, t.deps)).toBe(0);
    expect(requests[0]).toMatchObject({ method: "GET", url: `${API}/api/v1/incidents?limit=2` });
    expect(requests[0]!.headers.Authorization).toBe("Bearer tllg_test");
    expect(JSON.parse(t.out.join(""))).toEqual({ incidents: [{ id: 1 }] });
    expect(t.err).toEqual([]);
  });

  it("takes a body as text, from a file and from standard input, and an idempotency key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tellagen-api-"));
    const file = join(dir, "body.json");
    writeFileSync(file, '{"title":"from file"}');
    answers = [1, 2, 3].map(() => () => jsonResponse({ ok: true }));
    const t = setup('{"title":"from stdin"}');
    await apiCommand(["POST", "/api/v1/incidents", "--data", '{"title":"from text"}', "--idempotency-key", "k-1"], t.io, t.deps);
    await apiCommand(["PATCH", "/api/v1/incidents/1", `--data=@${file}`], t.io, t.deps);
    await apiCommand(["PUT", "/api/v1/incidents/1", "--data", "-"], t.io, t.deps);
    expect(requests.map((r) => JSON.parse(r.body!).title)).toEqual(["from text", "from file", "from stdin"]);
    expect(requests[0]!.headers["Idempotency-Key"]).toBe("k-1");
    rmSync(dir, { recursive: true, force: true });
  });

  it("prints nothing for an answer with no content", async () => {
    answers = [() => new Response(null, { status: 204 })];
    const t = setup();
    expect(await apiCommand(["DELETE", "/api/v1/incidents/1/comments/2"], t.io, t.deps)).toBe(0);
    expect(t.out).toEqual([]);
  });

  /** As Tellagen: a PATCH of a key needs the version of the record. */
  const versioned = () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const headers = init?.headers as Record<string, string>;
      requests.push({ method: init?.method ?? "GET", url: String(input), headers, body: init?.body as string | undefined });
      const answer = (body: unknown, status: number, version?: string) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...(version ? { "Tellagen-Resource-Version": version } : {}) } });
      if (init?.method !== "PATCH") return answer({ incident: { id: 8, revision: 3 } }, 200, "3");
      const sent = headers["If-Tellagen-Resource-Version"];
      if (!sent) return answer({ code: "precondition_required", message: "send the version" }, 428);
      if (sent !== "3") return answer({ code: "precondition_failed", message: "changed" }, 412);
      return answer({ incident: { id: 8, revision: 4 } }, 200, "4");
    });
  };

  it("sends the version of the record with --resource-version, and shows the version of a read", async () => {
    versioned();
    const t = setup();
    expect(await apiCommand(["GET", "/api/v1/incidents/8"], t.io, t.deps)).toBe(0);
    expect(t.err.map((line) => JSON.parse(line))).toEqual([{ resource_version: "3" }]);
    expect(JSON.parse(t.out.join(""))).toEqual({ incident: { id: 8, revision: 3 } });
    expect(await apiCommand(["PATCH", "/api/v1/incidents/8", "--data", '{"title":"New title"}', "--resource-version", "3"], t.io, t.deps)).toBe(0);
    expect(requests[1]!.headers["If-Tellagen-Resource-Version"]).toBe("3");
  });

  it("says how to send the version when Tellagen asks for it or it is old", async () => {
    versioned();
    const patch = ["PATCH", "/api/v1/incidents/8", "--data", '{"title":"New title"}'];
    for (const [extra, status] of [[[], 428], [["--resource-version", "2"], 412]] as const) {
      const t = setup();
      expect(await apiCommand([...patch, ...extra], t.io, t.deps)).toBe(1);
      const error = JSON.parse(t.err.join(""));
      expect(error.status).toBe(status);
      expect(error.hint).toContain("--resource-version");
      expect(error.hint).not.toContain("Update the Tellagen MCP server");
    }
    const t = setup();
    expect(await apiCommand([...patch, "--resource-version", "3 OR 1"], t.io, t.deps)).toBe(2);
  });

  it("prints a text answer as it is, and says that a binary answer of a call that worked is not printed", async () => {
    answers = [
      () => new Response("# Postmortem\n", { status: 200, headers: { "Content-Type": "text/markdown; charset=utf-8" } }),
      () => new Response(new Uint8Array([137, 80, 78, 71]), { status: 201, headers: { "Content-Type": "image/png" } }),
      () => new Response("", { status: 200 }),
    ];
    const text = setup();
    expect(await apiCommand(["GET", "/api/v1/incidents/8/postmortem/versions/1/export"], text.io, text.deps)).toBe(0);
    expect(text.out.join("")).toBe("# Postmortem\n");
    const binary = setup();
    expect(await apiCommand(["POST", "/api/v1/things"], binary.io, binary.deps)).toBe(1);
    expect(JSON.parse(binary.err.join(""))).toMatchObject({ code: "answer_not_printed", status: 201 });
    expect(binary.err.join("")).toContain("The request succeeded");
    expect(binary.out).toEqual([]);
    const empty = setup();
    expect(await apiCommand(["DELETE", "/api/v1/things/1"], empty.io, empty.deps)).toBe(0);
    expect(empty.out).toEqual([]);
  });

  it("gives the error as JSON on standard error with exit 1", async () => {
    answers = [() => jsonResponse({ code: "forbidden", message: "no" }, 403)];
    const t = setup();
    expect(await apiCommand(["GET", "/api/v1/incidents"], t.io, t.deps)).toBe(1);
    expect(JSON.parse(t.err.join(""))).toMatchObject({ error: true, status: 403, code: "forbidden" });
  });

  it("refuses a path that could send the key somewhere else, and sends nothing", async () => {
    for (const path of ["https://evil.example/api/v1/x", "//evil.example/api/v1/x", "/api/v2/x", "/api/v1/../../x", "/api/v1/%2e%2e/x", "/api/v1/a b"]) {
      expect(apiPath(path), path).toBeUndefined();
      const t = setup();
      expect(await apiCommand(["GET", path], t.io, t.deps), path).toBe(2);
    }
    const t = setup();
    expect(await apiCommand(["GET", "/api/v1/incidents", "--data", "{}"], t.io, t.deps)).toBe(2);
    expect(await apiCommand(["POST", "/api/v1/incidents", "--data", "{"], t.io, t.deps)).toBe(2);
    expect(await apiCommand(["HEAD", "/api/v1/incidents"], t.io, t.deps)).toBe(2);
    expect(requests).toEqual([]);
  });

  it("is a command of the program", async () => {
    const t = setup();
    expect(await runCli("api", ["--help"], t.io)).toBe(0);
    expect(await runCli("events", ["--help"], t.io)).toBe(0);
    expect(t.out.join("")).toContain("Usage: tellagen-mcp-server api");
    expect(t.out.join("")).toContain("Usage: tellagen-mcp-server events");
  });
});

describe("events", () => {
  const event = (n: number) => ({ event_id: `e${n}`, name: "incident.created", cursor: `c${n}` });
  const feed = (events: unknown[], cursor: string) => () => jsonResponse({ events, cursor, next_poll_ms: 0, truncated: false });

  it("asks once after the cursor, prints each event on a line and ends with the next cursor", async () => {
    answers = [feed([event(1), event(2)], "c2")];
    const t = setup();
    expect(await eventsCommand(["--after", "c0", "--types", "incident.created", "--once"], t.io, t.deps)).toBe(0);
    const url = new URL(requests[0]!.url);
    expect(url.pathname).toBe("/api/v1/events");
    expect(Object.fromEntries(url.searchParams)).toEqual({ wait: "25", after: "c0", types: "incident.created" });
    expect(t.out.map((line) => JSON.parse(line))).toEqual([event(1), event(2), { cursor: "c2" }]);
  });

  it("follows the feed from now, passing each cursor on, and survives a passing error", async () => {
    answers = [feed([], "c0"), () => jsonResponse({ code: "rate_limited", message: "slow down" }, 429), feed([event(1)], "c1")];
    const t = setup();
    let polls = 0;
    expect(await eventsCommand([], t.io, { ...t.deps, stop: () => polls++ >= 3 })).toBe(0);
    expect(requests.map((r) => new URL(r.url).searchParams.get("after"))).toEqual([null, "c0", "c0"]);
    expect(t.out.map((line) => JSON.parse(line))).toEqual([event(1)]);
    expect(t.err.join("")).toContain("asked again in 5 seconds");
  });

  it("waits before it asks a Tellagen that does not hold the request", async () => {
    answers = [feed([], "c0"), feed([], "c0")];
    const t = setup();
    const waits: number[] = [];
    let polls = 0;
    await eventsCommand(["--after", "c0"], t.io, { ...t.deps, sleep: async (ms) => void waits.push(ms), stop: () => polls++ >= 2 });
    expect(waits).toEqual([5_000, 5_000]);
  });

  it("ends with the error when the feed refuses the key or is not there", async () => {
    for (const [status, code] of [[403, "agent_platform_disabled"], [404, "not_found"], [401, "unauthorized"]] as const) {
      answers = [() => jsonResponse({ code, message: "no" }, status)];
      const t = setup();
      expect(await eventsCommand([], t.io, t.deps), code).toBe(1);
      expect(t.err.join("")).toContain(code);
    }
  });
});
