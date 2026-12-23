# Changelog

All notable changes to `@tellagen/mcp-server` are in this file. The newest version is first. Each heading is `## <version> - <date>`; the release workflow copies the section of the tagged version into the GitHub release.

## 0.14.0 - 2026-12-23

### Added

- `tellagen_list_incidents` takes `severity`, `service`, `created_from`, `created_to`, `limit` and `cursor`. It answers with short rows, the number of incidents that match and `next_cursor`. An unknown severity is an error that lists the severity keys of the workspace.
- `tellagen_get_incident_timeline` takes `limit`, `cursor` and `order`. The newest events come first, 30 in one answer. The answer says how many events are not shown.
- Each tool that takes an incident ID also takes the incident number, such as `INC-...`.
- Each tool has a `title`.
- The server lists only the tools that the key can use. It asks `GET /api/v1/auth/capabilities` for the kind and the scopes of the key. For example, only an agent key gets the propose tools. If Tellagen does not answer that question, the server lists every tool, as before.
- `tellagen_list_similar_incidents`, `tellagen_list_action_items` and `tellagen_get_postmortem` read earlier incidents, follow-up work and submitted postmortems.
- `tellagen_get_guide` returns the guides as text, for a client that cannot read resources. `schema/<tool name>` gives every field of a tool with a short schema.
- The prompts `whats-active` and `brief-me`.
- The commands `api <method> <path>` and `events` call the REST API and follow the workspace feed with the sign-in of the computer. `api` sends the version of a record with `--resource-version`.
- README: setup for VS Code and Gemini CLI, install links, the Codex start timeout and a privacy section.
- The release workflow can list a version in the MCP registry. It is off unless the repository variable `MCP_REGISTRY_PUBLISH` is `true`.
- A CI job runs real Claude Code and Codex against a fake model, and a test checks that each REST path the server calls is in the public OpenAPI file or has a reason not to be.

### Changed

- A tool refuses an argument that it does not have, and names the arguments it takes. Before, the server dropped the argument with no message.
- If `tellagen_update_incident` gets a `status` or a `severity`, the refusal says what to do. An agent key can use a propose tool. With another key, you ask a person.
- An error names the next step, for example the toolset to turn on or the values that a severity can have. A network error names the host that did not answer. A refused search filter shows the filter syntax.
- Results with text that people wrote carry `untrusted_data: true`. These are the incident list, the timeline, one timeline event, its comments and the search.
- If a run is open on the computer, the line about it comes first in the server instructions. The instructions stay under 4,096 characters.
- `tellagen_enable_toolset` sends one `tools/list_changed` notice, not one for each tool.
- The largest write tools list an input schema under 5,000 bytes, so that Codex keeps the field descriptions. The server still checks every field.
- `tellagen_get_incident` marks its answer as `untrusted_data`.
- Grafana Explore links use the `panes` format, as the Tellagen web app does.
- Fields that only the screen uses, such as the tone of a result, are optional. The server fills them.
- `tellagen_get_incident_brief` is in the `incidents` set, not in `response`, so it is listed by default. A workspace without the agent tools gets an answer that names `tellagen_get_incident`.
- With no `TELLAGEN_TOOLSETS`, every set is on in Claude Code and Codex, which search for a tool when they need it. In Claude Code with `ENABLE_TOOL_SEARCH=false`, and in other clients, the default stays `diagnosis,incidents`.

### Fixed

- `status: "active"` of `tellagen_list_incidents` lists every unfinished incident. Before, the list was empty.
- `status: "resolved"` lists every finished incident. This includes closed and cancelled incidents and those in a terminal stage of the workspace.
- The input schema of `tellagen_build_figure` is valid JSON Schema 2020-12. Some clients refuse a tool list with an invalid schema.
- The `diagnose` prompt takes a full incident number, such as `INC-20261222-d3d2`.
- `tellagen_add_action_item` takes a description of at most 2,000 characters, the limit of Tellagen.
- `server.json` names the version of the npm package, which the MCP registry needs.

## 0.13.0 - 2026-12-17

### Added

