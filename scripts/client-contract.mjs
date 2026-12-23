#!/usr/bin/env node
/**
 * What real Claude Code and Codex hand to their model from this server.
 *
 * Both clients run against a fake model on this computer, so the test needs no
 * account, no key and no sign-in, and it sends nothing to a model provider. It
 * fails when a client cuts, drops or refuses something of the server: a tool,
 * a field description, the instructions or a long tool answer.
 *
 * Build first. A client that is not installed is skipped; set
 * TELLAGEN_REQUIRE_CLIENTS=1 (CI does) to make that a failure. CLAUDE_BIN and
 * CODEX_BIN name other binaries.
 */
import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Ajv2020 } from "ajv/dist/2020.js";

import { createSandbox } from "./isolated-env.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const server = join(root, "dist", "index.js");
const CLIENT_TIMEOUT_MS = 150_000;
/** The tools whose field descriptions a model cannot work without. */
const CORE = [
  "tellagen_complete_investigation",
  "tellagen_amend_investigation",
  "tellagen_post_finding",
  "tellagen_post_trace_step",
  "tellagen_build_fix_option",
  "tellagen_build_figure",
  "tellagen_submit_postmortem_runbook_candidates",
];

const failures = [];
const check = (ok, message) => {
  console.log(`${ok ? "ok" : "FAIL"}: ${message}`);
  if (!ok) failures.push(message);
};

function findClient(name, override) {
  const candidates = override ? [override] : (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, name));
  return candidates.find((file) => {
    try {
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** How many field descriptions a schema carries. */
function descriptions(node) {
  if (Array.isArray(node)) return node.reduce((sum, item) => sum + descriptions(item), 0);
  if (!node || typeof node !== "object") return 0;
  const own = typeof node.description === "string" ? 1 : 0;
  return Object.values(node).reduce((sum, value) => sum + descriptions(value), own);
}

/**
 * The fake model and, on the same port, a Tellagen that knows nothing. `claude`
 * and `codex` each say what the model answers to their nth request.
 */
async function fakeServer() {
  const state = { claude: [], codex: [], claudeTurn: () => undefined, codexTurn: () => undefined };
  const sse = (res, events) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const data of events) res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
    res.end();
  };
  const json = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const http = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const path = req.url.split("?")[0];
      if (path.endsWith("/messages/count_tokens")) return json(res, 200, { input_tokens: Math.round(raw.length / 4) });
      if (path.endsWith("/messages")) {
        const body = JSON.parse(raw);
        state.claude.push(body);
        const call = state.claudeTurn(state.claude.length, body);
        const block = call ? { type: "tool_use", id: "toolu_1", name: call.name, input: {} } : { type: "text", text: "" };
        const delta = call ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) } : { type: "text_delta", text: "ok" };
        return sse(res, [
          { type: "message_start", message: { id: `msg_${state.claude.length}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
          { type: "content_block_start", index: 0, content_block: block },
          { type: "content_block_delta", index: 0, delta },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
          { type: "message_stop" },
        ]);
      }
      if (path.endsWith("/responses")) {
        const body = JSON.parse(raw);
        state.codex.push(body);
        const n = state.codex.length;
        const item = state.codexTurn(n, body) ?? { type: "message", id: `m${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
        return sse(res, [
          { type: "response.created", response: { id: `r${n}` } },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response: { id: `r${n}`, output: [item], usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } },
        ]);
      }
      return json(res, 404, { code: "not_found", message: "not found" });
    });
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  return { state, url: `http://127.0.0.1:${http.address().port}`, close: () => { http.closeAllConnections(); http.close(); } };
}

/** Runs a client to its end. It never reads the terminal. */
function run(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), CLIENT_TIMEOUT_MS);
    child.on("error", (error) => resolve({ code: -1, output: error.message }));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

/** The server as it answers any MCP client: what the two real clients are compared with. */
async function reference(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [server], env, stderr: "ignore" });
  const client = new Client({ name: "contract-reference", version: "1.0.0" });
  await client.connect(transport);
  const found = {
    instructions: client.getInstructions() ?? "",
    tools: (await client.listTools()).tools,
  };
  const guide = await client.callTool({ name: "tellagen_get_guide", arguments: { topic: "completion" } });
  found.guide = guide.content[0].text;
  await client.close();
  const all = new StdioClientTransport({ command: process.execPath, args: [server, "--toolsets", "all"], env, stderr: "ignore" });
  const everything = new Client({ name: "contract-reference", version: "1.0.0" });
  await everything.connect(all);
  found.all = (await everything.listTools()).tools;
  await everything.close();
  return found;
}

