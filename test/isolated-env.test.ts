import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

// @ts-expect-error a plain script with no type declarations
import { createSandbox } from "../scripts/isolated-env.mjs";

interface Sandbox {
  dir: string;
  env: Record<string, string>;
  keychainCalls(): string[];
  proveIsolation(): void;
  remove(): void;
}

const made: Sandbox[] = [];
function sandbox(env: Record<string, string>): Sandbox {
  const next = createSandbox(env) as Sandbox;
  made.push(next);
  return next;
}
afterEach(() => {
  while (made.length > 0) made.pop()!.remove();
});

const inherited = {
  PATH: process.env.PATH ?? "",
  HOME: "/somewhere/real",
  USERPROFILE: "/somewhere/real",
  TELLAGEN_API_KEY: "tgn_from_the_shell",
  TELLAGEN_API_URL: "https://acme.api.tellagen.com",
  TELLAGEN_HOME: "/somewhere/real/.tellagen",
  TELLAGEN_TOOLSETS: "all",
};

describe("the sandbox of the scripts that start the server", () => {
  it("moves every home folder into a temporary folder and takes no TELLAGEN_ setting over", () => {
    const { dir, env } = sandbox(inherited);
    for (const name of ["HOME", "USERPROFILE", "TELLAGEN_HOME", "TELLAGEN_STATE_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]) {
      expect(env[name], name).toContain(dir);
      expect(existsSync(env[name]!), name).toBe(true);
    }
    expect(env.TELLAGEN_CREDENTIAL_STORE).toBe("file");
    expect(env.TELLAGEN_API_KEY).toBeUndefined();
    expect(env.TELLAGEN_API_URL).toBeUndefined();
    expect(env.TELLAGEN_TOOLSETS).toBeUndefined();
  });

  it("records a call to a system keychain command", () => {
    const box = sandbox(inherited);
    expect(box.keychainCalls()).toEqual([]);
    spawnSync("security", ["find-generic-password", "-w"], { env: box.env });
    spawnSync("secret-tool", ["lookup"], { env: box.env });
    expect(box.keychainCalls()).toEqual(["security", "secret-tool"]);
  });

  it("proves that a child process sees the temporary home and reaches no keychain", () => {
    const box = sandbox(inherited);
    expect(() => box.proveIsolation()).not.toThrow();
    expect(box.keychainCalls()).toEqual([]);
  });

  it("fails the proof when the environment still points at another home", () => {
    const box = sandbox(inherited);
    box.env.HOME = "/somewhere/real";
    expect(() => box.proveIsolation()).toThrow(/HOME/);
  });
});
