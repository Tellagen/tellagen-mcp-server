// The environment for a script that starts the built server or a real MCP
// client. It can read no sign-in of the person who runs it: every home folder
// is a new temporary folder, no TELLAGEN_ setting is taken over, the key store
// is the file in that folder, and the keychain commands are replaced by ones
// that only record that they were called.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const KEYCHAIN_COMMANDS = ["security", "secret-tool", "powershell", "powershell.exe"];

/** Folder variables that a client or the server resolves against, each moved into the sandbox. */
const FOLDERS = {
  HOME: "home",
  USERPROFILE: "home",
  APPDATA: "home/appdata",
  LOCALAPPDATA: "home/localappdata",
  XDG_CONFIG_HOME: "home/.config",
  XDG_DATA_HOME: "home/.local/share",
  XDG_STATE_HOME: "home/.local/state",
  XDG_CACHE_HOME: "home/.cache",
  CLAUDE_CONFIG_DIR: "home/.claude",
  CODEX_HOME: "home/.codex",
  TELLAGEN_HOME: "tellagen",
  TELLAGEN_STATE_DIR: "tellagen/state",
};

/** What a child keeps from the shell that runs the script. Everything else is dropped. */
const KEPT = ["PATH", "Path", "SystemRoot", "ComSpec", "PATHEXT", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TERM", "CI"];

export function createSandbox(source = process.env) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tellagen-sandbox-")));
  const env = {};
  for (const name of KEPT) {
    if (source[name] !== undefined) env[name] = source[name];
  }
  for (const [name, folder] of Object.entries(FOLDERS)) {
    env[name] = join(dir, ...folder.split("/"));
    mkdirSync(env[name], { recursive: true, mode: 0o700 });
  }
  env.TELLAGEN_CREDENTIAL_STORE = "file";

  const bin = join(dir, "bin");
  const calls = join(dir, "keychain-calls");
  mkdirSync(bin);
  for (const name of KEYCHAIN_COMMANDS) {
    const shim = join(bin, name);
    writeFileSync(shim, `#!/bin/sh\necho ${name} >> "${calls}"\nexit 1\n`);
    chmodSync(shim, 0o755);
  }
  env.PATH = `${bin}${delimiter}${source.PATH ?? source.Path ?? ""}`;

  const keychainCalls = () => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : []);

  /**
   * Throws when a child of this environment could see the real home folder or
   * a setting of the shell. It asks a real child process, so it does not
   * trust the object it just built.
   */
  const proveIsolation = () => {
    const probe = spawnSync(
      process.execPath,
      ["-e", "process.stdout.write(JSON.stringify({ home: require('os').homedir(), env: process.env }))"],
      { env, encoding: "utf8" },
    );
    if (probe.status !== 0) throw new Error("the isolation check could not start a child process");
    const seen = JSON.parse(probe.stdout);
    const outside = (value) => typeof value !== "string" || !value.startsWith(dir);
    if (outside(seen.home)) throw new Error("HOME of a child process is not inside the sandbox");
    for (const name of Object.keys(FOLDERS)) {
      if (outside(seen.env[name])) throw new Error(`${name} is not inside the sandbox`);
    }
    if (seen.env.TELLAGEN_CREDENTIAL_STORE !== "file") throw new Error("TELLAGEN_CREDENTIAL_STORE is not file");
    for (const name of ["TELLAGEN_API_KEY", "TELLAGEN_API_URL"]) {
      if (seen.env[name] !== undefined) throw new Error(`${name} is set`);
    }
  };

  return { dir, env, keychainCalls, proveIsolation, remove: () => rmSync(dir, { recursive: true, force: true }) };
}