async function claudeChecks(binary, fake, sandbox, serverEnv, expected) {
  const work = join(sandbox.dir, "work-claude");
  mkdirSync(work, { recursive: true });
  const config = join(sandbox.dir, "mcp.json");
  writeFileSync(config, JSON.stringify({ mcpServers: { tellagen: { command: process.execPath, args: [server], env: serverEnv } } }));
  const env = {
    ...sandbox.env,
    ANTHROPIC_BASE_URL: fake.url,
    ANTHROPIC_API_KEY: "sk-ant-fake-model-on-this-computer",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
  };
  const claude = async (extraEnv, extraArgs = []) => {
    fake.state.claude = [];
    const result = await run(
      binary,
      ["-p", "Say ok.", "--mcp-config", config, "--strict-mcp-config", "--model", "claude-sonnet-5-6", "--permission-mode", "dontAsk", ...extraArgs],
      { cwd: work, env: { ...env, ...extraEnv } },
    );
    check(result.code === 0 && fake.state.claude.length > 0, `Claude Code ran${result.code === 0 ? "" : `: exit ${result.code} ${result.output.slice(-600)}`}`);
    return fake.state.claude;
  };
  const prefixed = (name) => `mcp__tellagen__${name}`;
  const carries = (request, text) => JSON.stringify(request).includes(JSON.stringify(text).slice(1, -1));

  // With tool search, as Claude Code starts: the model sees every name and loads a schema when it needs one.
  fake.state.claudeTurn = () => undefined;
  const [first] = await claude({});
  if (!first) return;
  const seen = JSON.stringify(first);
  const unnamed = expected.all.filter((tool) => !new RegExp(`${prefixed(tool.name)}(?![a-z_])`).test(seen)).map((tool) => tool.name);
  check(unnamed.length === 0, `Claude Code names all ${expected.all.length} tools to the model${unnamed.length ? `; missing: ${unnamed.join(", ")}` : ""}`);
  check(carries(first, expected.instructions.slice(-200)) && carries(first, expected.instructions.slice(0, 200)), "Claude Code gives the model the whole server instructions");

  // With tool search off: every definition is in the request, so nothing of it may be changed.
  fake.state.claudeTurn = (n) => (n === 1 ? { name: prefixed("tellagen_get_guide"), input: { topic: "completion" } } : undefined);
  const requests = await claude({ ENABLE_TOOL_SEARCH: "false" }, ["--allowedTools", prefixed("tellagen_get_guide")]);
  if (requests.length === 0) return;
  const tools = new Map((requests[0].tools ?? []).map((tool) => [tool.name, tool]));
  const absent = expected.tools.filter((tool) => !tools.has(prefixed(tool.name))).map((tool) => tool.name);
  check(absent.length === 0, `Claude Code loads the ${expected.tools.length} default tools${absent.length ? `; missing: ${absent.join(", ")}` : ""}`);
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  const invalid = [];
  const cut = [];
  for (const tool of expected.tools) {
    const given = tools.get(prefixed(tool.name));
    if (!given) continue;
    const { $schema: _draft, ...schema } = given.input_schema;
    if (!ajv.validateSchema(schema)) invalid.push(tool.name);
    if (!given.description.startsWith(tool.description) || descriptions(schema) < descriptions(tool.inputSchema)) cut.push(tool.name);
  }
  check(invalid.length === 0, `every input schema is valid JSON Schema 2020-12${invalid.length ? `; not: ${invalid.join(", ")}` : ""}`);
  check(cut.length === 0, `no tool description and no field description is cut${cut.length ? `; cut: ${cut.join(", ")}` : ""}`);
  const answered = requests[1];
  check(Boolean(answered) && carries(answered, expected.guide.slice(-300)), `a ${expected.guide.length} character tool answer reaches the model whole`);
}

