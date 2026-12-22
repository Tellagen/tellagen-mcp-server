import type { TellagenClient } from "./client.js";
import { KEY_KINDS, type KeyKind, type ToolCatalogEntry } from "./tools/catalog.js";

/** What Tellagen says the key of this process is and may do. */
export interface KeyGrant {
  /** Undefined for a kind this server does not know: then no tool is left out for its kind. */
  kind: KeyKind | undefined;
  scopes: readonly string[];
}

/** How long a tool list waits for Tellagen to say what the key may do. */
export const keyAccessDefaults = { listWaitMs: 1_500, timeoutMs: 10_000 };

/** The grant in an answer of the capabilities route, or nothing when the answer does not say. */
export function parseGrant(data: unknown): KeyGrant | undefined {
  if (!data || typeof data !== "object") return undefined;
  const { auth, key, scopes } = data as { auth?: unknown; key?: unknown; scopes?: unknown };
  // A session is a person, not a key: nothing is left out for it.
  if (auth !== "api_key" || !key || typeof key !== "object" || !Array.isArray(scopes)) return undefined;
  const kind = (key as { kind?: unknown }).kind;
  return {
    kind: KEY_KINDS.find((known) => known === kind),
    scopes: scopes.filter((scope): scope is string => typeof scope === "string"),
  };
}

/** Why the key cannot use a tool, or nothing when it can, or when that is not known. */
export function keyBlock(entry: ToolCatalogEntry, grant: KeyGrant | undefined): string | undefined {
  if (!grant) return undefined;
  if (entry.kinds && grant.kind && !entry.kinds.includes(grant.kind)) {
    const needed = entry.kinds.join(" or ");
    return `it needs ${/^[aeiou]/.test(needed) ? "an" : "a"} ${needed} key, and this is ${/^[aeiou]/.test(grant.kind) ? "an" : "a"} ${grant.kind} key`;
  }
  const missing = (entry.scopes ?? []).filter((scope) => !grant.scopes.includes(scope));
  if (missing.length > 0) return `the key does not have the scope ${missing.join(" and ")}`;
  return undefined;
}

/**
 * Asks Tellagen what the key may do and keeps the answer. It only narrows the
 * tool list: Tellagen itself decides every call. When the answer is not
 * available (an older Tellagen, no network, a refused key) there is no grant
 * and every tool is listed.
 */
export class KeyAccess {
  private grant: KeyGrant | undefined;
  private pending: Promise<void> | undefined;
  /** Grows with each new key, so a late answer about an old key is dropped. */
  private generation = 0;

  constructor(
    private readonly client: TellagenClient,
    private readonly onChange: () => void,
  ) {
    client.onCredentialsChanged(() => this.reload());
  }

  current(): KeyGrant | undefined {
    return this.grant;
  }

  /** Asks once whether the key works, then what it may do. It never throws. */
  start(): Promise<void> {
    const generation = this.generation;
    this.pending ??= this.client.checkAuth().then((status) => (status === "ok" ? this.load(generation) : undefined));
    return this.pending;
  }

  /** After a sign-in: the old answer is about another key. */
  private reload(): void {
    this.generation += 1;
    this.set(undefined);
    this.pending = this.load(this.generation);
  }

  /** Waits for the question, but not for long. */
  async settled(waitMs = keyAccessDefaults.listWaitMs): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.start(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
    ]);
    clearTimeout(timer);
  }

  private async load(generation: number): Promise<void> {
    if (generation !== this.generation || this.client.auth() === "missing") return;
    let grant: KeyGrant | undefined;
    try {
      grant = parseGrant(
        await this.client.get("/api/v1/auth/capabilities", { timeoutMs: keyAccessDefaults.timeoutMs, safeToRepeat: false }),
      );
    } catch {
      return;
    }
    if (generation === this.generation) this.set(grant);
  }

  private set(grant: KeyGrant | undefined): void {
    this.grant = grant;
    this.client.session.keyKind = grant?.kind;
    this.onChange();
  }
}