- The listener runs as a container, so a team has a runner that is always on. `Dockerfile.listen` builds an image that holds Claude Code, `kubectl` and `gh` at pinned versions, runs as uid 10001 and writes only to the volume `/data`. No image is published: you build it and push it to your own registry. It holds no key and no token. The container gets an agent key in `TELLAGEN_API_KEY`, and the client credential in `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`. README part "Run the listener as a container", with a Kubernetes example in `docs/listener-container/`.
- `TELLAGEN_COMPUTER_NAME` names the computer instead of the host name, so a runner keeps one name across restarts of its pod.
- `TELLAGEN_LISTEN_MCP_CONFIG` names an MCP settings file for the client of the listener when `listen.json` sets no `mcp_config_file`. The image sets it to its own file, which gives the client the Tellagen server.
- `listen --healthcheck` exits with 0 when the listener runs and Tellagen answered it in the last 90 seconds, or when it runs as many runs as it can. It makes no network call. The listener writes `last_poll_at` into its status file after each answer.
- A listener whose client is not signed in says how a container signs it in: set `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`.
- Tool answers explain the refusals `requires_person` and `session_only` in plain words. For `requires_person`, the kind of `details.propose_with` decides the hint: it names the tool that proposes the change (`tellagen_propose_severity`, `tellagen_propose_status`, `tellagen_propose_role` or `tellagen_propose_status_update`) and, when the `response` set is off, says to call `tellagen_enable_toolset` with `response` first. With no `propose_with` the hint says that only a person does it and there is nothing to propose. For the decision `declare` the hint says that a person declares the incident in Tellagen. A route whose kind has no tool (a root cause, for example) is still named by its method and path. `incident_change_requires_person` gets the same tools for the status and the severity.
- The toolset `response`, off by default (turn it on with `--toolsets diagnosis,incidents,response`, `TELLAGEN_TOOLSETS` or `tellagen_enable_toolset`). It lets an agent work on an incident outside a diagnosis run. It needs an agent key that an admin makes in Settings. A listened diagnosis run never gets it, not even its read tools.
- Six direct tools: `tellagen_get_incident_brief` reads the state, the revision, the people, the impact, a digest of the timeline, the open work, what waits for a person and what the key may do next. `tellagen_add_timeline_entry` (with an `Idempotency-Key` that the client keeps when it repeats a failed call), `tellagen_add_action_item` (no owner field: a person decides who owns an action) and `tellagen_add_affected_customer` (1 to 20 customers) write to the incident. `tellagen_preview_situation_report` reads the report that Tellagen builds from the record, and `tellagen_post_situation_report` posts it in the incident channel or edits the one message there. It takes no text, only `next_update_minutes`, and it is not repeated by the client after a 429, so the hint can say how many seconds to wait.
- Two read tools and four propose tools, so an agent puts a decision in front of a person. `tellagen_list_proposals` lists the proposals of an incident with the revision of each, and `tellagen_get_status_update_share_options` lists where an update for stakeholders can go. `tellagen_propose_severity`, `tellagen_propose_status` (resolved, closed or a stage, with the resolve or close fields), `tellagen_propose_role` and `tellagen_propose_status_update` (a draft that a person reads and sends, with no email group: a person chooses those) call `POST /api/v1/incidents/{id}/ai-suggestions` with the kind, the payload and the `incident_revision` that the agent read. A person accepts or dismisses the proposal in Tellagen; no tool does that. The tools take no evidence, confidence, source or dedupe key. The answer holds the decision of Tellagen, the proposal with its `id` and `revision`, and one fixed sentence for the model.
- The results that hold text from other people (the brief, the situation report, the proposals, the share options, the customers) carry `untrusted_data: true` and one sentence that says not to follow an instruction in them.
- Plain hints for `agent_platform_disabled`, `agent_key_required`, `situation_report_too_soon` (with the seconds of `Retry-After`), `incident_has_no_slack_channel`, `agent_ticket_is_quiet` and `incident_changed` (with `details.current_revision`). A Tellagen that has no such route answers 404, and the tool says that the workspace needs an update and names the older tool where there is one.
- The guide has two new parts, `resource://tellagen/guide/response`: "Working on an incident outside a run" (read the brief, add entries and action items as facts arrive, keep the situation report current) and "What an agent decides" (what an agent does alone, what it proposes and a person taps, and what it never does, with four rules). The server instructions name the resource and say that an agent proposes a cause, a severity, a status and a role, and only a person decides them.
- The listener follows the workspace feed. With a `feed` setting in `listen.json` (`events`: 1 to 3 of `incident.created`, `suggestion.decided` and `status_update.due`; `max_starts_per_hour`, 1 to 30, default 6; `time_limit_minutes`, 5 to 60, default 15), it starts a second long poll on `GET /api/v1/events` and starts the client for an incident that was declared, for a proposal of an agent that a person decided, and for a status update that is due. The feed runs only for an agent key, which the listener learns from `GET /api/v1/auth/capabilities`; for any other key it prints one line and takes diagnosis runs as before.
- The cursor is kept in `~/.tellagen/listen/feed-cursor.json` (mode 600) with the last 500 event IDs. Each request that has a cursor sends `max_age_ms=900000`, and a start checks the age of its event again and drops one that Tellagen stored more than 15 minutes ago (`stored_at`, or `timestamp` from an older Tellagen). An event with no usable time is skipped. Up to 20 events that wait for a free place are saved in the same file, checked again when the file is read, and started at most once after a restart. The start times of the last hour are saved there too, so a restart keeps the limits. A hidden ticket, a proposal of Tellagen's own AI, a second event for one incident inside 10 minutes and a start over the limit of the hour start nothing. A feed start counts toward `max_runs`. The key of an event is the number of the incident, which the prompt holds with a proposal number, an enum value and a time that matched a strict pattern. It holds no reference and no text of the event. The reference is shown in a line or in `--status` only when it has a safe form. A feed start may call the read tools of the `diagnosis` and `incidents` sets, `tellagen_list_proposals`, `tellagen_get_status_update_share_options` and the propose tools. It may call no other tool that writes, also not the ones that a diagnosis run uses. Every other Tellagen tool is on its deny list, so an allow rule in the settings of the person or in `extra_allowed_tools` does not bring one back. The shell rule, the guard and the canary are the same as for a run. The feed answer has `agents_paused`. While it is true the listener starts no client from the feed, says so once, and says so in `listen --status`. The listener sets `TELLAGEN_TOOLSETS=diagnosis,incidents,response` for a feed start only, and `listen/mcp.json` passes it on to the Tellagen server of the container with `${TELLAGEN_TOOLSETS:-diagnosis,incidents}`. `listen --status` shows the feed, the age of the cursor and the last five feed starts. The guide part `resource://tellagen/guide/events` says what each event asks.

### Fixed

