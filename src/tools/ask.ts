import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { TellagenClient } from "../client.js";
import { formatError, TellagenAPIError } from "../errors.js";
import { ANSWER_TIMEOUT_MS, ANSWERS_PATH, QUESTION_MAX_BYTES, requestAdvice, shapeAnswer } from "../answer-turn.js";

function answer(payload: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    ...(isError ? { isError: true as const } : {}),
  };
}

/** The error of the call itself (a refusal or a failure), with what to do about it when Tellagen's code says. */
function requestFailed(err: unknown) {
  const text = formatError(err);
  if (!(err instanceof TellagenAPIError)) return answer(JSON.parse(text) as Record<string, unknown>, true);
  const next = requestAdvice(err.status, err.code);
  // The route is not there: an older Tellagen answers a plain 404 whose words say nothing to a person.
  if (err.status === 404 || err.status === 405) {
    return answer(
      { error: true, status: err.status, code: "questions_unavailable", message: "This Tellagen workspace cannot answer questions yet: it needs an update.", next },
      true,
    );
  }
  return answer({ ...(JSON.parse(text) as Record<string, unknown>), ...(next ? { next } : {}) }, true);
}

export function registerAskTools(server: McpServer, client: TellagenClient): void {
  server.registerTool(
    "tellagen_ask",
    {
      description:
        "Ask Tellagen one question in plain words about the incidents and the connected tools of the workspace, such as \"How many SEV1 incidents this month?\" or \"Which pull requests were deployed this week?\". Tellagen counts everything itself and answers with one sentence, the facts behind it, what was read and how it was counted. Use it for counts and lists, not to investigate one incident. It sees counts and records only, never customer names or revenue. A group with no_data true has no number: say there is no data for it and never write 0. When the question is unclear the answer is a question with choices: ask the person, then call this tool again with the whole question and the missing part. It changes no incident and keeps no conversation, but each question uses AI credits of the workspace and a person may ask 20 an hour, so ask once and never repeat a question. It needs a personal key (tellagen_sign_in makes one) and a workspace that has answers to questions turned on.",
      inputSchema: {
        question: z
          .string()
          .trim()
          .min(1)
          .max(QUESTION_MAX_BYTES)
          .refine((text) => Buffer.byteLength(text, "utf8") <= QUESTION_MAX_BYTES && !text.includes("\u0000"), {
            message: `Write one question of at most ${QUESTION_MAX_BYTES} bytes, in plain words.`,
          })
          .describe("One question in plain words, with its time window and scope, for example: How many SEV1 incidents were declared this month?"),
      },
    },
    async ({ question }) => {
      try {
        // A second answer spends more credits and a repeat after a timeout can meet the first one still running,
        // so this call is never repeated by the client. It may take up to a minute.
        const turn = await client.post<unknown>(
          ANSWERS_PATH,
          { question },
          { timeoutMs: ANSWER_TIMEOUT_MS, safeToRepeat: false },
        );
        const shaped = shapeAnswer(turn);
        return answer(shaped.body, shaped.isError);
      } catch (err) {
        return requestFailed(err);
      }
    },
  );
}
