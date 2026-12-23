/**
 * Every REST path this server calls is in the public OpenAPI file of Tellagen,
 * or is on the list below with the reason it is not.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { OPENAPI_FILE, routesOf } from "../scripts/update-api-routes.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Routes that a key may call and that the OpenAPI file leaves out. `*` stands
 * for any method. Remove a line when the route gets into the file.
 */
const SIGN_IN = "Sign-in of a client. It is not part of the key reference.";
const DIAGNOSIS = "Diagnosis protocol, preview for coding clients. contracts/ pins its wire shape.";
const PREVIEW = "Preview route for coding clients. The public reference does not describe it yet.";
const CLIENT_CHECKS = "Tool checks of the clients in Settings > Local diagnosis. Only this server calls it.";
const NOT_IN_OPENAPI: Record<string, string> = {
  "* /api/v1/auth/me": SIGN_IN,
  "GET /api/v1/auth/me": SIGN_IN,
  "POST /api/v1/auth/device/start": SIGN_IN,
  "POST /api/v1/auth/device/token": SIGN_IN,
  "GET /api/v1/investigations": DIAGNOSIS,
  "PATCH /api/v1/investigations/{}": DIAGNOSIS,
  "GET /api/v1/investigations/{}/context": DIAGNOSIS,
  "GET /api/v1/investigations/{}/coverage": DIAGNOSIS,
  "GET /api/v1/investigations/{}/runbook-waivers": DIAGNOSIS,
  "GET /api/v1/incidents/{}/investigations": DIAGNOSIS,
  "GET /api/v1/incidents/{}/investigations/workspace": DIAGNOSIS,
  "PATCH /api/v1/incidents/{}/investigations/scope": DIAGNOSIS,
  "* /api/v1/incidents/{}/investigation-attachments/{}": DIAGNOSIS,
  "GET /api/v1/investigation-runs/{}/trace": DIAGNOSIS,
  "POST /api/v1/investigation-runs/{}/trace": DIAGNOSIS,
  "POST /api/v1/investigation-runs/{}/check-attempts": DIAGNOSIS,
  "POST /api/v1/investigation-runs/{}/heartbeat": DIAGNOSIS,
  "* /api/v1/investigation-runs/{}/amendments": DIAGNOSIS,
  "* /api/v1/investigation-runs/{}/requests/{}": DIAGNOSIS,
  "POST /api/v1/investigation-runs/{}/requests/{}/pickup": DIAGNOSIS,
  "POST /api/v1/incidents/{}/findings": DIAGNOSIS,
  "PATCH /api/v1/findings/{}": DIAGNOSIS,
  "POST /api/v1/findings/{}/promote": DIAGNOSIS,
  "GET /api/v1/datasources": PREVIEW,
  "GET /api/v1/incidents/{}/impact-summary": PREVIEW,
  "GET /api/v1/incidents/{}/situation-report": PREVIEW,
  "POST /api/v1/incidents/{}/situation-report": PREVIEW,
  "GET /api/v1/incidents/{}/status-update-share-options": PREVIEW,
  "GET /api/v1/incidents/{}/postmortem/revision-requests/{}": PREVIEW,
  "GET /api/v1/incidents/{}/postmortem/runbook-analysis-requests/{}": PREVIEW,
  "* /api/v1/answers": PREVIEW,
  "GET /api/v1/timeline/{}/comments": PREVIEW,
  "POST /api/v1/timeline/{}/comments": PREVIEW,
  "* /api/v1/settings/agent/tool-report": CLIENT_CHECKS,
  "GET /api/v1/settings/agent/diagnostic-sessions/{}": CLIENT_CHECKS,
  "POST /api/v1/settings/agent/diagnostic-sessions/{}/reports": CLIENT_CHECKS,
};

interface Call {
  method: string;
  path: string;
  file: string;
}

const METHODS = new Set(["get", "post", "put", "patch", "delete"]);

/** The path of a literal, with `{}` for a filled-in part and no query. Undefined for any other string. */
function pathOf(node: ts.Node): string | undefined {
  let text: string;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) text = node.text;
  else if (ts.isTemplateExpression(node)) {
    text = node.head.text;
    for (const span of node.templateSpans) text += `\u0000${span.literal.text}`;
  } else return undefined;
  // `${baseUrl}/api/v1/…`: the address in front is not part of the path.
  text = text.replace(/^\u0000(?=\/api\/v1\/)/, "");
  // The bare prefix is a check of the `api` command, not a route.
  if (!text.startsWith("/api/v1/") || text === "/api/v1/" || /\s/.test(text)) return undefined;
  // A filled-in part that does not follow "/" is a query string.
  return text.split("?")[0]!.replace(/([^/])\u0000.*$/, "$1").replace(/\u0000/g, "{}");
}

