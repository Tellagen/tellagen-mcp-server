import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { TellagenClient } from "./client.js";
import { plainLine, TellagenAPIError } from "./errors.js";
import { FEED_EVENT_NAMES, type FeedEventName } from "./listen-config.js";
import { workspaceKey } from "./run-state.js";

/**
 * The workspace feed of the listener: a second long poll beside the one for
 * diagnosis runs. It follows the events of the workspace with a cursor and
 * starts the person's own client for the few events that ask for work. The
 * listener starts the client; this file only decides whether an event does,
 * and keeps the cursor. An event can hold text that a person typed (the body of
 * incident.created has the title), so only a value that matches a strict
 * pattern reaches a prompt.
 */

/** The line for a key that is not an agent key, and for a Tellagen that cannot tell. */
export const FEED_NEEDS_AGENT_KEY = "The workspace feed needs an agent key. This listener takes diagnosis runs only.";

export const FEED_WAIT_SECONDS = 25;
/** No start for an event older than this: the request asks for no older one, and each start checks it again. */
export const FEED_MAX_AGE_MS = 15 * 60_000;
/** The ids of events kept in the cursor file to drop a repeat. */
export const FEED_SEEN_LIMIT = 500;
/** At most one start for one incident in this long. */
export const FEED_INCIDENT_GAP_MS = 10 * 60_000;
/** `max_starts_per_hour` looks back this long, and a start is forgotten after it. */
export const FEED_STARTS_WINDOW_MS = 60 * 60_000;
/** The start times kept in the cursor file, at most: the highest value of `max_starts_per_hour`. */
export const FEED_STARTS_LIMIT = 30;
/** The events that wait for a free place, at most. The oldest goes first. */
export const FEED_QUEUE_LIMIT = 20;

/** A reference is shown to a person in a line and in `--status`, and never reaches a prompt. */
const SAFE_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,100}$/;
const CURSOR = /^[A-Za-z0-9_-]{1,200}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
/** What a person did with a proposal. The other states (expired, superseded) are not a person's decision. */
const PERSON_DECISIONS = new Set(["accepted", "applied", "dismissed", "undone"]);

/** What a client is started for: only values that matched a strict pattern. */
export interface FeedWake {
  name: FeedEventName;
  /** The number of the incident: the key of the limits, and the one value of the incident that a prompt holds. */
  incidentId: number;
  /** The reference of the incident, when it has a safe form. For the lines of a person, never for a prompt. */
  reference?: string;
  /** The proposal that was decided. */
  suggestionId?: number;
  /** What the person did with it. */
  decision?: string;
  /** When the update was due, as an ISO time in UTC. */
  dueAt?: string;
}

/** How a line of the listener names the incident. */
export function incidentLabel(wake: Pick<FeedWake, "incidentId" | "reference">): string {
  return wake.reference ?? `incident ${wake.incidentId}`;
}

export type FeedVerdict =
  /** `at` is when Tellagen stored the event, in milliseconds: a start checks its age again. */
  | { start: true; eventId: string; wake: FeedWake; at: number }
  /** `say` is a fixed sentence to print, or nothing for an event that is skipped without a word. */
  | { start: false; eventId?: string; say?: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** A positive whole number that fits a prompt: a proposal id. */
function numberId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value < 1_000_000_000_000 ? value : undefined;
}

/**
 * Decides whether one event of the feed starts a client, and with which
 * values. An event whose value does not match its pattern starts nothing.
 */
