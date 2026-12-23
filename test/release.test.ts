import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// @ts-expect-error a plain script with no type declarations
import { changelogSection, isReleased } from "../scripts/changelog-section.mjs";
import { MCP_SERVER_VERSION } from "../src/version.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const changelog = read("CHANGELOG.md");

describe("the changelog", () => {
  it("has one entry for each version from 0.4.0 to the current version, newest first", () => {
    const versions = [...changelog.matchAll(/^## (\d+\.\d+\.\d+)/gm)].map((match) => match[1]);
    expect(versions[0]).toBe(MCP_SERVER_VERSION);
    expect(versions).toEqual(expect.arrayContaining(["0.4.0", "0.4.1", "0.4.2", "0.4.3"]));
    expect(new Set(versions).size).toBe(versions.length);
    const sorted = [...versions].sort((a, b) => {
      const [x, y] = [a, b].map((v) => v!.split(".").map(Number));
      return y![0]! - x![0]! || y![1]! - x![1]! || y![2]! - x![2]!;
    });
    expect(versions).toEqual(sorted);
  });

  it("gives the release workflow the section of a version, with or without the v", () => {
    const section = changelogSection(changelog, `v${MCP_SERVER_VERSION}`);
    expect(section).toBe(changelogSection(changelog, MCP_SERVER_VERSION));
    // The section keeps its subheadings. A release that only changes text has no "Added".
    expect(section).toMatch(/^### (Added|Changed|Fixed|Removed)$/m);
    expect(section).not.toContain("## 0.4.3");
    expect(section.startsWith("##")).toBe(true);
    expect(section.startsWith("## ")).toBe(false);
    expect(changelogSection(changelog, "0.4.0")).toContain("tellagen_build_figure");
  });

  it("returns nothing for a version with no section, a partial match or a bad version", () => {
    expect(changelogSection(changelog, "9.9.9")).toBeUndefined();
    expect(changelogSection(changelog, "0.4")).toBeUndefined();
    expect(changelogSection("## 0.4.30 - x\n\ntext\n", "0.4.3")).toBeUndefined();
    expect(changelogSection("## 1.0.0\n\n## 0.9.0\n\ntext\n", "1.0.0")).toBeUndefined();
    expect(changelogSection(changelog, "../../etc/passwd")).toBeUndefined();
  });

  it("names no internal ticket, person or private path", () => {
    for (const file of [
      "CHANGELOG.md",
      ".github/workflows/ci.yml",
      ".github/workflows/release.yml",
      "scripts/changelog-section.mjs",
      "scripts/smoke.mjs",
      "Dockerfile.listen",
      "listen/mcp.json",
      "docs/listener-container/deployment.yaml",
      "docs/listener-container/rbac.yaml",
    ]) {
      const text = read(file);
      expect(text, file).not.toMatch(/\bCORE-\d+/);
      expect(text, file).not.toMatch(/\/Users\/|\.claude\/worktrees|sprint/i);
    }
  });
});

describe("the listener image", () => {
  const dockerfile = read("Dockerfile.listen");

  it("pins the client, kubectl and gh, and checks the two downloads against their checksums", () => {
    expect(dockerfile).toMatch(/^ARG CLAUDE_CODE_VERSION=\d+\.\d+\.\d+$/m);
    expect(dockerfile).toContain('npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"');
    expect(dockerfile).toMatch(/^ARG KUBECTL_VERSION=\d+\.\d+\.\d+$/m);
    expect(dockerfile).toMatch(/^ARG GH_VERSION=\d+\.\d+\.\d+$/m);
    expect(dockerfile.match(/sha256sum -c -/g)).toHaveLength(2);
  });

  it("runs the listener as uid 10001 with its health check, and holds no key, token or permission skip", () => {
    expect(dockerfile).toContain("USER 10001:10001");
    expect(dockerfile).toContain('ENTRYPOINT ["node", "dist/index.js", "listen"]');
    expect(dockerfile).toMatch(/HEALTHCHECK[\s\S]*CMD \["node", "dist\/index\.js", "listen", "--healthcheck"\]/);
    expect(dockerfile).toContain("TELLAGEN_LISTEN_MCP_CONFIG=/app/listen/mcp.json");
    for (const forbidden of [/TELLAGEN_API_KEY=/, /ANTHROPIC_API_KEY=/, /CLAUDE_CODE_OAUTH_TOKEN=/, /dangerously/i, /bypassPermissions/, /skip-permissions/i]) {
      expect(dockerfile).not.toMatch(forbidden);
    }
  });

  it("gives the client the Tellagen server and nothing else, with no key in the file", () => {
    const config = JSON.parse(read("listen/mcp.json")) as { mcpServers: Record<string, { command: string; args: string[]; env?: unknown }> };
    expect(Object.keys(config.mcpServers)).toEqual(["tellagen"]);
    // The set of tools comes from the variable that the listener sets for a feed start. Without it the server lists its default sets.
    expect(config.mcpServers.tellagen).toEqual({
      command: "node",
      args: ["/app/dist/index.js"],
      env: { TELLAGEN_TOOLSETS: "${TELLAGEN_TOOLSETS:-diagnosis,incidents}" },
    });
    expect(read("listen/mcp.json")).not.toMatch(/tllg_|tgn_|sk-|token/i);
  });

  it("runs one replica that is replaced, and a role that reads no secret", () => {
    const deployment = read("docs/listener-container/deployment.yaml");
    expect(deployment).toContain("replicas: 1");
    expect(deployment).toMatch(/strategy:\n\s+type: Recreate/);
    expect(deployment).toContain('command: ["node", "dist/index.js", "listen", "--healthcheck"]');
    // The startup probe starts Node, which can take more than the default second on a busy node.
    const startup = deployment.slice(deployment.indexOf("startupProbe:"), deployment.indexOf("livenessProbe:"));
    expect(startup).toMatch(/timeoutSeconds: 10\n/);
    const liveness = deployment.slice(deployment.indexOf("livenessProbe:"), deployment.indexOf("resources:", deployment.indexOf("livenessProbe:")));
    expect(liveness).toMatch(/timeoutSeconds: 10\n/);
    const rbac = read("docs/listener-container/rbac.yaml");
    const rules = rbac.slice(rbac.indexOf("rules:"), rbac.indexOf("---", rbac.indexOf("rules:")));
    expect(rules).not.toMatch(/secrets|configmaps|serviceaccounts|"\*"/);
    expect(rules.match(/verbs: \["get", "list"\]/g)?.length).toBe(rules.match(/verbs:/g)?.length);
  });
});

describe("what the files say about secrets and about the image", () => {
  it("makes the Secret from a private file, never from a value on the command line", () => {
    const deployment = read("docs/listener-container/deployment.yaml");
    expect(deployment).toContain("--from-env-file");
    expect(deployment).toMatch(/chmod 600/);
    expect(deployment).toMatch(/rm /);
    for (const file of ["README.md", "docs/listener-container/deployment.yaml", "docs/listener-container/rbac.yaml", "CHANGELOG.md", "SKILL.md"]) {
      expect(read(file), file).not.toContain("--from-literal");
    }
    // A key or a token is never given as a value in a docker command either.
    expect(read("README.md")).not.toMatch(/-e (TELLAGEN_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY)=/);
  });

  it("claims no published image and no job that builds one, and says how to build it", () => {
    const ci = read(".github/workflows/ci.yml");
    const release = read(".github/workflows/release.yml");
    expect(`${ci}${release}`).not.toMatch(/ghcr\.io|Dockerfile\.listen/);
    for (const file of ["README.md", "CHANGELOG.md", "SKILL.md", "docs/listener-container/deployment.yaml", "docs/listener-container/rbac.yaml"]) {
      const text = read(file);
      expect(text, file).not.toContain("ghcr.io/tellagen");
      expect(text, file).not.toMatch(/third job|publishes the listener image/i);
    }
    expect(read("README.md")).not.toMatch(/It also builds `Dockerfile\.listen`/);
    expect(read("README.md")).toContain("docker build -f Dockerfile.listen");
  });

  it("names no tool that does not exist", () => {
    for (const file of ["README.md", "SKILL.md", "CHANGELOG.md", "server.json", "src/errors.ts", "src/tools/proposals.ts", "src/tools/catalog.ts"]) {
      const text = read(file);
      expect(text, file).not.toContain("tellagen_propose_declaration");
      expect(text, file).not.toContain("tellagen_declare_incident_from_alert");
    }
  });
});

describe("the workflows", () => {
  const ci = read(".github/workflows/ci.yml");
  const release = read(".github/workflows/release.yml");

  it("run install, typecheck, the tests and the build on pull requests and on master", () => {
    expect(ci).toMatch(/on:\n  pull_request:\n  push:\n    branches: \[master\]/);
    for (const step of ["npm ci", "npm run lint", "npm test", "npm run build"]) {
      expect(ci).toContain(`run: ${step}`);
    }
    expect(ci).toContain("permissions:\n  contents: read");
  });

  it("run the tests on the newest 1.x of the MCP SDK too, whose private parts the server uses", () => {
    const job = ci.split("\n  newest-sdk:\n")[1]?.split(/\n  [a-z-]+:\n/)[0] ?? "";
    expect(job).toContain("npm install --no-save @modelcontextprotocol/sdk@^1");
    for (const step of ["npm ci", "npm run lint", "npm test", "npm run build"]) expect(job).toContain(step);
    expect(job).toContain("node scripts/smoke.mjs");
  });

  it("publish on a version tag only after the tests pass, with provenance, then create the release from the changelog", () => {
    expect(release).toMatch(/on:\n  push:\n    tags: \["v\*"\]/);
    const order = ["scripts/changelog-section.mjs", "npm ci", "npm run lint", "npm test", "npm run build", "npm publish --provenance", "gh release create"].map(
      (step) => release.indexOf(step),
    );
    expect(order.every((index) => index > 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(release).toContain("id-token: write");
    expect(release).toContain("--notes-file");
    expect(release).toContain("does not match package.json version");
  });

  it("gives the right to publish only to the publish job, which runs after the tests and no install script", () => {
    const [testJob, publishJob] = release.split("\n  publish:\n");
    expect(publishJob).toContain("needs: test");
    expect(testJob).not.toContain("id-token: write");
    expect(testJob).not.toContain("contents: write");
    expect(testJob).not.toContain("secrets.");
    expect(publishJob).toContain("id-token: write");
    expect(publishJob).toContain("npm ci --ignore-scripts");
    expect(publishJob).not.toContain("npm test");
    // The token is exported only when the secret exists.
    expect(publishJob).toMatch(/if: env\.HAS_NPM_TOKEN == 'true'\n\s+env:\n\s+NODE_AUTH_TOKEN/);
    expect(publishJob.match(/NODE_AUTH_TOKEN/g)).toHaveLength(1);
  });

  it("refuse a tag that does not match both versions of server.json, before anything is published", () => {
    const [testJob] = release.split("\n  publish:\n");
    expect(testJob).toContain("require('./server.json').version");
    expect(testJob).toContain("require('./server.json').packages[0].version");
    // The step itself, run as the workflow runs it.
    const step = runScripts(release).find((script) => script.includes("server.json"))!;
    const run = (tag: string) => spawnSync("bash", ["-euo", "pipefail", "-c", step], { cwd: root, env: { PATH: process.env.PATH, TAG: tag }, encoding: "utf8" });
    const version = JSON.parse(read("package.json")).version as string;
    expect(run(`v${version}`).status, run(`v${version}`).stderr).toBe(0);
    expect(run("v9.9.9").status).toBe(1);
  });

  it("publish to the MCP registry only when the repository variable turns it on, after the npm publish", () => {
    const registry = release.split("\n  registry:\n")[1]!;
    expect(registry).toContain("needs: publish");
    expect(registry).toContain("if: vars.MCP_REGISTRY_PUBLISH == 'true'");
    expect(registry).toContain("cosign verify-blob");
    expect(registry).toMatch(/MCP_PUBLISHER_VERSION: v\d+\.\d+\.\d+\n/);
    expect(registry).not.toMatch(/secrets\.|releases\/latest/);
    expect(release.indexOf("mcp-publisher publish")).toBe(-1);
    expect(registry).toContain('mcp-publisher" publish');
  });

  it("refuses a tag that is not on master and a changelog heading with no date", () => {
    expect(release).toContain('git merge-base --is-ancestor "$GITHUB_SHA" origin/master');
    expect(release).toContain('changelog-section.mjs --release "$TAG"');
    expect(isReleased("## 0.5.0 - Unreleased\n\ntext\n", "0.5.0")).toBe(false);
    expect(isReleased("## 0.5.0\n\ntext\n", "0.5.0")).toBe(false);
    expect(isReleased("## 0.5.0 - 2026-12-01\n\ntext\n", "v0.5.0")).toBe(true);
    expect(isReleased(changelog, "0.4.3")).toBe(true);
    expect(isReleased(changelog, "9.9.9")).toBe(false);
  });

  /** The shell text of every `run:` step, single-line or block. */
  function runScripts(workflow: string): string[] {
    const lines = workflow.split("\n");
    const scripts: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const match = /^(\s*)(?:- )?run:\s*(.*)$/.exec(lines[i]!);
      if (!match) continue;
      if (match[2] !== "|") {
        scripts.push(match[2]!);
        continue;
      }
      const indent = match[1]!.length;
      const block: string[] = [];
      while (i + 1 < lines.length && (lines[i + 1]!.trim() === "" || lines[i + 1]!.search(/\S/) > indent)) {
        block.push(lines[++i]!);
      }
      scripts.push(block.join("\n"));
    }
    return scripts;
  }

  it("never put a secret or a value from the event into a script: they go through env", () => {
    for (const workflow of [ci, release]) {
      const scripts = runScripts(workflow);
      expect(scripts.length).toBeGreaterThan(4);
      for (const script of scripts) expect(script).not.toContain("${{");
      expect(workflow).toContain("persist-credentials: false");
    }
    expect(runScripts(release).some((script) => script.includes('"$TAG"'))).toBe(true);
  });
});
