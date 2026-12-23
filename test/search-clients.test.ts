/** A client that searches for tools gets every toolset, unless the person named the sets. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TellagenClient } from "../src/client.js";
import { readConfig } from "../src/config.js";
import { searchesForTools } from "../src/identity.js";
import { createServer, type CreateServerOptions } from "../src/server.js";
import { DEFAULT_TOOLSETS, TOOL_CATALOG } from "../src/tools/catalog.js";

async function names(clientName: string, options: CreateServerOptions) {
  const server = createServer(new TellagenClient({ apiUrl: "https://test.api.tellagen.com", apiKey: "tllg_test" }), options);
  const client = new Client({ name: clientName, version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const listed = (await client.listTools()).tools.map((tool) => tool.name);
  await client.close();
  return listed;
}

const all = TOOL_CATALOG.map((entry) => entry.name);
const on = { toolsets: DEFAULT_TOOLSETS, allToolsetsWhenClientSearches: true };
const inDefault = TOOL_CATALOG.filter((entry) => DEFAULT_TOOLSETS.includes(entry.toolset)).map((entry) => entry.name);

afterEach(() => vi.unstubAllEnvs());

describe("toolsets for a client that searches for tools", () => {
  it("are all on for Claude Code and Codex", async () => {
    vi.stubEnv("ENABLE_TOOL_SEARCH", "");
    for (const name of ["claude-code", "codex-mcp-client"]) {
      expect(await names(name, on), name).toEqual(expect.arrayContaining(all));
    }
  });

  it("stay as they are for another client, and when the person named them", async () => {
    vi.stubEnv("ENABLE_TOOL_SEARCH", "");
    for (const [client, options] of [
      ["cursor-vscode", on],
      ["some-client", on],
      ["claude-code", { toolsets: DEFAULT_TOOLSETS }],
    ] as const) {
      const listed = await names(client, options);
      expect(listed.filter((name) => all.includes(name)), client).toEqual(inDefault);
    }
  });

  it("stay as they are when Claude Code is told not to search", async () => {
    vi.stubEnv("ENABLE_TOOL_SEARCH", "false");
    expect((await names("claude-code", on)).filter((name) => all.includes(name))).toEqual(inDefault);
    expect(searchesForTools({ name: "codex", label: "Codex", version: "1" }, { ENABLE_TOOL_SEARCH: "false" })).toBe(true);
  });

  it("reads from the settings whether the person named the sets", () => {
    expect(readConfig({}, []).toolsetsChosen).toBe(false);
    expect(readConfig({ TELLAGEN_TOOLSETS: " " }, []).toolsetsChosen).toBe(false);
    expect(readConfig({ TELLAGEN_TOOLSETS: "diagnosis" }, []).toolsetsChosen).toBe(true);
    expect(readConfig({}, ["--toolsets=incidents"]).toolsetsChosen).toBe(true);
  });
});
