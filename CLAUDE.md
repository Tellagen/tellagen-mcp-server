# CLAUDE.md

Guidance for an agent that changes this repository: the Tellagen MCP server, published to npm as `@tellagen/mcp-server`. `README.md` has the tools, the environment variables and the release steps; this file holds what is easy to get wrong.

## Commands

- `npm ci`, then `npm run lint` (typecheck), `npm test` (vitest) and `npm run build`. CI runs the same four on Node 20 and 22, then `npm run smoke`, which starts the built server with no key.
- Run one file: `npx vitest run test/<name>.test.ts`.

## Things that move together

- **The guide.** `SKILL.md` is the one source of the guide. `src/guide-resources.ts` cuts it into the `resource://tellagen/guide/...` resources by its `## ` headings, and `src/server.ts` holds the short instructions that name them. Rename, add or remove a `## ` heading and change `guide-resources.ts` in the same commit; `test/agent-guide.test.ts` and `test/instructions.test.ts` check the result. Keep the instructions short: detail belongs in a guide part that the model reads when it reaches the step.
- **The version.** `package.json`, `package-lock.json`, `server.json` and `src/version.ts` hold the same version, and `CHANGELOG.md` starts with its section (`## <version> - Unreleased` until the release date is known). Tests keep them equal.
- **The contracts.** `contracts/runbooks` is a copy of the Tellagen contract bundle. Never edit it by hand: `npm run contracts:update -- <contracts folder of a Tellagen checkout>` copies and checks it.
- **The feed.** `src/listen-config.ts` (`feed`), `src/listen-feed.ts` (the loop, the cursor file with its queue and start times, and `judgeEvent`), `feedPrompt` in `src/listener.ts` and `tellagenFeedToolNames` in `src/listen-rules.ts` move together, and so do `listen/mcp.json` and `FEED_TOOLSETS`. The events are `incident.created`, `suggestion.decided` (only `data.suggestion.source` `agent`) and `status_update.due`. The key of an event is the number `data.incident.id`. A prompt holds only that number, a proposal number, an enum value or a time, never the reference and never text of an event. A reference reaches a log line or `--status` only when it matches `SAFE_REFERENCE`. The cursor file holds `workspace`, `cursor`, `event_ids` (the last 500), `queue` (at most 20 waiting events), `starts` (the starts of the last hour, at most 30, which both limits read) and `updated_at`. The queue and the starts are checked again on every read. Before a client starts, its event leaves the saved queue and its start is saved. The age of an event counts from `stored_at`, and from `timestamp` only when an older Tellagen sends no `stored_at`. While the feed answer says `agents_paused` nothing starts. A feed start gets `TELLAGEN_TOOLSETS=diagnosis,incidents,response` in its environment, and its tools are the entries of the `diagnosis` and `incidents` sets with the effect `read`, `FEED_READ_TOOLS`, and the entries marked `propose`. It never gets another tool that writes, also not one of a diagnosis run. The person's own allow rules are checked against the list of a diagnosis run, so a feed start also gets `feedDeniedTools` in `--disallowedTools`: every other tool of the server, under each name that the server can have. Do not give `feed: true` to `inspectClientSettings`: the listener would refuse a person whose rules fit a diagnosis run. `test/listen-feed.test.ts` checks both lists. Every `tellagen_*` name in a feed prompt must be on that list. The kinds of the propose tools must be kinds that the backend takes from an agent key (`test/proposal-tools.test.ts` pins them).
- **The plugin.** `Tellagen/tellagen-plugin` pins this package in `.mcp.json` and in every command of `hooks/hooks.json`, and `Tellagen/tellagen-marketplace` holds a copy of the plugin. A new minor version here needs the pin raised in the plugin, then the copy refreshed.

## Rules

- Standard output belongs to the MCP protocol and to a hook's answer. Write notes for a person to standard error.
- A missing key or address is never fatal: the server starts and each tool explains the setup. Keep that true for every new setting.
- This repository is public. Name no internal ticket, person or private path in any file.
- Do not commit, push, tag or publish unless you are asked to. A tag `v<version>` on `master` publishes to npm.