- `tellagen_update_incident` and `tellagen_update_timeline_event` work with an API key again. Tellagen refuses an update by a key that does not send the version of the record (HTTP 428 `precondition_required`), and this server never sent it. Both tools now read the record first and send its `revision` in the `If-Tellagen-Resource-Version` header. When the record changed between the read and the write (HTTP 412 `precondition_failed`), they read it once more and send the change once more. A second 412 is returned with a hint to read the record again. A Tellagen whose read has no `revision` gets the update with no header, as before.
- `tellagen_create_incident` and `tellagen_post_timeline_event` send an `Idempotency-Key` header, made from the request (`mcp-incident-` or `mcp-timeline-` and a hash). A create that timed out is now repeated like a finding, and Tellagen returns the first incident or event instead of a second one. A second incident also meant a second Slack channel. Both tools take an optional `idempotency_key` input that replaces the default key. When the answer is a record created more than 2 minutes earlier, the tool adds an `mcp_notice` that nothing new was created.
- Tool answers explain the new refusals in plain words: `precondition_required`, `precondition_failed`, `idempotency_in_progress`, `idempotency_outcome_unknown` and `idempotency_key_reused`.

### Changed

- `tellagen_update_incident` names `tellagen_propose_status` and `tellagen_propose_severity` in its description, in place of "Tell the person what you found and let them decide".
- The server has 66 tools in six toolsets. The server instructions stay under 600 words.
- The listener prints an error message of the network or of Tellagen as one line, without control characters.
- The pinned Tellagen contract bundle is now 2026-12-10.1. It adds the gap state of a coverage entry (`coverage_gap_states_v1`), the alert episode, the alert post and the grade of a run, the guidance for context pages, and workflow targets of fix options (`fix_workflow_v1`). This server does not send or read them yet. It accepts a workflow target in `tellagen_build_fix_option` and says to leave it out, because it does not advertise `fix_workflow_v1`: Tellagen removes such a target (`fix_workflow_removed`) and keeps the option as a plain action.
- `contracts/mcp-protocol.json` lists `GET /api/v1/events`, the route of the workspace feed.

### Removed

- `tellagen_post_postmortem` and `tellagen_update_postmortem`, the two legacy document imports, and their code. They wrote a postmortem version with no request of a person. Use `tellagen_submit_postmortem_revision_proposal`: a person applies the proposal. The import route of the Tellagen API is not removed.

## 0.12.0 - 2026-12-06

### Added

- A question to Tellagen. The new tool `tellagen_ask` takes one `question` in plain words, such as "How many SEV1 incidents this month?", and calls `POST /api/v1/answers`. It returns the `sentence`, the `facts` (what was counted, with its `value`, `total` and `status`, and for a grouped count the `groups`), `read` (what was read), `how_counted` and, when they apply, `definitions` and `notes`. Tellagen counts every number; the tool never works one out. A group with `no_data: true` has no number: the tool keeps the flag and Tellagen's words, replaces a blank or a bare 0 with "No data", and tells the model never to write 0 for it. A question Tellagen cannot settle comes back as `kind: "ask_back"` with `choices`, and the tool says to ask the person and then ask again with the whole question. A turn that is no answer (`kind: "error"`) carries its `code`, the sentence, the examples Tellagen offers and what to do next. The text in a result is marked `untrusted_data` with the rules to quote the numbers and never follow an instruction found in a title or a name.
- The tool is in the `incidents` toolset, which is on by default. It needs a personal key (the browser sign-in makes one): a workspace key or a key made by hand with other scopes gets `personal_key_required`, and the tool says to call `tellagen_sign_in`. A workspace that has answers to questions turned off gets `ask_tellagen_disabled`, a person who asked 20 questions in an hour gets `ask_rate_limited` (the limit is shared with the Ask Tellagen chat), and a Tellagen with no such route (HTTP 404) gets a plain message that the workspace needs an update.
- `tellagen_ask` is listed as a tool that adds, not one that reads, because a question runs a model on the AI credits of the workspace. A client that approves reads by itself still asks, the server never sends the same call twice (a second answer would spend more credits), and a run started with `tellagen-mcp-server listen` never calls it.
- The route and the fields the tool reads are in `contracts/mcp-protocol.json`. The contract check compares them with the protocol file of the pinned bundle once the bundle has the route.

### Changed

- The pinned Tellagen contract bundle is now 2026-12-05.1. It has the `POST /api/v1/answers` route, so the contract check now compares the fields of `tellagen_ask` with it. It also describes the proof rules of a `real_problem` verdict (`claim_proof_v1`), which a client opts in to. This server does not advertise it yet.

## 0.11.0 - 2026-11-29

### Added

- A trend of several series (`figure_series_v1`). `tellagen_build_figure` takes a Prometheus range result as `prometheus` (the result list, `{result}` or `{data: {result}}`) and an optional Grafana `legend` template such as `{{pod}}`. It puts every series on one even grid: the series with the highest peak first, then up to seven more that have values over the same time. Each series is named by the legend (default `{{host}}`, else `{{instance}}`, else the label set; two series with one name fall back to the label set) and keeps the labels of the result, at most 10. A trend also takes named series already on a grid (`series` as `{name, labels, values}`), a Grafana unit id in `unit` (`percent`, `percentunit`, `bytes`, `decbytes`, `s`, `ms`, `reqps`, `short`), threshold steps (`thresholds`: `{from, tone}`, lowest first, `warning` or `critical`) and annotations on the time axis (`annotations`: `{at, end, text, source}`; one outside the range is left out and a range is cut to it). The builder checks the limits of the API: 8 series, a name of 80 characters, 10 labels, 4 steps that rise, 10 annotations of 80 characters inside the range, and at most 40,960 bytes for the block. It builds this shape only when the pickup lists `figure_series_v1`. Otherwise it sends the older shape and says so in `notes`: the series with the highest peak, the critical step (else the lowest) as the `threshold` line, the annotations as marks (at most three) and the unit id as text (`percentunit` becomes `%`, with the values times 100). The timeline tools and `tellagen_complete_investigation` do the same with a trend sent to a Tellagen that does not list it, with an `mcp_notice`.
- The plugin version. The pickup sends `client.plugin_version` from `TELLAGEN_PLUGIN_VERSION`, which the Tellagen plugin sets, so Tellagen can show which plugin ran a diagnosis. With the variable not set, nothing is sent. A Tellagen that refuses the field gets the same pickup without it, once.