export function judgeEvent(raw: unknown, wanted: readonly FeedEventName[]): FeedVerdict {
  const event = record(raw);
  if (!event) return { start: false, say: "Skipped an event that Tellagen sent in a shape this listener does not know." };
  const eventId = typeof event.event_id === "string" && EVENT_ID.test(event.event_id) ? event.event_id : undefined;
  if (!eventId) return { start: false, say: "Skipped an event with no usable event_id." };
  const name = event.name;
  if (typeof name !== "string" || !(wanted as readonly string[]).includes(name)) return { start: false, eventId };
  const data = record(event.data);
  const incident = record(data?.incident);
  // A hidden ticket of an alert already gets its diagnosis run.
  if (incident?.hidden === true) return { start: false, eventId };
  const invalid = (what: string): FeedVerdict => ({ start: false, eventId, say: `Skipped ${name}: ${what} did not match the expected form.` });
  const incidentId = numberId(incident?.id);
  if (incidentId === undefined) return invalid("the incident number");
  // The age counts from the time Tellagen stored the event. The timestamp says when the thing happened, and that can
  // be hours earlier: an old ticket that a person escalates now, or a due update whose event comes late. An older
  // Tellagen sends no stored_at.
  const at = eventTime(event.stored_at === undefined ? event.timestamp : event.stored_at);
  if (at === undefined) return invalid("the time of the event");
  // The reference is for a person to read. An unusable one never stops a start: the line says the number.
  const reference = typeof incident?.reference === "string" && SAFE_REFERENCE.test(incident.reference) ? incident.reference : undefined;
  const base: FeedWake = { name: name as FeedEventName, incidentId, ...(reference ? { reference } : {}) };
  if (name === "incident.created") return { start: true, eventId, at, wake: base };
  if (name === "suggestion.decided") {
    const suggestion = record(data?.suggestion);
    // Only a proposal of an agent wakes one: a suggestion of Tellagen's own AI is not the listener's to follow.
    if (suggestion?.source !== "agent") return { start: false, eventId };
    const id = numberId(suggestion.id);
    if (id === undefined) return invalid("the proposal id");
    const state = typeof suggestion.state === "string" ? suggestion.state : "";
    if (!PERSON_DECISIONS.has(state)) return invalid("the decision");
    if (suggestion.decided_by_kind !== undefined && suggestion.decided_by_kind !== "person") return { start: false, eventId };
    return { start: true, eventId, at, wake: { ...base, suggestionId: id, decision: state } };
  }
  if (name === "status_update.due") {
    const due = record(data?.status_update)?.next_update_at;
    const dueAt = typeof due === "string" && TIME.test(due) ? Date.parse(due) : NaN;
    if (!Number.isFinite(dueAt)) return invalid("the time the update was due");
    return { start: true, eventId, at, wake: { ...base, dueAt: new Date(dueAt).toISOString() } };
  }
  return { start: false, eventId };
}

