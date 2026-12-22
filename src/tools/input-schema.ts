/**
 * The input schema of each tool as the client sees it: no unknown argument is
 * accepted, and an incident can be named by its number.
 */
import { z } from "zod";
import type { KeyKind } from "./catalog.js";

/** The arguments that name an incident. Each takes the ID or the incident number. */
export const INCIDENT_ARGUMENTS = ["incident_id", "related_incident_id"] as const;

/** A field of an incident that only a person changes, and the tool that proposes the change. */
const PERSON_ONLY: Readonly<Record<string, string | undefined>> = {
  status: "tellagen_propose_status",
  severity: "tellagen_propose_severity",
  severity_mode: "tellagen_propose_severity",
  customer_impact_status: undefined,
  close_reason: "tellagen_propose_status",
  close_comment: "tellagen_propose_status",
  related_incident_id: "tellagen_propose_status",
  reopen_comment: "tellagen_propose_status",
};

/** What to do about a change of a field that a person decides, for the kind of key in use. */
function personOnlyAdvice(fields: readonly string[], kind: KeyKind | undefined): string {
  const names = fields.join(", ");
  const tools = [...new Set(fields.map((field) => PERSON_ONLY[field]).filter((tool) => tool !== undefined))];
  const decides = `A person decides ${names} in Tellagen.`;
  if (tools.length === 0 || (kind !== undefined && kind !== "agent")) {
    return `${decides} Ask a person to change it there, and say what you found.`;
  }
  const propose = `propose it with ${tools.join(" or ")} (turn on the response set first with tellagen_enable_toolset)`;
  if (kind === "agent") {
    const rest = fields.filter((field) => PERSON_ONLY[field] === undefined);
    return `${decides} ${propose[0]!.toUpperCase()}${propose.slice(1)}.${rest.length > 0 ? ` There is no proposal for ${rest.join(", ")}: Ask a person.` : ""}`;
  }
  return `${decides} With an agent key, ${propose}. With another key, ask a person to change it there.`;
}

function unknownArguments(tool: string, keys: readonly string[], known: readonly string[], kind: KeyKind | undefined): string {
  const unknown = keys.map((key) => `"${key.slice(0, 60)}"`).join(", ");
  const takes = known.length > 0 ? `${tool} takes: ${known.join(", ")}.` : `${tool} takes no arguments.`;
  const decided = tool === "tellagen_update_incident" ? keys.filter((key) => key in PERSON_ONLY) : [];
  const advice = decided.length > 0 ? ` ${personOnlyAdvice(decided, kind)}` : "";
  return `${tool} does not take ${unknown}.${advice} ${takes} Nothing was sent to Tellagen.`;
}

/** An incident argument: the numeric ID, or text such as an incident number. */
function incidentArgument(field: z.ZodTypeAny): z.ZodTypeAny {
  const said = field.description ?? "Incident ID";
  const reference = z
    .union([z.number().int().positive(), z.string().trim().min(1).max(200)], {
      errorMap: () => ({ message: "Give the numeric incident ID, or the incident number such as INC-123" }),
    })
    .describe(`${said} (the numeric ID or the INC- number)`);
  return field.isOptional() ? reference.optional() : reference;
}

/**
 * The strict schema of one tool, from the shape or the object it declares.
 * The client's advertised schema is the same, except for incident arguments.
 */
export function toolInput(tool: string, declared: unknown, keyKind: () => KeyKind | undefined): z.ZodTypeAny {
  const source = declared instanceof z.ZodObject ? (declared.shape as z.ZodRawShape) : ((declared ?? {}) as z.ZodRawShape);
  const shape: z.ZodRawShape = { ...source };
  for (const name of INCIDENT_ARGUMENTS) {
    if (shape[name]) shape[name] = incidentArgument(shape[name]!);
  }
  return z
    .object(shape, {
      errorMap: (issue, context) =>
        issue.code === "unrecognized_keys"
          ? { message: unknownArguments(tool, issue.keys, Object.keys(shape), keyKind()) }
          : { message: context.defaultError },
    })
    .strict();
}