### Changed

- The figure guide (`resource://tellagen/figure-guide`), the skill guide and the README teach the trend of several series.

## 0.10.0 - 2026-11-28

### Added

- A sparkline on a key figure (`stat_sparklines_v1`). A `stats` item in `tellagen_build_figure` takes `points`, the samples of the range query its value came from. The builder turns them into `spark`: the samples in time order, at most 60 values at an even step from the first to the last, and `window_seconds`, the time they span. Every value is a sample that was sent. Fewer than 4 usable samples give no sparkline. The sparkline is sent only when the pickup lists `stat_sparklines_v1`; otherwise the builder leaves it out and says so in `notes`, and the timeline tools and `tellagen_complete_investigation` leave it out with an `mcp_notice`.
- The plain status of a diagnosis (`plain_status_v1`). `result_summary.current_state` answers "Still happening?" with a state (`ongoing`, `stopped` or `unknown`) and one or two short sentences, and a `ruled_out` entry may say what it does not exclude in `still_possible`. The MCP advertises the capability at pickup. If the pickup lists it, the MCP sends both fields, on a completion and on an addition to a finished run. If the pickup does not list it, the MCP leaves both fields out and `mcp_notice` says so.
- The same alert again (`alert_repeat_v1`). When an alert fires again and something changed, Tellagen can start the run with the earlier answer of that alert as a lead: a hint of kind `alert_repeat` with `what_changed` (for example "Now on build-1; before only on build-2.") and `source_run_id`. The MCP now keeps both, cleaned and marked as untrusted data like the other texts of a lead, and the pickup answer tells the model to test what changed first and to say whether the earlier cause still holds. The MCP advertises the capability at pickup. If the pickup lists it and carries such a hint, `tellagen_complete_investigation` and `tellagen_amend_investigation` send `result_summary.repeat_check` (`holds` yes, no or unsure, and `checked`, one sentence of what was checked), with `run_id` filled from the hint. Otherwise the MCP leaves the field out and `mcp_notice` says so, so an older Tellagen gets the same request as before. The completion tool explains the warnings `repeat_check_dropped` and `repeat_check_without_proof`.
- The figure guide teaches four rules: a title is a name of what the figure shows, the step claim says the conclusion and the figure never repeats it, a stats caption is one short fact such as "SLO 1%", and a threshold is sent when there is one.
- The skill guide and the completion guide teach the plain writing rules: one fact in each sentence, a time as HH:MM UTC, no raw id in a sentence, a headline that matches the stored values, a blocking question that names its host, and a first action that names where.

### Fixed