/** The time of an event in milliseconds, or nothing when it is not a time with a zone. */
function eventTime(value: unknown): number | undefined {
  if (typeof value !== "string" || !TIME.test(value)) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

// ---------------------------------------------------------------------------
// The cursor file

/**
 * One event that waits for a free place, as the cursor file keeps it. Only the
 * values that a pattern let through are kept, and each is checked again when
 * the file is read: the file is input like any other.
 */
export interface FeedQueueEntry {
  event_id: string;
  name: FeedEventName;
  incident_id: number;
  reference?: string;
  suggestion_id?: number;
  decision?: string;
  due_at?: string;
  /** When Tellagen stored the event, as an ISO time in UTC. */
  at: string;
}

/** One client that the feed started, as the cursor file keeps it for the limits. */
export interface FeedStartEntry {
  incident_id: number;
  /** When the client was started, as an ISO time in UTC. */
  at: string;
}

export interface FeedCursorFile {
  /** The workspace the cursor belongs to. A cursor of another address is not used. */
  workspace: string;
  cursor: string;
  /** The last event ids that were handled, oldest first. */
  event_ids: string[];
  updated_at: string;
  /** The events that wait for a free place, oldest first. A file of an older version has none. */
  queue?: FeedQueueEntry[];
  /** The starts of the last hour, oldest first, so a restart keeps the limits. A file of an older version has none. */
  starts?: FeedStartEntry[];
}

export function feedCursorPath(home: string): string {
  return join(home, "listen", "feed-cursor.json");
}

interface QueuedEvent {
  eventId: string;
  wake: FeedWake;
  /** When Tellagen stored the event, in milliseconds. */
  at: number;
}

interface FeedStart {
  incidentId: number;
  at: number;
}

function toEntry(item: QueuedEvent): FeedQueueEntry {
  const { wake } = item;
  return {
    event_id: item.eventId,
    name: wake.name,
    incident_id: wake.incidentId,
    ...(wake.reference ? { reference: wake.reference } : {}),
    ...(wake.suggestionId !== undefined ? { suggestion_id: wake.suggestionId } : {}),
    ...(wake.decision ? { decision: wake.decision } : {}),
    ...(wake.dueAt ? { due_at: wake.dueAt } : {}),
    at: new Date(item.at).toISOString(),
  };
}

/** Checks one entry of the file again with the patterns of a live event. Nothing it does not know is kept. */
function fromEntry(raw: unknown): QueuedEvent | undefined {
  const entry = record(raw);
  if (!entry) return undefined;
  const eventId = typeof entry.event_id === "string" && EVENT_ID.test(entry.event_id) ? entry.event_id : undefined;
  const name = (FEED_EVENT_NAMES as readonly unknown[]).includes(entry.name) ? (entry.name as FeedEventName) : undefined;
  const incidentId = numberId(entry.incident_id);
  const at = eventTime(entry.at);
  if (!eventId || !name || incidentId === undefined || at === undefined) return undefined;
  const reference = typeof entry.reference === "string" && SAFE_REFERENCE.test(entry.reference) ? entry.reference : undefined;
  const wake: FeedWake = { name, incidentId, ...(reference ? { reference } : {}) };
  if (name === "suggestion.decided") {
    const id = numberId(entry.suggestion_id);
    if (id === undefined || typeof entry.decision !== "string" || !PERSON_DECISIONS.has(entry.decision)) return undefined;
    wake.suggestionId = id;
    wake.decision = entry.decision;
  } else if (name === "status_update.due") {
    const due = typeof entry.due_at === "string" && TIME.test(entry.due_at) ? Date.parse(entry.due_at) : NaN;
    if (!Number.isFinite(due)) return undefined;
    wake.dueAt = new Date(due).toISOString();
  }
  return { eventId, wake, at };
}

function toStartEntry(start: FeedStart): FeedStartEntry {
  return { incident_id: start.incidentId, at: new Date(start.at).toISOString() };
}

/** Checks one saved start again. */
function fromStartEntry(raw: unknown): FeedStart | undefined {
  const entry = record(raw);
  const incidentId = numberId(entry?.incident_id);
  const at = eventTime(entry?.at);
  return incidentId === undefined || at === undefined ? undefined : { incidentId, at };
}

/** The valid starts of a file, at most the newest FEED_STARTS_LIMIT. */
function readStarts(raw: unknown): FeedStart[] {
  return (Array.isArray(raw) ? raw : [])
    .map(fromStartEntry)
    .filter((start): start is FeedStart => start !== undefined)
    .slice(-FEED_STARTS_LIMIT);
}

/** Reads the cursor file. A missing, wrong or foreign file gives nothing. */
export function readFeedCursor(home: string, workspace: string): FeedCursorFile | undefined {
  try {
    const path = feedCursorPath(home);
    if (statSync(path).size > 128 * 1024) return undefined;
    const file = JSON.parse(readFileSync(path, "utf8")) as Partial<FeedCursorFile>;
    if (file.workspace !== workspace || typeof file.cursor !== "string" || !CURSOR.test(file.cursor)) return undefined;
    const ids = Array.isArray(file.event_ids) ? file.event_ids.filter((id): id is string => typeof id === "string" && EVENT_ID.test(id)) : [];
    const updated = typeof file.updated_at === "string" && Number.isFinite(Date.parse(file.updated_at)) ? file.updated_at : new Date(0).toISOString();
    const queue = (Array.isArray(file.queue) ? file.queue : [])
      .map(fromEntry)
      .filter((item): item is QueuedEvent => item !== undefined)
      .slice(-FEED_QUEUE_LIMIT)
      .map(toEntry);
    return { workspace, cursor: file.cursor, event_ids: ids.slice(-FEED_SEEN_LIMIT), updated_at: updated, queue, starts: readStarts(file.starts).map(toStartEntry) };
  } catch {
    return undefined;
  }
}

/** Writes the cursor file with mode 600. A failed write changes nothing: the next one tries again. */
export function writeFeedCursor(home: string, file: FeedCursorFile): void {
  const path = feedCursorPath(home);
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(temp, `${JSON.stringify(file)}\n`, { mode: 0o600, flag: "wx" });
    try {
      chmodSync(temp, 0o600);
    } catch {
      // The mode was set at creation.
    }
    renameSync(temp, path);
  } catch {
    rmSync(temp, { force: true });
  }
}

// ---------------------------------------------------------------------------
// The loop

