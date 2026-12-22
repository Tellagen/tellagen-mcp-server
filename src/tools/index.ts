import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { TellagenClient } from "../client.js";
import { formatError } from "../errors.js";
import { markLeadsInText } from "../cause-lead.js";
import { resolveIncidentId } from "../incident-ref.js";
import { KeyAccess, keyBlock } from "../key-access.js";
import { withAllowedValues } from "../workspace-values.js";
import { INCIDENT_ARGUMENTS, toolInput } from "./input-schema.js";
import { advertisedSchema, type Schema } from "./advertised.js";
import { decorateToolResult, type ToolResultLike } from "../run-events.js";
import {
  DEFAULT_TOOLSETS,
  ENABLE_TOOLSET_TITLE,
  ENABLE_TOOLSET_TOOL,
  TOOL_CATALOG,
  TOOLSETS,
  TOOLSET_SUMMARY,
  type Toolset,
  type ToolCatalogEntry,
  type ToolsetSelection,
  toolAnnotations,
} from "./catalog.js";
import { registerIncidentTools } from "./incidents.js";
import { registerAskTools } from "./ask.js";
import { registerInvestigationTools } from "./investigations.js";
import { registerCauseTools } from "./causes.js";
import { registerFindingTools } from "./findings.js";
import { registerAmendmentTools } from "./amendments.js";
import { registerRunRequestTools } from "./requests.js";
import { registerTimelineTools } from "./timeline.js";
import { registerContextTools } from "./context.js";
import { registerDatasourceTools } from "./datasources.js";
import { registerDiagnosticTools } from "./diagnostics.js";
import { registerPostmortemRunbookTools } from "./postmortem-runbooks.js";
import { registerResponseTools } from "./response.js";
import { registerProposalTools } from "./proposals.js";
import { registerFigureTools } from "./figures.js";
import { registerFixOptionTools } from "./fix-options.js";
import { registerSourceLinkTools } from "./source-links.js";
import { registerAttachmentTools } from "./attachments.js";
import { registerHistoryTools } from "./history.js";
import { GUIDE_TOOL, registerGuideTool, type FullSchemaSource } from "./guide.js";
import { registerResumeTools } from "./resume.js";
import { registerNextInvestigationTools } from "./next.js";
import { registerSignInTool } from "./signin.js";
import type { SignInManager } from "../signin.js";

type ToolHandler = (args: Record<string, unknown>, extra?: unknown) => Promise<ToolResultLike>;
type ToolConfig = Record<string, unknown>;
/** What registerTool gives back. `enabled` decides whether the tool is listed and may be called. */
type ToolHandle = { enabled?: boolean; inputSchema?: unknown } | undefined | void;
type RequestHandler = (request: { params: { name?: string } }, extra: unknown) => Promise<unknown>;

export interface RegisterToolsOptions {
  /**
   * The toolsets that are listed at the start. Left out, every tool is
   * listed; the server entry point passes the person's choice.
   */
  toolsets?: ToolsetSelection;
  /** The browser sign-in of this process. Left out, no sign-in tool is listed. */
  signIn?: SignInManager;
  /**
   * Leave out the tools the key cannot use. The server entry point turns it
   * on; without it every tool of the chosen toolsets is listed and Tellagen
   * is not asked about the key.
   */
  keyAccess?: boolean;
  /** Show every schema in full in the tool list, as tellagen_get_guide returns it. */
  fullSchemas?: boolean;
}