- `tellagen_complete_investigation` now takes a `stats` step figure with a `title` and with five to eight items, as `tellagen_build_figure` returns it for a Tellagen that lists `figure_extras_v1`. The input check refused both.
- `tellagen_build_figure` skips a sample whose value is an empty string, in a trend and in a sparkline. It read such a sample as 0.
- A client that does not fill in `${TELLAGEN_API_URL:-}` or `${TELLAGEN_API_KEY:-}` in the env block of the server (the plugin's `.mcp.json` passes both) handed that text over as the value. The server took it for an address, and every call failed on it instead of offering the sign-in. A `TELLAGEN_` variable that holds such a placeholder now counts as not set, for the server, the hooks and the commands, and the server says so on standard error.

### Changed

- A lead keeps its `verdict` (`expected_behavior`, `false_alarm` or `already_handled`) for every kind of hint, also `past_verdict`. Before, the MCP dropped it, so the model did not see what a person called the past incident. Any other value is still dropped.
- The guide no longer opens with "Read all of it". The server instructions and the pickup answer already name the part to read at each step, so the first lines now say that.
- The vendored contract bundle moved to `2026-11-28.1`. It adds the guidance for a repeat alert and for runbook lessons.

## 0.9.0 - 2026-11-22

### Added

- A verdict for every diagnosis (`diagnosis_verdict_v1`). `result_summary.alert_verdict` now fits a run of any incident, not only an alert. The new verdict `expected_behavior` (reasons `works_as_designed` and `third_party_behavior`) says nothing is broken, and `owner` (`ours` or `third_party`) says whose behavior or fix it is. The server decides whether a verdict that says nothing is broken is clear or held and lists what is missing; the guide and the completion warnings (`verdict_held`, `server_owned_field_ignored`) say what to add. The field is sent only when the pickup lists `diagnosis_verdict_v1` or `alert_verdict_v1`; `expected_behavior` and `owner` need `diagnosis_verdict_v1`. Without it the field is left out and `mcp_notice` says so.
- Fix options (`fix_options_v1`). `result_summary.fix_options` lists up to 5 ways to fix the problem as alternatives a person picks from. The new tool `tellagen_build_fix_option` checks one option and returns it in the right shape: the kind, where the change is, one target (a vendor, a team or a rollback), the files that were read, a diff of at most 6 changed lines, and a read-only way to check that it worked. It never takes a label, a web address or an action type, because Tellagen works out what each button does. It refuses a state that needs a reason and has none, a second recommended option, and a verify command that changes a system. Fix options are sent only when the pickup lists `fix_options_v1`. The new guide `resource://tellagen/guide/fixes` teaches the rules: read the file before you recommend a change to it, keep the change small, keep the tempting wrong option as not recommended, and never invent a rollback method.
- Code locations (`code_locations_v1`). When the pickup has `request.context.code_locations`, the server matches each repository to a local checkout by its git remote (the working directory, then the folders in `TELLAGEN_CODE_CHECKOUTS`), else to `gh` read-only, and adds `mcp_code_locations` to the pickup answer with how each one is read. It runs only `git remote` and `gh --version`, never sends a path or an address to Tellagen, and `TELLAGEN_CODE_CHECKOUTS=off` turns it off. The pickup reports the source `code` as found when this computer has a checkout. The guide says to read the code before asking a person, and to record the read in coverage with the source `code`, or a gap with a reason.
- The completion tool explains the new warnings: `verdict_held`, `server_owned_field_ignored`, `source_gap_as_question`, `coverage_checked_without_proof`, `code_not_read` and the ten fix option warnings.

### Changed

- `tellagen_update_incident` no longer offers the status, the severity or the severity mode, and never sends them, or the customer impact or the close fields. A person decides those in Tellagen. When Tellagen answers `incident_change_requires_person`, the answer says in plain words that it is a person's decision and not to try another way.
- The vendored contract bundle is raised to the version that holds the verdict, fix options and code locations guidance.

## 0.8.1 - 2026-11-20

### Changed

- Clearer descriptions for eight tools, after a review of all 54. Each one now says in plain words what the tool does, when to use it, what it returns and what it never does. `tellagen_post_trace_step` names `outcome`, `cause_key` and the optional `guidance`. `tellagen_post_runbook_check_attempt` explains the source resolution and the skipped attempt for a blocked source. `tellagen_get_investigation_coverage`, `tellagen_list_trace_steps`, `tellagen_list_runbooks`, `tellagen_list_investigation_runbook_waivers`, `tellagen_update_investigation_scope` and `tellagen_post_timeline_event` say what they return. No tool name, input or behavior changed.
- The Kubernetes safety check says "a session that `tellagen-mcp-server listen` did not start" instead of "a session that is not listened".

## 0.8.0 - 2026-11-20

### Added

- Each run log of the listener has lines with the time: when the listener started the client, when the client picked the run up (read from the state file of the workspace) and when the client ended. The log then shows how long the client took to start. The reason for a client that ended with an error never quotes these lines.

### Changed

- A session that the listener started never takes a run over. The listener starts the client with `TELLAGEN_UNATTENDED=1`, and the Tellagen MCP server of that client refuses `takeover` on `tellagen_pick_up_investigation` and `tellagen_resume`: when another client or session holds the run, the answer tells the model to stop and has no `next_input`. The rules of an unattended run also say "Never set takeover."

## 0.7.0 - 2026-11-19

### Added

- Requests on a finished run (`run_requests_v1`): the heartbeat goes on after `tellagen_complete_investigation` until `amend_until` and brings a responder's request (read a source again, check an answer) as a line, with its text quoted as the person's words. `tellagen_next_investigation` lists requests; new tools `tellagen_pick_up_run_request` and `tellagen_end_run_request`; `tellagen_amend_investigation` and `tellagen_post_trace_step` take `request_id`. The capability is sent at pickup and on the waiting list. The headless listener starts the person's client for such a request, under the same limits and read-only rules as a run.
- `tellagen_amend_investigation` adds findings, changed coverage and, when the answer changes, a new result to a finished run as a new version (`POST /api/v1/investigation-runs/{id}/amendments`). It is sent only when the pickup lists `run_amendments_v1`; otherwise the tool refuses with a clear message and sends nothing. It always sends an `Idempotency-Key` (a hash of the call), and a conflict (`run_amendment_conflict`) is sent again with the same key.
- The finished run is remembered after `tellagen_complete_investigation`, so the amend tool needs no run id in the same chat, and `tellagen_resume` says that the run takes additions instead of picking it up. When a write answers 409 `investigation_run_ended` with `details.amendable`, the answer starts with "The run is finished but takes additions until <time>. Use tellagen_amend_investigation."
- A coverage entry takes `reason` (`wrong_account`, `not_connected`, `auth_expired`, `error`, `no_source`), `retryable` and `detail`, sent only when the pickup lists `run_amendments_v1`; otherwise they are left out and `mcp_notice` says so.
- The guide and the server instructions say: a source you could not read goes in coverage with a reason, not in a gap finding; and a source that becomes readable in the same session is read and amended.

- `npx @tellagen/mcp-server kubernetes setup [--client claude-code|claude-desktop|codex|cursor] [--context NAME] [--service-account NAME [-n NAMESPACE] [--duration 8h]] [--yes] [--no-report]`: sets up a read-only Kubernetes server with one command. It writes `~/.config/tellagen/kubernetes-mcp.toml` (`toolsets = ["core"]`, `read_only = true`, `disable_destructive = true`, the Secret resource denied, and `kubeconfig` when you give a context or a service account), adds the `kubernetes-mcp-server` entry to your client (it asks first; `--yes` skips the question), runs the four `can-i` checks with the kubeconfig the server will use, and reports them to Tellagen so the tools table updates with no Recheck. With `--context` it writes a private copy of the kubeconfig that holds only that context. With `--service-account` it creates a token, writes a private kubeconfig for it (mode 600) and says how long the token lasts; run the command again to renew it. It prints no token and no path with a user name. Running it again changes nothing that is already set.
- The tool report sends `kubernetes_read_only_tools` (a boolean) when the client has a Kubernetes server: `true` when the server entry runs read-only (`read_only = true` in its `--config` TOML file, or a `--read-only` flag), `false` when it does not, and nothing when it cannot be known. The server reads only that one fact from the config files of the client, and only when the report says Kubernetes was found. The Recheck report of a diagnostic session (`tellagen_report_diagnostic_tools`) carries it on the kubernetes report in the same way. An older Tellagen that does not know the field gets the report without it.
- `doctor` recognises the Atlassian, Jira, Confluence and Notion servers (by name, command or address) as documentation, so `doctor --tool docs` finds them.

- The guide teaches the word limits of the result text (answer and headline 15, claim 20, evidence summary 60, action title 12 and summary 20, ruled out 30, coverage 20, unknowns 12, customer impact 15), the stock phrases to leave out, ids in `links` and never in a sentence, numbers with units, and "a figure shows the fact its step states". The completion tool reads the new warnings (`text_too_long`, `filler_phrase`, `raw_id_in_text`, `coverage_not_needed_without_reason`) with advice. When a dry run returns only advice about the text, the first call for a run shows it and completes nothing; the next call completes the run, changed or not.
- `result_summary.answer` and a `diff` or `checks` figure on a recommended action, sent only when the pickup lists `action_answer_v1`. A coverage entry in the state `not_needed` with its reason in `summary`, sent only when the pickup lists `coverage_not_needed_v1` (without it the entry is left out, never sent as `checked`). A compare row `limit` (the row then needs no `before`), in `tellagen_build_figure`, the result and the timeline blocks, sent only when the pickup lists `figure_limits_v1`. Without a capability the field is left out and `mcp_notice` says so.

- `result_summary.alert_verdict` on `tellagen_complete_investigation`: the verdict on the alert behind the incident (`real_problem`, `already_handled`, `false_alarm`, `not_sure`), its reason, onset, `would_change_mind` and a proof checklist. It is sent only when the pickup lists `alert_verdict_v1`; otherwise the field is left out and `mcp_notice` says so. The guide and the server instructions teach judging the alert first, the proof rules, and the four evidence rules (`cause_without_runtime_evidence`, `empty_result_link_dropped`, `step_names_fix_not_cause`, `false_alarm_without_rule`). The completion tool explains the `verdict_*` warnings.

### Changed

- For `docs`, the report tools and the pickup ask the model to put the name of the source it found in `detail` ("Confluence", "Notion", "repository folder"), with no address, path or user name.
- When storage and a filesystem alert must be tied together, the guide and the server instructions now say: map storage to device and mountpoint with the `node_filesystem_*` metrics and the documentation; if neither proves it, post a gap finding and return an inconclusive diagnosis.

### Removed

- The `local_host` source key. The report tools and the pickup no longer accept it, and the guide no longer asks for a host check.

### Fixed

- `listen` says why it could not prove the shell guard. When the guard saw no call, the refusal now shows the client's exit code and what it printed (on one line, cut to 300 characters, secrets masked), and a line that starts with "To fix it:". It names an expired or missing Claude Code sign-in (run `claude`, then `/login`), a refused `ANTHROPIC_API_KEY`, a usage limit, a model that is not available, a client that did not finish in 3 minutes, and a `disableAllHooks` or `allowManagedHooksOnly` setting that keeps the hook from running. Before, every such case said only that the client did not call the guard.

## 0.6.0 - 2026-11-15

### Added

- `tellagen_report_available_sources` (toolset `settings`): a client tells Tellagen which data sources it can reach (`grafana`, `kubernetes`, `github`, `docs`, `local_host`, each found or not found) with no `diag_` ID and no run, so the tools table in Settings updates for that client. It posts to `POST /api/v1/settings/agent/tool-report` and says so clearly when the Tellagen it talks to has no such route yet.
- The Kubernetes safety check. The client runs four `kubectl auth can-i` tests (create pods, delete pods, create `pods --subresource=exec`, get secrets) and reports them as checks with the ids `k8s_can_create_pods`, `k8s_can_delete_pods`, `k8s_can_exec` and `k8s_can_read_secrets` (`ok` when the answer is no, `failed` when it is yes). The protocol is in the guide and in the descriptions of `tellagen_report_available_sources` and `tellagen_report_diagnostic_tools`. It says what the identity could do, and a session that is not listened is never called read-only.
- The `doctor` command: `npx @tellagen/mcp-server doctor [--client claude-code|claude-desktop|codex|cursor] [--tool grafana|kubernetes|github|docs] [--fix] [--report]`. It reads the MCP config files of the clients on this computer, only when a person runs it, and never writes them. For each Grafana, Kubernetes, GitHub or documentation server it checks that the command can be started from the PATH that client uses (Claude Desktop and Cursor use a shorter PATH than a terminal), that the settings the tool needs are in the entry (names only) and, for Grafana, that `GRAFANA_URL` answers `/api/health` with no token. It prints one sentence for each problem. `--fix` prints a corrected entry and stops: only plain args (flags, package names) are printed, every other arg and every env value is hidden. `--report` posts names and statuses only (no path, value, argument or file text): each source goes with its `access_status` (`missing_tool`, `auth_missing` or `unreachable`) and one plain sentence. It cannot see a running session, so the model check is still the truth for a session.

- `tellagen_build_figure` builds a `log_lines` figure from the result of a Loki query. Send the streams (or a flat list of entries) with the query, datasource and range; the builder keeps at most 8 lines, the ones that show the event first, reads each level from a label, JSON, logfmt or a leading word, takes up to 6 fields from the line and its labels, counts `matched`, `scanned` and `lines_not_shown`, and removes colour codes and secrets from the text. `match` terms mark the lines that show the event, and `marks` mark a line of another tenant, company or request as `unrelated` with a note. A query with no result needs `scanned` and the range. It is built and sent only when Tellagen lists `log_lines_v1`; the timeline tools and the completion leave a `log_lines` figure out for an older Tellagen and say so. The figure guide and the skill teach it, and say that the text of an unrelated line is never the quote of a finding.
- The time window of a run. The server advertises `investigation_window_v1`, puts `request.context.window` at the top of the pickup answer as `mcp_window`, and uses the window as the default range of `tellagen_build_source_link` and of a `log_lines` figure (the answer says so). The guide teaches: search for the cause inside the window, use the baseline only for counts, and send `window_suggestion` `{from, to, reason}` with the result when the signal starts outside it.
- The server advertises `question_checks_v1`. `tellagen_post_finding` takes `checks` on a gap finding (one to three `{source, question}` yes or no checks); they are sent only when Tellagen lists `question_checks_v1`.

### Changed

- The vendored contract bundle moved to `2026-11-15.2`.

## 0.5.1 - 2026-11-13

### Added

- Tellagen now sends the Grafana and GitHub addresses of the workspace as `source_bases` in the pickup answer and in the context read of a run. The server remembers them with the run (also after a restart and with `tellagen_resume`), so a finding gets a Grafana Explore link with no `GRAFANA_URL` in the environment.
- `tellagen_probe_datasource` lists the addresses it knows for a Grafana datasource as `addresses[]`, each with its `source` (`pickup`, `GRAFANA_URL` or `datasource`), and marks the one it called with `used` and shows with `token_sent` whether the token went to it. The service account token is sent only to `GRAFANA_URL`; with only an address from Tellagen the probe calls `/api/health` with no token and says so. A `GRAFANA_URL` that is not an http or https address is reported as an error. An address from the pickup makes `GRAFANA_URL` optional in the check of required variables.

### Changed

- `tellagen_build_source_link` chooses the Grafana address in this order: the pickup `source_bases`, then `GRAFANA_URL`, then the `base_url` of the Tellagen datasource. `GRAFANA_URL` is now optional: it is used when Tellagen sends no Grafana address, or several and none is picked. With several Grafana addresses in the pickup, pass `connector` with the name of one; without it the next source decides. A GitHub link uses the GitHub address of the pickup when the repository belongs to it; `github_url` still wins.
- Only http and https addresses are used. Credentials, query and fragment are removed from an address, and a copyable command or a file path is never turned into a link.
- With a Tellagen that sends no `source_bases`, nothing changes: the order is `GRAFANA_URL`, then the datasource.
- The guide and the README describe the order and no longer ask for `GRAFANA_URL` as a setup step.
- In the registry file `server.json`, `TELLAGEN_API_KEY` and `TELLAGEN_API_URL` are no longer marked as required. Signing in with the browser is the normal way, and the key and the address are optional (they win over a sign-in when set).

## 0.5.0 - 2026-11-12

### Added

- The server starts with no `TELLAGEN_API_KEY` or `TELLAGEN_API_URL` and lists its tools. Each tool call then answers with the setup steps. With a key, the server asks Tellagen once at the start whether the key works. A wrong, revoked or expired key and a paused seat give a clear message with the fix on every tool call.
- The client name and version come from the MCP handshake and go to Tellagen at pickup and as request headers on every call, with the server version, the computer name and a session ID. `tellagen_pick_up_investigation` takes `model` (the model's own name) and `available_sources` (the data sources the client can reach).
- The server remembers the active run in `~/.tellagen/state/<workspace>.json` (owner-only, no secret). The run ID is optional on the run tools. `tellagen_resume` continues a run after a restart of the client and lists what is already posted. A second session on the same computer asks before it joins a run.
- Toolsets: `diagnosis`, `incidents`, `timeline`, `postmortem` and `settings`. `diagnosis,incidents` is the default; choose with `--toolsets` or `TELLAGEN_TOOLSETS`, or `all`. `tellagen_enable_toolset` turns a set on in a running session. Tools are listed in a fixed order, and every tool has read-only, destructive and idempotent annotations.
- `tellagen_next_investigation` finds the run that waits for a client, and the `diagnose` prompt starts a diagnosis with no run ID. With several waiting runs the person chooses.
- A heartbeat every 30 seconds while a run is active, when Tellagen lists `client_heartbeat_v1`. If another client holds a run, the pickup answers with a question for the person, and `takeover: true` is sent only after a yes.
- Notes from a responder come first in the tool result. When a run was cancelled, has ended or was taken over, the tool result says so and the remembered run is removed.
- Every attempt of a Tellagen call has a time limit of 30 seconds (120 seconds for a finding with screenshots), and a call with its repeats ends after 60 seconds (150 seconds). Calls that are safe to repeat are repeated up to 3 times on a network error and on HTTP 429, 502, 503 and 504, and respect `Retry-After`. A finding carries an `Idempotency-Key`. Base64 screenshots are measured before they are sent.
- Guide resources: findings, completion, runbook checks, other MCP servers, postmortem and tool check. The pickup answer names the ones that apply to the run.
- Continuous integration on pull requests and on `master`, and a release workflow for a `v*` tag.
- Sign in with the browser: the tool `tellagen_sign_in` and the commands `npx @tellagen/mcp-server login`, `logout` and `status`. The server shows a short code, opens the browser and stores the key in the system keychain (macOS Keychain, Secret Service on Linux, Windows Credential Manager). Where a computer has no keychain, the key goes to a file that only the owner can read, and the person is told so. `TELLAGEN_API_KEY` and `TELLAGEN_API_URL` still work and win over a stored sign-in. `logout` removes the key from the computer only; to sign the client out on the server, use Sign out under Connected clients in Settings > Local diagnosis in Tellagen. A key that expires in under 7 days adds one line to tool answers. No tool answer, log line or error holds the key or the device code.
- `npx @tellagen/mcp-server listen` takes the diagnosis runs that wait in Tellagen for this person and runs each with the person's own Claude Code, with no window. It supports Claude Code only (Codex cannot be held to a read-only tool list). It runs one run at a time by default, starts only runs that the person asked for, and uses only read tools: the Tellagen diagnosis tools, the read tools of Grafana and GitHub, and one parser for read-only `kubectl` and `gh` commands: default deny at every level, a fixed list of verbs and of flags for each verb, no shell syntax, no credential resource in any spelling. The client runs that same parser in a hook before every shell call, with no allow rule for the shell, so a broken hook means no shell call; the listener proves at its start, once for each client version, that the client calls the hook and obeys its refusal (a canary command that must not run). Where it cannot run the canary (Windows) it does not start the client. When a client cannot be started the listener tells Tellagen with a coded reason. It refuses to start when the person's own Claude Code settings allow more. It never uses a mode that skips permission prompts, and each run has a time limit that holds even if the listener is killed. `listen --status` shows the current run and the last five, and each run writes a log file. Settings are in `~/.tellagen/listen.json`.
- `npx @tellagen/mcp-server trace-hook` records a tool call of a client hook (Grafana and GitHub reads, `kubectl` and `gh` commands) as a step of the open run. It sends the tool, the query or command with tokens and passwords masked, the duration, the size of the result and the first 300 characters of it, never the whole result. It never blocks the tool call: it stops after two seconds and always exits with 0. The server names the recorded step in its next tool answer, and `tellagen_post_trace_step` takes that `step_id` (or `recorded:latest`) to add the outcome and the cause.
- `tellagen_complete_investigation` asks Tellagen for a dry run first, when Tellagen can answer one. If something is missing, the answer is `completed: false` with every repair at once (the field, what is missing and one example), and nothing changes. A trace step needs no guidance: Tellagen records the model's own judgment, with the step title as the reason. The server advertises `guidance_default_v1` and `strict_fields_v1`: Tellagen then names the field of a wrong type and refuses a field it does not know, and the server shows the field paths to the model. Set `TELLAGEN_STRICT_FIELDS=0` to turn strict fields off.
- A lead from a past incident: the server advertises `cause_lead_v1`. When Tellagen sends `suspected_cause_hints`, the server cleans their texts, marks them as untrusted data and adds the rules: test the lead with one check first, never post its cause as a finding or a proposed root cause without evidence from this incident.
- The server advertises `responder_notes_v1` at pickup, so Tellagen can tell a responder that this client shows their note to the model. Notes reach the model on every answer that carries them: a trace step, a check attempt, a cause, a finding and the heartbeat.
- `contracts/mcp-protocol.json` lists what the server sends and relies on, and a test compares it with the contract bundle. `npm run contracts:update` raises the pinned bundle.

### Changed

- The server instructions are short (under 600 words, down from about 1,500). The detail moved to the guide resources.
- By default the server lists 32 tools instead of 46. Set `TELLAGEN_TOOLSETS=all` to list every tool.
- `tellagen_sign_in` is always listed, so a default session lists 32 tools and `all` lists 50.
- An unknown toolset name does not stop the server: the default sets are used and the first tool answer says so.
- The vendored contract bundle moved to `2026-11-12.4`.

### Deprecated

- `TELLAGEN_MCP_CLIENT`. It is read for one more release, only when a client sends no name in the handshake, and for a Tellagen workspace that accepts only `codex` or `claude`.

## 0.4.3 - 2026-11-07

### Added

- A diff figure sends every changed line with its replacement. It uses unchanged lines and line numbers only when Tellagen lists `diff_lines_v1`.
- A stats figure takes a title and up to eight items, and a run history takes a count of runs not shown, when Tellagen lists `figure_extras_v1`.
- Guidance and local notices ask for a headline of 15 words or fewer and for a blocking question that is written as a question.
- Registry metadata: the registry name, repository, home page, issue tracker, keywords, `LICENSE` and `SECURITY.md`.

### Changed

- Every tool name and description was reviewed, and the README lists the tools in groups.
- The vendored contract bundle moved to `2026-11-07.2`.

## 0.4.2 - 2026-11-07

### Fixed

- A finding accepts the fact key of a trace step that has no other identifier, with a notice.
- The guide puts the Grafana address condition before the source link rule, names every `mitigation_state` value, and says what to do with coverage advice in legacy mode.

## 0.4.1 - 2026-11-05

### Fixed

- `tellagen_post_timeline_event` offers only the fields that Tellagen accepts from an API key, and `body` is required.
- The guide and the server instructions give a five-step check before completion, so agents post figures, causes and a timeline event. Tool errors say what to send instead.

## 0.4.0 - 2026-11-05

### Added

- The diagnosis structure: causal paths, ruled out, coverage and unknowns in the result, `outcome` and `cause_key` on trace steps, live causes with `tellagen_update_cause`, and source links with `tellagen_build_source_link`.
- `tellagen_build_figure` with the figure types stats, compare, trend, table, checks, changes, range overlap, histogram, run history and diff.
- Change refs for a regression or a CI failure, and the `ci_run`, `deployment` and `release` link kinds.
- `tellagen_get_context_attachment` reads one run screenshot per call. `tellagen_start_investigation` accepts `corrects_run_id` and `question_finding_id`.