/** What the feed needs from the listener. */
export interface FeedHost {
  client: Pick<TellagenClient, "get" | "apiUrl">;
  home: string;
  out(line: string): void;
  now(): number;
  /** Waits, and ends early when the listener stops. */
  idle(ms: number): Promise<void>;
  /** The result of the promise, or nothing when the listener stopped first. */
  raceStop<T>(pending: Promise<T>): Promise<T | undefined>;
  stopping(): boolean;
  /** Whether a client can be started now: the listener runs fewer than `max_runs`. */
  hasFreePlace(): boolean;
  /** Starts the client. False when it was not started. */
  startClient(wake: FeedWake, eventId: string): boolean;
}

export interface FeedSettings {
  events: readonly FeedEventName[];
  maxStartsPerHour: number;
}

export interface FeedState {
  on: boolean;
  /** Why the feed is off, as a sentence. */
  note?: string;
  /** When the cursor was written last. */
  cursorAt?: string;
  /** True while the last answer said that the agents of the workspace are paused: the feed starts nothing. */
  paused?: boolean;
}

interface PolledEvent {
  event_id?: unknown;
  cursor?: unknown;
}

interface FeedAnswer {
  events?: PolledEvent[];
  cursor?: unknown;
  next_poll_ms?: unknown;
  truncated?: unknown;
  agents_paused?: unknown;
}

export class WorkspaceFeed {
  private readonly workspace: string;
  private readonly seen: string[] = [];
  private readonly seenSet = new Set<string>();
  private readonly queue: QueuedEvent[] = [];
  /** The clients that the feed started in the last hour. Both limits read it, and it is saved with the cursor. */
  private starts: FeedStart[] = [];
  private cursor: string | undefined;
  private state: FeedState = { on: false };
  private lastError = "";
  /** Whether the line about skipped events was said for the run of answers that goes on. */
  private saidTruncated = false;
  /** Whether an answer has told the feed if the agents are paused. Before that nothing starts. */
  private answered = false;

  constructor(
    private readonly host: FeedHost,
    private readonly settings: FeedSettings,
  ) {
    this.workspace = workspaceKey(host.client.apiUrl());
  }

  status(): FeedState {
    return { ...this.state };
  }

  /**
   * Starts the events that wait, while there is a place and the agents are not
   * paused. The listener calls it when a client ends. Each start is saved
   * first: the event leaves the saved queue before its client starts, so a
   * crash cannot start it twice.
   */
  drain(): void {
    if (!this.answered || this.state.paused) return;
    let moved = false;
    while (this.queue.length > 0 && !this.host.stopping() && this.host.hasFreePlace()) {
      moved = true;
      this.tryStart(this.queue.shift()!);
    }
    if (moved) this.save();
  }

  /** Forgets the starts that no limit reads any more. A time in the future (a clock that was wrong) counts as now. */
  private keepStartsOfTheHour(now: number): void {
    this.starts = this.starts.filter((start) => now - start.at < FEED_STARTS_WINDOW_MS).map((start) => ({ ...start, at: Math.min(start.at, now) }));
  }

  /** The limits that hold for every start of the feed. A skip is said in one line. */
  private tryStart(item: QueuedEvent): void {
    const { wake } = item;
    const now = this.host.now();
    const label = incidentLabel(wake);
    // The age is checked again here: an event can wait for a place or for the end of a pause.
    if (now - item.at > FEED_MAX_AGE_MS) {
      this.host.out(`Dropped ${wake.name} for ${label}: the event is older than ${FEED_MAX_AGE_MS / 60_000} minutes.`);
      return;
    }
    this.keepStartsOfTheHour(now);
    if (this.starts.some((start) => start.incidentId === wake.incidentId && now - start.at < FEED_INCIDENT_GAP_MS)) {
      this.host.out(`Skipped ${wake.name} for ${label}: a client was started for it less than 10 minutes ago.`);
      return;
    }
    if (this.starts.length >= this.settings.maxStartsPerHour) {
      this.host.out(`Skipped ${wake.name} for ${label}: the limit of ${this.settings.maxStartsPerHour} feed starts an hour is reached.`);
      return;
    }
    // Saved before the client starts: the event is out of the saved queue and its start counts, whatever happens next.
    const start: FeedStart = { incidentId: wake.incidentId, at: now };
    this.starts.push(start);
    this.save();
    if (!this.host.startClient(wake, item.eventId)) this.starts = this.starts.filter((other) => other !== start);
  }

