import type { TellagenClient } from "./client.js";

/** Statuses that are finished in every workspace, whatever its stages say. The API has the same list. */
const BUILT_IN_TERMINAL_STATUSES = ["resolved", "closed", "cancelled", "canceled"];

function entries(data: unknown, key: string): Array<Record<string, unknown>> {
  const list = data && typeof data === "object" ? (data as Record<string, unknown>)[key] : undefined;
  return Array.isArray(list)
    ? list.filter((item): item is Record<string, unknown> => !!item && typeof item === "object" && typeof (item as { key?: unknown }).key === "string")
    : [];
}

async function read(client: TellagenClient, path: string, key: string): Promise<Array<Record<string, unknown>>> {
  try {
    return entries(await client.get(path), key);
  } catch {
    // Only a help for another answer: that answer reports its own errors.
    return [];
  }
}

/** Every status that means an incident is finished: the built-in ones and each terminal workflow stage. */
export async function terminalStatuses(client: TellagenClient): Promise<string[]> {
  const stages = await read(client, "/api/v1/configuration/workflow-statuses", "workflow_statuses");
  const custom = stages.filter((stage) => stage.is_terminal === true).map((stage) => String(stage.key).trim().toLowerCase());
  return [...new Set([...BUILT_IN_TERMINAL_STATUSES, ...custom])].filter(Boolean).slice(0, 100);
}

/** The severity keys of the workspace, or none when Tellagen does not say. */
export async function allowedSeverities(client: TellagenClient): Promise<string[]> {
  return (await read(client, "/api/v1/configuration/severities", "severities")).map((item) => String(item.key));
}

/** The status keys of the workspace, or none when Tellagen does not say. */
export async function allowedStatuses(client: TellagenClient): Promise<string[]> {
  return (await read(client, "/api/v1/configuration/workflow-statuses", "workflow_statuses")).map((item) => String(item.key));
}

/**
 * Adds the values the workspace takes to a refusal of a severity or a status,
 * when the value that was sent is not one of them.
 */
export async function withAllowedValues(client: TellagenClient, args: Record<string, unknown>, text: string): Promise<string> {
  let answer: Record<string, unknown>;
  try {
    answer = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return text;
  }
  if (answer.status !== 400) return text;
  for (const [argument, allowedOf, always] of [
    ["severity", allowedSeverities, []],
    ["status", allowedStatuses, ["resolved", "closed"]],
  ] as const) {
    const sent = args[argument];
    if (typeof sent !== "string" || !String(answer.message).toLowerCase().includes(argument)) continue;
    const listed = await allowedOf(client);
    if (listed.length === 0) continue;
    const allowed = [...new Set([...listed, ...(argument === "status" && args.reason !== undefined ? always : [])])];
    if (allowed.some((value) => value.toLowerCase() === sent.trim().toLowerCase())) continue;
    return JSON.stringify({ ...answer, allowed_values: allowed, hint: `Use one of allowed_values for ${argument}.` });
  }
  return text;
}
