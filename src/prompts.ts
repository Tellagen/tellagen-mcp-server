import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const MAX_INCIDENT_CHARS = 80;

/**
 * The incident a person typed, as a prompt writes it: the numeric ID, or the
 * quoted incident number (such as INC-20261222-d3d2). A tool takes both. Any
 * other text is left out.
 */
function incidentValue(given: string | undefined): { name: string; argument: string } | undefined {
  const text = given?.trim().replace(/^#/, "") ?? "";
  if (/^\d{1,15}$/.test(text)) return { name: text, argument: text };
  if (text.length > MAX_INCIDENT_CHARS || !/^[A-Za-z0-9_-]+$/.test(text) || !/\d/.test(text)) return undefined;
  const number = text.replace(/^inc-/i, "INC-");
  return { name: number, argument: `"${number}"` };
}

/**
 * The text of the diagnose prompt. A run or an incident the person typed is
 * put in only when it looks like an id; anything else is left out, so the
 * prompt never carries free text as if it were an instruction.
 */
export function diagnosePromptText(args: { run?: string; incident?: string }): string {
  const run = args.run?.trim();
  const incident = incidentValue(args.incident);
  const lines: string[] = [];
  if (run && RUN_ID_PATTERN.test(run)) {
    lines.push(
      `Diagnose with Tellagen. Call tellagen_pick_up_investigation with investigation_run_id "${run}", your model name and the data sources you can reach.`,
    );
  } else if (incident) {
    lines.push(
      `Diagnose incident ${incident.name} with Tellagen. Call tellagen_next_investigation with incident_id ${incident.argument}. If a run waits, pick it up with tellagen_pick_up_investigation. If none waits, start one with tellagen_start_investigation and pick it up.`,
    );
  } else {
    lines.push(
      "Diagnose with Tellagen. Call tellagen_next_investigation to find the run that waits for you, then call tellagen_pick_up_investigation with its ID, your model name and the data sources you can reach. If several runs wait and you are asked which one, ask the person.",
    );
  }
  lines.push(
    "Then follow the run guide: read the context and the resources the pickup answer names in mcp_resources, post each check as a trace step, post each cause you test and each finding when you find it, build figures with tellagen_build_figure, and complete the run with a result_summary whose headline has 15 words or fewer.",
    "If Tellagen answers that it is not set up, tell the person the setup steps and stop.",
  );
  return lines.join("\n\n");
}

/** The `diagnose` prompt: a client shows it as a command the person can run. */
export function registerDiagnosePrompt(server: McpServer): void {
  server.registerPrompt(
    "diagnose",
    {
      title: "Diagnose with Tellagen",
      description:
        "Find the diagnosis run that waits in Tellagen, pick it up and run it. Give a run ID or an incident number to choose one.",
      argsSchema: {
        run: z.string().max(128).optional().describe("A run ID from Tellagen. Optional."),
        incident: z.string().max(MAX_INCIDENT_CHARS).optional().describe("An incident ID or number. Optional."),
      },
    },
    (args) => ({
      messages: [{ role: "user" as const, content: { type: "text" as const, text: diagnosePromptText(args) } }],
    }),
  );
}

/** Two short prompts for a person who asks about an incident and runs no diagnosis. */
export function activePromptText(): string {
  return [
    "Say what is going on in Tellagen now. Call tellagen_list_incidents with status active.",
    "For each incident give its number, severity, status, service and title, the oldest first. For one that needs attention, read tellagen_get_incident_timeline and say the last thing that happened.",
    "If none is active, say so. Change nothing.",
  ].join("\n\n");
}

/** As above, only an incident number goes into the text. */
export function briefPromptText(args: { incident?: string }): string {
  const incident = incidentValue(args.incident);
  const which =
    incident
      ? `Brief me on incident ${incident.name}. Call tellagen_get_incident_brief with incident_id ${incident.argument}.`
      : "Brief me on an incident. Call tellagen_list_incidents with status active, ask which one if there are several, then call tellagen_get_incident_brief.";
  return [
    which,
    "If this workspace has no brief, read tellagen_get_incident and tellagen_get_incident_timeline.",
    "Say the state, the customer impact, the likely cause and who owns it, what is open, and what waits for a person. Keep it short. Change nothing.",
  ].join("\n\n");
}

export function registerIncidentPrompts(server: McpServer): void {
  server.registerPrompt(
    "whats-active",
    { title: "What is active in Tellagen", description: "List the incidents that are open now and what happened last on each." },
    () => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text: activePromptText() } }] }),
  );
  server.registerPrompt(
    "brief-me",
    {
      title: "Brief me on an incident",
      description: "A short brief of one incident: state, impact, cause, open work. Give the incident ID or number to choose one.",
      argsSchema: { incident: z.string().max(MAX_INCIDENT_CHARS).optional().describe("An incident ID or number such as INC-20261222-d3d2. Optional.") },
    },
    (args) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text: briefPromptText(args) } }] }),
  );
}