  /** Judges one event and puts a start in the queue. It starts nothing: the loop saves the cursor first. */
  private handle(raw: unknown): void {
    const verdict = judgeEvent(raw, this.settings.events);
    if (verdict.eventId) {
      if (this.seenSet.has(verdict.eventId)) return;
      this.remember(verdict.eventId);
    }
    if (!verdict.start) {
      if (verdict.say) this.host.out(verdict.say);
      return;
    }
    this.queue.push({ eventId: verdict.eventId, wake: verdict.wake, at: verdict.at });
    if (this.queue.length > FEED_QUEUE_LIMIT) {
      const dropped = this.queue.shift()!;
      this.host.out(`Dropped the oldest waiting event (${dropped.wake.name} for ${incidentLabel(dropped.wake)}): ${FEED_QUEUE_LIMIT} wait for a free place.`);
    }
  }

  private remember(eventId: string): void {
    this.seen.push(eventId);
    this.seenSet.add(eventId);
    while (this.seen.length > FEED_SEEN_LIMIT) this.seenSet.delete(this.seen.shift()!);
  }

  /** Writes the cursor with the event ids, the waiting events and the start times, in one file, so they never disagree. */
  private save(): void {
    if (!this.cursor) return;
    const updated = new Date(this.host.now()).toISOString();
    writeFeedCursor(this.host.home, {
      workspace: this.workspace,
      cursor: this.cursor,
      event_ids: [...this.seen],
      updated_at: updated,
      queue: this.queue.map(toEntry),
      starts: this.starts.map(toStartEntry),
    });
    this.state.cursorAt = updated;
  }

  /** Says when the pause of the agents begins and when it ends, once each. */
  private applyPause(paused: boolean): void {
    if (paused === (this.state.paused === true)) return;
    this.state = { ...this.state, paused };
    this.host.out(
      paused
        ? "Agents are paused in Tellagen. The feed starts no client until the pause ends. Events wait, and the ones that are too old are dropped."
        : "Agents are no longer paused in Tellagen. The feed starts clients again.",
    );
  }

  /** Asks which kind of key this is. True only for an agent key. */
  private async checkKey(): Promise<boolean> {
    let backoff = 0;
    while (!this.host.stopping()) {
      try {
        const pending = this.host.client.get<{ key?: { kind?: unknown } }>("/api/v1/auth/capabilities", { timeoutMs: 15_000 });
        pending.catch(() => undefined);
        const answer = await this.host.raceStop(pending);
        if (answer === undefined) return false;
        if (answer.key?.kind === "agent") return true;
        return this.off(FEED_NEEDS_AGENT_KEY);
      } catch (err) {
        // A Tellagen with no such route, and any other refusal, cannot say that this is an agent key.
        if (err instanceof TellagenAPIError) return this.off(FEED_NEEDS_AGENT_KEY);
        backoff = Math.min(60, backoff === 0 ? 5 : backoff * 2);
        await this.host.idle(backoff * 1000);
      }
    }
    return false;
  }

  private off(line: string): false {
    this.state = { ...this.state, on: false, note: line };
    this.host.out(line);
    return false;
  }

  /** Follows the feed until the listener stops or the feed cannot go on. It never throws. */
  async run(): Promise<void> {
    try {
      await this.follow();
    } catch {
      this.off("The workspace feed stopped after an unexpected error. The listener goes on with diagnosis runs.");
    }
  }