/** The methods of the calls that take this expression as their path. */
function methodsOf(node: ts.Node, source: ts.SourceFile): string[] {
  const parent = node.parent;
  if (ts.isCallExpression(parent)) {
    const callee = parent.expression;
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "";
    if (METHODS.has(name)) return [name.toUpperCase()];
    if (name === "postJson") return ["POST"];
    if (name === "request" && ts.isStringLiteral(parent.arguments[0]!)) return [parent.arguments[0].text];
    return methodsOf(parent, source);
  }
  if (ts.isConditionalExpression(parent) || ts.isParenthesizedExpression(parent)) return methodsOf(parent, source);
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    const name = parent.name.text;
    let scope: ts.Node = parent;
    while (!ts.isBlock(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
    const methods: string[] = [];
    const visit = (child: ts.Node) => {
      if (ts.isIdentifier(child) && child.text === name && ts.isCallExpression(child.parent) && child.parent.arguments.includes(child)) {
        methods.push(...methodsOf(child, source));
      }
      ts.forEachChild(child, visit);
    };
    visit(scope);
    return methods;
  }
  return [];
}

function readCalls(): Call[] {
  const found: Call[] = [];
  const files = (readdirSync(join(root, "src"), { recursive: true }) as string[]).filter((name) => name.endsWith(".ts"));
  for (const file of files) {
    const source = ts.createSourceFile(file, readFileSync(join(root, "src", file), "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      const path = pathOf(node);
      if (path) {
        const methods = methodsOf(node, source);
        for (const method of methods.length ? methods : ["*"]) found.push({ method, path, file });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

let read: Call[] | undefined;
const calls = (): Call[] => (read ??= readCalls());

/** A `{}` of the server matches only a parameter; a fixed word matches only the same word. */
function matches(call: Call, route: string): boolean {
  const [method, path] = route.split(" ") as [string, string];
  if (call.method !== "*" && call.method !== method) return false;
  const wanted = call.path.split("/");
  const parts = path.split("/");
  return parts.length === wanted.length && parts.every((part, i) => (part.startsWith("{") ? wanted[i] === "{}" : part === wanted[i]));
}

function missing(routes: string[]): string[] {
  const left = calls().filter((call) => !routes.some((route) => matches(call, route)));
  return [...new Set(left.filter((call) => !NOT_IN_OPENAPI[`${call.method} ${call.path}`]).map((call) => `${call.method} ${call.path} (src/${call.file})`))].sort();
}

const snapshot = (JSON.parse(readFileSync(join(root, "test", "fixtures", "publicApiRoutes.json"), "utf8")) as { routes: string[] }).routes;

describe("the REST paths the server calls", () => {
  it("are found in the source", () => {
    const found = calls();
    expect(found.length).toBeGreaterThan(70);
    expect(found).toContainEqual({ method: "POST", path: "/api/v1/investigations/{}/pickup", file: "tools/investigations.ts" });
    expect(found).toContainEqual({ method: "POST", path: "/api/v1/auth/device/start", file: "signin.ts" });
    expect(found).toContainEqual({ method: "GET", path: "/api/v1/incidents/{}/affected-customers", file: "tools/context.ts" });
  });

  it("do not count a fixed word as the value of a parameter", () => {
    const route = "GET /api/v1/incidents/{id}";
    expect(matches({ method: "GET", path: "/api/v1/incidents/{}", file: "" }, route)).toBe(true);
    expect(matches({ method: "GET", path: "/api/v1/incidents/foo", file: "" }, route)).toBe(false);
  });

  it("are all in the OpenAPI file, or listed with a reason", () => {
    expect(missing(snapshot)).toEqual([]);
  });

  it("list no route as absent that is in the file, or that the server no longer calls", () => {
    for (const [route, reason] of Object.entries(NOT_IN_OPENAPI)) {
      const [method, path] = route.split(" ") as [string, string];
      expect(reason.length, route).toBeGreaterThan(20);
      expect(calls().some((call) => call.method === method && call.path === path), `${route} is not called`).toBe(true);
      expect(snapshot.some((known) => matches({ method, path, file: "" }, known)), `${route} is in the file`).toBe(false);
    }
  });

  // With the app repo next to this one, the same check runs on its file as it is now.
  const openapi = join(process.env.TELLAGEN_APP_REPO ?? join(root, "..", "tellagen"), OPENAPI_FILE);
  it.skipIf(!existsSync(openapi))("are all in the OpenAPI file of the app repo", () => {
    expect(missing(routesOf(readFileSync(openapi, "utf8")))).toEqual([]);
  });
});
