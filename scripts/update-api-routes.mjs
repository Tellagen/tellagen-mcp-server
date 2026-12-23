#!/usr/bin/env node
// Copies the list of public REST routes from a Tellagen checkout.
//
//   node scripts/update-api-routes.mjs <Tellagen checkout>
//
// The list is every method and path of web/lib/api-docs/openapi/public-v1.yaml.
// It goes to test/fixtures/publicApiRoutes.json. A test compares it with the
// paths that this server calls, so run the tests afterwards.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const OPENAPI_FILE = join("web", "lib", "api-docs", "openapi", "public-v1.yaml");

/** "GET /api/v1/…" for each operation under `paths:`. Reads the indentation the file uses, so it needs no YAML library. */
export function routesOf(yaml) {
  const routes = [];
  let inPaths = false;
  let path;
  for (const line of yaml.split(/\r?\n/)) {
    if (/^paths:\s*$/.test(line)) inPaths = true;
    else if (inPaths && /^[^\s#]/.test(line)) break;
    else if (inPaths) {
      const named = /^ {2}["']?(\/[^"'\s]*?)["']?:\s*$/.exec(line);
      const method = /^ {4}(get|post|put|patch|delete):/.exec(line);
      if (named) path = named[1];
      else if (method && path) routes.push(`${method[1].toUpperCase()} ${path}`);
    }
  }
  return routes.sort();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const checkout = process.argv[2];
  if (!checkout) {
    process.stderr.write("Usage: node scripts/update-api-routes.mjs <Tellagen checkout>\n");
    process.exit(1);
  }
  const routes = routesOf(readFileSync(join(resolve(checkout), OPENAPI_FILE), "utf8"));
  if (routes.length === 0) {
    process.stderr.write("Found no route in the OpenAPI file. Nothing was written.\n");
    process.exit(1);
  }
  const target = join(dirname(fileURLToPath(import.meta.url)), "..", "test", "fixtures", "publicApiRoutes.json");
  const about = "The public REST routes of Tellagen, from its OpenAPI file. Write it with: npm run api-routes:update -- <Tellagen checkout>.";
  writeFileSync(target, `${JSON.stringify({ about, routes }, null, 2)}\n`);
  process.stdout.write(`Wrote ${routes.length} routes. Now run: npm test\n`);
}