  private async follow(): Promise<void> {
    if (!(await this.checkKey())) return;
    const stored = readFeedCursor(this.host.home, this.workspace);
    if (stored) {
      this.cursor = stored.cursor;
      for (const id of stored.event_ids) this.remember(id);
      this.state.cursorAt = stored.updated_at;
      this.starts = readStarts(stored.starts);
      this.keepStartsOfTheHour(this.host.now());
      // The events that waited at the stop wait again. None starts before the first answer has said whether the agents are paused.
      for (const entry of stored.queue ?? []) {
        const item = fromEntry(entry);
        if (!item || !this.settings.events.includes(item.wake.name)) continue;
        this.queue.push(item);
        // A repeat of the event from the feed is dropped, whatever the file said about its id.
        if (!this.seenSet.has(item.eventId)) this.remember(item.eventId);
      }
    }
    this.state = { ...this.state, on: true, note: undefined };
    this.host.out(`Following the workspace feed for ${this.settings.events.join(", ")}.`);
    let backoff = 0;
    while (!this.host.stopping()) {
      let answer: FeedAnswer | undefined;
      try {
        const pending = this.poll();
        pending.catch(() => undefined);
        answer = await this.host.raceStop(pending);
      } catch (err) {
        const next = await this.onError(err, backoff);
        if (next === "end") return;
        backoff = next;
        continue;
      }
      if (answer === undefined) return;
      if (this.lastError) {
        this.host.out("The workspace feed can reach Tellagen again.");
        this.lastError = "";
      }
      backoff = 0;
      // The state of the pause comes first: the events of this answer are judged under it.
      this.applyPause(answer.agents_paused === true);
      this.answered = true;
      if (answer.truncated === true) {
        if (!this.saidTruncated) this.host.out("Tellagen skipped older events. The feed goes on from now.");
        this.saidTruncated = true;
      } else {
        this.saidTruncated = false;
      }
      const events = Array.isArray(answer.events) ? answer.events : [];
      for (const event of events) {
        this.handle(event);
        const cursor = event && typeof event === "object" ? (event as PolledEvent).cursor : undefined;
        if (typeof cursor === "string" && CURSOR.test(cursor)) this.cursor = cursor;
        // The event is in the saved queue together with the cursor that passes it, before any client starts.
        this.save();
        this.drain();
      }
      if (typeof answer.cursor === "string" && CURSOR.test(answer.cursor)) this.cursor = answer.cursor;
      this.save();
      this.drain();
      const rest = typeof answer.next_poll_ms === "number" && Number.isFinite(answer.next_poll_ms) ? Math.min(60_000, Math.max(0, answer.next_poll_ms)) : 0;
      if (rest > 0) await this.host.idle(rest);
    }
  }

  private poll(): Promise<FeedAnswer> {
    const parts = [`wait=${FEED_WAIT_SECONDS}`, `types=${this.settings.events.join(",")}`];
    // Every request that has a cursor asks for no event older than the limit: a laptop that slept does not start the work of the night.
    if (this.cursor) parts.push(`after=${encodeURIComponent(this.cursor)}`, `max_age_ms=${FEED_MAX_AGE_MS}`);
    // The loop is the retry. One request waits up to 25 seconds.
    return this.host.client.get<FeedAnswer>(`/api/v1/events?${parts.join("&")}`, {
      safeToRepeat: false,
      timeoutMs: (FEED_WAIT_SECONDS + 15) * 1000,
    });
  }

  /** The seconds to wait after an error, or "end" when the feed cannot go on. */
  private async onError(err: unknown, backoff: number): Promise<number | "end"> {
    if (err instanceof TellagenAPIError) {
      const code = plainLine(err.code, 80);
      if (err.status === 403 && code === "agent_platform_disabled") {
        this.off("The agent tools are not turned on in this workspace, so the workspace feed ends. The listener goes on with diagnosis runs. Ask an admin.");
        return "end";
      }
      if (err.status === 401 || err.status === 403) {
        this.off(`Tellagen refused the workspace feed (${code}). The workspace feed ends. The listener goes on with diagnosis runs.`);
        return "end";
      }
      if (err.status === 404 || err.status === 405) {
        this.off("This Tellagen has no workspace feed yet. The listener takes diagnosis runs only. Ask an admin to update it.");
        return "end";
      }
      if (err.status === 400 && code === "invalid_cursor") {
        this.cursor = undefined;
        this.host.out("Tellagen did not accept the stored feed cursor. The feed goes on from now.");
        return 0;
      }
      if (err.status === 400) {
        this.off(`Tellagen did not accept the workspace feed request (${code}). The workspace feed ends. The listener goes on with diagnosis runs.`);
        return "end";
      }
      if (err.status === 429) {
        const details = (err.payload?.details ?? {}) as { retry_after_seconds?: unknown };
        const seconds = Math.min(60, Math.max(5, Number(err.payload?.retry_after_seconds ?? details.retry_after_seconds) || 10));
        await this.host.idle(seconds * 1000);
        return backoff;
      }
    }
    const next = Math.min(60, backoff === 0 ? 5 : backoff * 2);
    const message = err instanceof Error ? plainLine(err.message, 120) : "unknown error";
    if (message !== this.lastError) {
      this.host.out(`The workspace feed cannot reach Tellagen (${message}). Trying again in ${next} seconds.`);
      this.lastError = message;
    }
    await this.host.idle(next * 1000);
    return next;
  }
}
