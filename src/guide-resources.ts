import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * The parts of the guide a model reads when it needs them. The server
 * instructions stay short and name these; the pickup answer names the ones
 * that apply to the run. Each resource is cut from SKILL.md by heading, so
 * the guide has one source.
 */
export interface GuideResource {
  name: string;
  uri: string;
  title: string;
  description: string;
  /** The `## ` headings of SKILL.md that make up the resource, in order. */
  headings: readonly string[];
  /** When the pickup answer names it: on every run, or only with matched runbooks. */
  when: "always" | "runbooks";
  /** The moment to read it, as the pickup answer says it. */
  readWhen: string;
}

export const SKILL_GUIDE_URI = "resource://tellagen/skill-guide";

export const GUIDE_RESOURCES: readonly GuideResource[] = [
  {
    name: "guide-findings",
    uri: "resource://tellagen/guide/findings",
    title: "Tellagen Finding Rules",
    description:
      "How to post a finding: the fields, finding types and roles, evidence refs with links or a command, screenshots, and the question form of a blocking gap.",
    headings: ["## Posting findings", "## Choosing finding types"],
    when: "always",
    readWhen: "before you post your first finding",
  },
  {
    name: "guide-completion",
    uri: "resource://tellagen/guide/completion",
    title: "Tellagen Completion Rules",
    description:
      "How to complete a run: the five things to do first, the result_summary with its headline, the causal chain, ruled out, coverage and unknowns, change refs for a regression, and the warnings.",
    headings: ["## Before you complete a run", "## Diagnosis structure", "## Regression and CI failures"],
    when: "always",
    readWhen: "before you complete the run",
  },
  {
    name: "guide-fixes",
    uri: "resource://tellagen/guide/fixes",
    title: "Tellagen Fix Option Rules",
    description:
      "How to lead with how to fix it: build fix options with tellagen_build_fix_option, read the file before you recommend a change, keep the change small, keep the tempting wrong option as not recommended, never invent a rollback method, and read our own code from a local checkout.",
    headings: ["## How to fix it"],
    when: "always",
    readWhen: "before you recommend a fix, and when the pickup has code_locations",
  },
  {
    name: "guide-runbook-checks",
    uri: "resource://tellagen/guide/runbook-checks",
    title: "Tellagen Runbook Check Rules",
    description:
      "How to cite the frozen runbooks of a run: the guidance basis of a trace step, structured check attempts, source resolutions and fallbacks, gaps, and reuse hints.",
    headings: ["## Guidance lineage on trace steps", "## Structured v2 runbook checks"],
    when: "runbooks",
    readWhen: "before you run a check of a matched runbook",
  },
];

/** Guides the pickup answer does not name: they belong to other work. */
export const OTHER_GUIDE_RESOURCES: readonly GuideResource[] = [
  {
    name: "guide-sources",
    uri: "resource://tellagen/guide/sources",
    title: "Tellagen Guide to Other MCP Servers",
    description:
      "How to combine Tellagen with Grafana, GitHub, PagerDuty and error tracking servers, and how to prove that evidence is about the same resource.",
    headings: ["## Causal resource identity", "## Composing with other MCP servers"],
    when: "always",
    readWhen: "when you query another MCP server for evidence",
  },
  {
    name: "guide-postmortem",
    uri: "resource://tellagen/guide/postmortem",
    title: "Tellagen Postmortem Rules",
    description:
      "How to answer a postmortem revision request with a proposal, and how to submit runbook candidates from a postmortem.",
    headings: ["## Postmortem writeback"],
    when: "always",
    readWhen: "when the prompt carries a revision_request_id or an analysis_request_id",
  },
  {
    name: "guide-response",
    uri: "resource://tellagen/guide/response",
    title: "Tellagen Guide to Working on an Incident",
    description:
      "How to work on an incident outside a diagnosis run: read the brief, add entries and action items, keep the situation report current, and what an agent does alone, proposes for a person to accept, and never does.",
    headings: ["## Working on an incident outside a run", "## What an agent decides"],
    when: "always",
    readWhen: "before you write to an incident outside a diagnosis run",
  },
  {
    name: "guide-events",
    uri: "resource://tellagen/guide/events",
    title: "Tellagen Guide to Working from an Event",
    description:
      "What a listener's prompt asks of you after an event of the workspace feed: an incident that was declared, a proposal that a person decided, or a status update that is due. What to read first, what to propose, and where to stop.",
    headings: ["## Working from an event"],
    when: "always",
    readWhen: "when the listener woke you for an event of the workspace",
  },
  {
    name: "guide-tool-check",
    uri: "resource://tellagen/guide/tool-check",
    title: "Tellagen MCP Tool Check",
    description: "How to answer a tool check session (a diag_ id) from Tellagen settings.",
    headings: ["## MCP diagnostic lifecycle"],
    when: "always",
    readWhen: "when the prompt carries a diagnostic_session_id",
  },
];

/** The whole guide, as it ships with the package. */
export function loadSkillGuide(): string {
  return readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "SKILL.md"), "utf-8");
}

/** The text of one `## ` section of the guide, with its heading, up to the next `## `. */
export function guideSection(guide: string, heading: string): string {
  const marker = `\n${heading}\n`;
  const start = guide.indexOf(marker);
  if (start < 0) throw new Error(`the guide has no section ${heading}`);
  const rest = guide.slice(start + 1);
  const next = rest.indexOf("\n## ", heading.length);
  return (next < 0 ? rest : rest.slice(0, next)).trimEnd();
}

export function guideResourceText(guide: string, resource: GuideResource): string {
  return `${resource.headings.map((heading) => guideSection(guide, heading)).join("\n\n")}\n`;
}

/** Registers every guide part as a resource the model can read on its own. */
export function registerGuideResources(server: McpServer, guide: string): void {
  for (const resource of [...GUIDE_RESOURCES, ...OTHER_GUIDE_RESOURCES]) {
    const text = guideResourceText(guide, resource);
    server.registerResource(
      resource.name,
      resource.uri,
      { title: resource.title, description: resource.description, mimeType: "text/markdown" },
      async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text }] }),
    );
  }
}