/** Runs a tool only when Tellagen can be reached with a key, and adds waiting lines to its answer. */
function guarded(client: TellagenClient, handler: ToolHandler): ToolHandler {
  return async (args, extra) => {
    const problem = await client.accessProblem();
    if (problem) {
      return { content: [{ type: "text", text: formatError(problem) }], isError: true };
    }
    try {
      // An incident given as text (INC-...) becomes its ID before the tool runs.
      for (const name of INCIDENT_ARGUMENTS) {
        const value = args?.[name];
        if (typeof value === "string") args = { ...args, [name]: await resolveIncidentId(client, value) };
      }
    } catch (err) {
      return { content: [{ type: "text", text: formatError(err) }], isError: true };
    }
    const named = [args?.investigation_run_id, args?.run_id].find(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
    const result = await handler(args, extra);
    // Every tool answer passes here: a lead from a past incident is cleaned and marked as untrusted data.
    for (const item of result?.content ?? []) {
      if (item.type !== "text" || typeof item.text !== "string") continue;
      item.text = markLeadsInText(item.text);
      // A refused severity or status is answered with the values the workspace takes.
      if (result.isError) item.text = await withAllowedValues(client, args ?? {}, item.text);
    }
    return decorateToolResult(client, result, named?.trim());
  };
}

/**
 * Replaces the handler of one MCP request with one that runs around it. The
 * SDK has no hook for this; with another SDK the request is left as it is.
 */
function aroundRequest(server: McpServer, method: string, wrap: (next: RequestHandler) => RequestHandler): void {
  const handlers = (server.server as unknown as { _requestHandlers?: Map<string, RequestHandler> })?._requestHandlers;
  const next = handlers?.get(method);
  if (next) handlers!.set(method, wrap(next));
}

/**
 * Makes a registered tool refuse arguments it does not have. The SDK reads the
 * schema of the handle at each list and call.
 */
function makeStrict(name: string, handle: ToolHandle, declared: unknown, client: TellagenClient): void {
  if (handle) handle.inputSchema = toolInput(name, declared, () => client.session.keyKind);
}

/** The answer to a call of a tool that is not listed: why, and what to do. */
function notListed(entry: ToolCatalogEntry, blocked: string | undefined) {
  const body = blocked
    ? {
        error: true,
        code: "key_cannot_use_tool",
        message: `${entry.name} is not available: ${blocked}.`,
        hint: "Do not look for another way to do this. Tell the person. An admin can make a key with that access in Tellagen, under Settings > API Keys.",
      }
    : {
        error: true,
        code: "toolset_off",
        toolset: entry.toolset,
        message: `${entry.name} is in the ${entry.toolset} toolset, which is off.`,
        hint: `Call ${ENABLE_TOOLSET_TOOL} with {"toolset":"${entry.toolset}"}, then call ${entry.name} again.`,
      };
  return { content: [{ type: "text", text: JSON.stringify(body) }], isError: true };
}

/**
 * Register the Tellagen MCP tools on the server, in the fixed order of the
 * catalog, each with its read-only and destructive annotations. Tools of a
 * toolset that is off stay registered and hidden, so tellagen_enable_toolset
 * can list them later.
 */
export function registerAllTools(
  server: McpServer,
  client: TellagenClient,
  options: RegisterToolsOptions = {},
): KeyAccess | undefined {
  const collected = new Map<string, { config: ToolConfig; handler: ToolHandler }>();
  const collector = {
    registerTool(name: string, config: ToolConfig, handler: ToolHandler) {
      if (collected.has(name)) throw new Error(`tool registered twice: ${name}`);
      collected.set(name, { config, handler });
    },
  } as unknown as McpServer;

  registerIncidentTools(collector, client);
  registerAskTools(collector, client);
  registerInvestigationTools(collector, client);
  registerFindingTools(collector, client);
  registerAmendmentTools(collector, client);
  registerRunRequestTools(collector, client);
  registerCauseTools(collector, client);
  registerTimelineTools(collector, client);
  registerContextTools(collector, client);
  registerDatasourceTools(collector, client);
  registerDiagnosticTools(collector, client);
  registerPostmortemRunbookTools(collector, client);
  registerResponseTools(collector, client);
  registerProposalTools(collector, client);
  registerFigureTools(collector, client);
  registerFixOptionTools(collector);
  registerSourceLinkTools(collector, client);
  registerAttachmentTools(collector, client);
  registerResumeTools(collector, client);
  registerNextInvestigationTools(collector, client);
  registerHistoryTools(collector, client);
  const guide: FullSchemaSource = {};
  registerGuideTool(collector, guide);

  const selection = options.toolsets ?? "all";
  const on = new Set<Toolset>(selection === "all" ? TOOLSETS : selection);
  const registered = new Map<string, { entry: ToolCatalogEntry; handle: ToolHandle }>();
  const register = server.registerTool.bind(server) as unknown as (
    name: string,
    config: ToolConfig,
    handler: ToolHandler,
  ) => ToolHandle;

  for (const entry of TOOL_CATALOG) {
    const tool = collected.get(entry.name);
    if (!tool) throw new Error(`the tool catalog names a tool that is not registered: ${entry.name}`);
    collected.delete(entry.name);
    const handle = register(
      entry.name,
      { ...tool.config, title: entry.title, annotations: toolAnnotations(entry) },
      // The guide is in the package, so it needs no sign-in and no call to Tellagen.
      entry.name === GUIDE_TOOL ? tool.handler : guarded(client, tool.handler),
    );
    makeStrict(entry.name, handle, tool.config.inputSchema, client);
    if (handle && !on.has(entry.toolset)) handle.enabled = false;
    registered.set(entry.name, { entry, handle });
  }
  if (collected.size > 0) {
    throw new Error(`tools missing from the tool catalog: ${[...collected.keys()].join(", ")}`);
  }

  /**
   * Lists the tools of the toolsets that are on and that the key can use, and
   * tells the client once when that changed the list.
   */
  const refresh = () => {
    let changed = false;
    for (const { entry, handle } of registered.values()) {
      if (!handle) continue;
      // Not handle.enable(): that sends one notice for each tool.
      const listed = on.has(entry.toolset) && !keyBlock(entry, access?.current());
      if (handle.enabled !== listed) {
        handle.enabled = listed;
        changed = true;
      }
    }
    if (changed) server.sendToolListChanged();
  };
  const access = options.keyAccess ? new KeyAccess(client, () => refresh()) : undefined;

  const enabled = () => TOOLSETS.filter((toolset) => on.has(toolset));
  const enable = (toolset: string) => {
    const wanted = toolset === "all" ? [...TOOLSETS] : TOOLSETS.filter((name) => name === toolset);
    const added = wanted.filter((name) => !on.has(name));
    for (const name of added) on.add(name);
    if (added.length > 0) refresh();
    return { enabled: enabled(), added };
  };
  client.session.toolsets = { enable, enabled };

  const enableInput = { toolset: z.enum([...TOOLSETS, "all"]).describe("The toolset to turn on, or all") };
  const enableHandle = register(
    ENABLE_TOOLSET_TOOL,
    {
      title: ENABLE_TOOLSET_TITLE,
      description: `Turn on another set of Tellagen tools for this session. The client is told that the tool list changed. Sets: ${TOOLSETS.map((name) => `${name} (${TOOLSET_SUMMARY[name].replace(/\.$/, "")})`).join("; ")}; all turns every set on. It changes nothing in Tellagen.`,
      inputSchema: enableInput,
      annotations: { title: ENABLE_TOOLSET_TITLE, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const result = enable(String(args.toolset));
      const added = TOOL_CATALOG.filter((entry) => result.added.includes(entry.toolset));
      const tools = added.filter((entry) => !keyBlock(entry, access?.current())).map((entry) => entry.name);
      const unusable = added.filter((entry) => keyBlock(entry, access?.current())).map((entry) => entry.name);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              enabled_toolsets: result.enabled,
              added_toolsets: result.added,
              added_tools: tools,
              ...(unusable.length > 0 ? { not_usable_with_this_key: unusable } : {}),
              message:
                result.added.length > 0
                  ? "The tools are listed now. If your client does not show them yet, ask the person to reconnect this MCP server."
                  : "That toolset was already on.",
            }),
          },
        ],
      };
    },
  );

  makeStrict(ENABLE_TOOLSET_TOOL, enableHandle, enableInput, client);

  if (options.signIn) registerSignInTool(strictRegistrar(server, client), client, options.signIn);

  // A tool list waits a moment for what the key may do, so the first list is the
  // right one, and shows the large write tools in the shape that fits every client.
  aroundRequest(server, "tools/list", (next) => {
    guide.fullSchema = async (name) => {
      const full = (await next({ method: "tools/list", params: {} } as never, {} as never)) as { tools: Array<{ name: string; inputSchema: Schema }> };
      return full.tools.find((tool) => tool.name === name)?.inputSchema;
    };
    return async (request, extra) => {
      await access?.settled();
      const result = (await next(request, extra)) as { tools: Array<{ name: string; inputSchema: Schema }> };
      if (options.fullSchemas) return result;
      return { ...result, tools: result.tools.map((tool) => ({ ...tool, inputSchema: advertisedSchema(tool.name, tool.inputSchema) })) };
    };
  });
  aroundRequest(server, "tools/call", (next) => async (request, extra) => {
    const tool = registered.get(request.params.name ?? "");
    if (tool?.handle && tool.handle.enabled === false) {
      return notListed(tool.entry, keyBlock(tool.entry, access?.current()));
    }
    return next(request, extra);
  });
  return access;
}

/** The server, with a registerTool that refuses unknown arguments like every other tool. */
function strictRegistrar(server: McpServer, client: TellagenClient): McpServer {
  return {
    registerTool(name: string, config: ToolConfig, handler: ToolHandler) {
      const register = server.registerTool.bind(server) as unknown as (n: string, c: ToolConfig, h: ToolHandler) => ToolHandle;
      makeStrict(name, register(name, config, handler), config.inputSchema, client);
    },
  } as unknown as McpServer;
}
