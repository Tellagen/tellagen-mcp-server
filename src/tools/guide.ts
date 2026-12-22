/**
 * The guide as a tool, for a client that lists tools and cannot read MCP
 * resources. It returns the same text as the resources, and the full input
 * schema of a tool whose listed schema is the short one.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { GUIDE_RESOURCES, OTHER_GUIDE_RESOURCES, guideResourceText, loadSkillGuide } from "../guide-resources.js";
import { ADVERTISED } from "./advertised.js";
import { FIGURE_GUIDE } from "./figures.js";

export const GUIDE_TOOL = "tellagen_get_guide";

/** The tools whose listed schema is shorter than what they accept. */
export const SCHEMA_TOPICS: readonly string[] = Object.keys(ADVERTISED);

const RESOURCES = [...GUIDE_RESOURCES, ...OTHER_GUIDE_RESOURCES];

/** The last part of each guide resource address, such as findings or completion. */
export const GUIDE_TOPICS: readonly string[] = [...RESOURCES.map((resource) => resource.uri.split("/").at(-1)!), "figures"];

/** Where the full schema of a tool comes from. The tool registry sets it. */
export interface FullSchemaSource {
  fullSchema?: (tool: string) => Promise<unknown>;
}

/** The topic of what a model asked for: a name, or the address of a guide resource. */
export function guideTopic(asked: string): string {
  const topic = asked.trim().replace(/^resource:\/\/tellagen\//, "").replace(/^guide\//, "");
  return topic === "figure-guide" ? "figures" : topic;
}

const text = (value: string, isError = false) => ({
  content: [{ type: "text" as const, text: value }],
  ...(isError ? { isError: true } : {}),
});

export function registerGuideTool(server: McpServer, source: FullSchemaSource): void {
  server.registerTool(
    GUIDE_TOOL,
    {
      description: `Read a part of the Tellagen guide, when your client cannot read MCP resources. Topics: ${GUIDE_TOPICS.join(", ")}. schema/<tool name> gives every input field of ${SCHEMA_TOPICS.join(", ")}. It changes nothing.`,
      inputSchema: {
        topic: z.string().max(120).describe("One topic of the list, a resource://tellagen/... address of a guide, or schema/<tool name>"),
      },
    },
    async ({ topic }: { topic: string }) => {
      const wanted = guideTopic(topic);
      if (wanted === "figures") return text(FIGURE_GUIDE);
      const resource = RESOURCES.find((item) => item.uri.endsWith(`/${wanted}`));
      if (resource) return text(guideResourceText(loadSkillGuide(), resource));
      const tool = wanted.startsWith("schema/") ? wanted.slice("schema/".length) : undefined;
      if (tool && SCHEMA_TOPICS.includes(tool)) {
        const schema = await source.fullSchema?.(tool);
        if (schema) return text(JSON.stringify(schema));
        return text(`The schema of ${tool} is not available in this session, because the tool is not listed. Turn on its toolset first.`, true);
      }
      return text(
        `There is no topic "${topic.slice(0, 80)}". Topics: ${GUIDE_TOPICS.join(", ")}, and schema/<tool name> for ${SCHEMA_TOPICS.join(", ")}.`,
        true,
      );
    },
  );
}
