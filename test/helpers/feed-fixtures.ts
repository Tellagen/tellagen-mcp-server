import { readFileSync } from "node:fs";

/**
 * The bodies of three events, as Tellagen stores them (golden files copied from
 * the Tellagen tests), and the way the workspace feed hands one on: the body
 * becomes `{ event_id, name, timestamp, stored_at, data, resource, cursor }`.
 * An older Tellagen sends no `stored_at`, and neither does this helper unless a
 * test names one.
 */
export type FeedFixture = "incident_created" | "suggestion_decided" | "status_update_due";

export function feedFixture(name: FeedFixture): any {
  return JSON.parse(readFileSync(new URL(`../fixtures/feed/${name}.golden.json`, import.meta.url), "utf8"));
}

export interface FeedEventOptions {
  /** The event_id of the answer. The golden files all hold the same zero id. */
  id: string;
  cursor?: string;
  /** Fields of `data.incident` to replace. */
  incident?: Record<string, unknown>;
  /** Changes the body before it is wrapped. */
  edit?: (body: any) => void;
  /** When the thing happened: `occurred_at` of the body. */
  timestamp?: unknown;
  /** When Tellagen stored the event. */
  stored_at?: unknown;
}

export function feedEvent(name: FeedFixture, options: FeedEventOptions) {
  const body = feedFixture(name);
  if (options.incident) Object.assign(body.data.incident, options.incident);
  options.edit?.(body);
  return {
    event_id: options.id,
    name: body.type as string,
    timestamp: "timestamp" in options ? options.timestamp : (body.occurred_at as string),
    ...("stored_at" in options ? { stored_at: options.stored_at } : {}),
    data: body.data,
    resource: body.resource,
    cursor: options.cursor ?? `c-${options.id}`,
  };
}
