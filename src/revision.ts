import { createHash } from "node:crypto";
import { z } from "zod";
import type { TellagenClient } from "./client.js";
import { TellagenAPIError } from "./errors.js";

/** The header that names the version of the record a PATCH changes. */
export const RESOURCE_VERSION_HEADER = "If-Tellagen-Resource-Version";

/** Reads the revision of a record from the answer of its read route. */
export type RevisionPick = (read: unknown) => unknown;

function headersFor(revision: unknown): Record<string, string> | undefined {
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) return undefined;
  return { [RESOURCE_VERSION_HEADER]: String(revision) };
}

function changedWhileWriting(err: unknown): boolean {
  return err instanceof TellagenAPIError && err.status === 412 && err.code === "precondition_failed";
}

/**
 * Reads a record, then sends the PATCH with the version that the read gave.
 * Tellagen refuses a key's update with no version, and answers 412 when the
 * record changed after the read. On that 412 the record is read once more
 * and the PATCH is sent once more; a second 412 is returned to the caller.
 * A read with no revision (an older Tellagen) sends the PATCH with no header.
 */
export async function patchWithRevision<T>(
  client: TellagenClient,
  readPath: string,
  patchPath: string,
  body: unknown,
  pick: RevisionPick,
): Promise<T> {
  const attempt = async () => {
    const read = await client.get<unknown>(readPath);
    const headers = headersFor(pick(read));
    return client.patch<T>(patchPath, body, headers ? { headers } : undefined);
  };
  try {
    return await attempt();
  } catch (err) {
    if (!changedWhileWriting(err)) throw err;
  }
  return attempt();
}

/** The revision of `{<key>: {revision}}`, the shape of the incident and timeline reads. */
export function revisionOf(key: string): RevisionPick {
  return (read) => {
    if (!read || typeof read !== "object") return undefined;
    const record = (read as Record<string, unknown>)[key];
    if (!record || typeof record !== "object") return undefined;
    return (record as Record<string, unknown>).revision;
  };
}

/** The idempotency_key input of a create tool: the rule of the Tellagen middleware. */
export const idempotencyKeySchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\x21-\x7e]+$/, "1 to 128 visible ASCII characters, no spaces")
  .optional()
  .describe(
    "Optional key that makes a repeat safe. The same key with the same input within 24 hours returns the first record. Left out, the server builds one from the input.",
  );

/** The default idempotency key of a create: a prefix and a hash of what is sent. */
export function createIdempotencyKey(prefix: string, sent: unknown): string {
  const hash = createHash("sha256").update(JSON.stringify(sent)).digest("hex");
  return `${prefix}${hash.slice(0, 48)}`;
}

/** How old a returned record is before the server says it was a replay. */
export const REPLAY_AFTER_MS = 2 * 60_000;

/**
 * Tellagen answers a repeat of a create with the first answer for 24 hours.
 * When the record in the answer is older than two minutes, the call created
 * nothing: say so, so the model does not think it made a second record.
 */
export function replayNotice(data: unknown, key: string, noun: string, now = Date.now()): string | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const record = (data as Record<string, unknown>)[key];
  if (!record || typeof record !== "object") return undefined;
  const createdAt = (record as Record<string, unknown>).created_at;
  if (typeof createdAt !== "string") return undefined;
  const at = Date.parse(createdAt);
  if (!Number.isFinite(at) || now - at <= REPLAY_AFTER_MS) return undefined;
  return `Tellagen returned the ${noun} that an earlier call with the same input created. Nothing new was created. To create a second ${noun} with the same input, send a new idempotency_key.`;
}