async function codexChecks(binary, fake, sandbox, serverEnv, expected) {
  const work = join(sandbox.dir, "work-codex");
  mkdirSync(work, { recursive: true });
  mkdirSync(sandbox.env.CODEX_HOME, { recursive: true });
  const toml = (value) => JSON.stringify(value);
  writeFileSync(
    join(sandbox.env.CODEX_HOME, "config.toml"),
    [
      'model = "gpt-5.5"',
      'model_provider = "fake"',
      "check_for_update_on_startup = false",
      "[analytics]",
      "enabled = false",
      "[model_providers.fake]",
      'name = "fake"',
      `base_url = ${toml(`${fake.url}/v1`)}`,
      'wire_api = "responses"',
      'env_key = "FAKE_MODEL_KEY"',
      "[mcp_servers.tellagen]",
      `command = ${toml(process.execPath)}`,
      `args = [${toml(server)}]`,
      "startup_timeout_sec = 60",
      "[mcp_servers.tellagen.env]",
      ...Object.entries(serverEnv).map(([name, value]) => `${toml(name)} = ${toml(value)}`),
      "",
    ].join("\n"),
  );
  // The model searches for each tool by the words of its name and of its description.
  const wanted = [...CORE, "tellagen_propose_severity"];
  const listed = new Map(expected.all.map((tool) => [tool.name, tool]));
  const words = (name) => `${name.replaceAll("_", " ")} ${listed.get(name).description.slice(0, 160)}`;
  fake.state.codex = [];
  fake.state.codexTurn = (n) =>
    n <= wanted.length
      ? { type: "tool_search_call", id: `ts${n}`, call_id: `call_ts${n}`, status: "completed", execution: "client", arguments: { query: words(wanted[n - 1]), limit: 8 } }
      : undefined;
  const result = await run(binary, ["exec", "--skip-git-repo-check", "Say ok."], { cwd: work, env: { ...sandbox.env, FAKE_MODEL_KEY: "fake-model-on-this-computer" } });
  check(result.code === 0 && fake.state.codex.length > wanted.length, `Codex ran${result.code === 0 ? "" : `: exit ${result.code} ${result.output.slice(-600)}`}`);

  const found = new Map();
  let instructions = "";
  for (const item of fake.state.codex.at(-1)?.input ?? []) {
    if (item.type !== "tool_search_output") continue;
    for (const namespace of item.tools ?? []) {
      // The search can also return tools that Codex has of its own.
      if (namespace.name !== "mcp__tellagen") continue;
      instructions = namespace.description ?? instructions;
      for (const tool of namespace.tools ?? []) found.set(tool.name, tool);
    }
  }
  check(found.has("tellagen_propose_severity"), "Codex finds a tool of a toolset that other clients have off");
  check(instructions.length > 0 && expected.instructions.startsWith(instructions.slice(0, 500)), "Codex gives the model the server instructions");
  for (const name of CORE) {
    const tool = found.get(name);
    const want = descriptions(listed.get(name).inputSchema);
    const got = tool ? descriptions(tool.parameters) : 0;
    check(Boolean(tool) && got >= want, `Codex keeps the field descriptions of ${name} (${tool ? `${got} of ${want}` : "the search did not return the tool"})`);
  }
}

const clients = [
  { name: "claude", binary: findClient("claude", process.env.CLAUDE_BIN), checks: claudeChecks },
  { name: "codex", binary: findClient("codex", process.env.CODEX_BIN), checks: codexChecks },
];
for (const client of clients.filter((client) => !client.binary)) {
  if (process.env.TELLAGEN_REQUIRE_CLIENTS) check(false, `${client.name} is required and is not installed`);
  else console.log(`skip: ${client.name} is not installed`);
}

if (clients.some((client) => client.binary)) {
  const sandbox = createSandbox();
  const fake = await fakeServer();
  try {
    sandbox.proveIsolation();
    // A made-up key and the fake Tellagen: the server sends nothing anywhere else.
    const serverEnv = { ...sandbox.env, TELLAGEN_API_KEY: "tllg_fake_contract_key", TELLAGEN_API_URL: fake.url };
    const expected = await reference(serverEnv);
    for (const client of clients.filter((client) => client.binary)) {
      await client.checks(client.binary, fake, sandbox, serverEnv, expected);
    }
  } finally {
    fake.close();
    sandbox.remove();
  }
}

if (failures.length > 0) {
  console.error(`${failures.length} check(s) failed`);
  process.exit(1);
}
