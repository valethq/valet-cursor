import type { SDKCustomTool, SDKCustomToolResult } from "@cursor/sdk";
import type { AgentInteractionRequest, AgentInteractionResponse } from "@valethq/sdk";

/** The builtin share a name with, so cursor's own askQuestion never reaches the model alongside it. */
export const ASK_QUESTION = "askQuestion";

const description = `Ask the user one or more questions when you need their input to proceed: a choice between approaches, a missing requirement, or a decision you cannot make yourself. Each question may carry up to four short options; the user can also answer with free text. Do not use it for information the workspace or the conversation already answers.`;

const inputSchema = {
  type: "object",
  required: ["questions"],
  properties: {
    questions: {
      type: "array",
      minItems: 1,
      maxItems: 4,
      items: {
        type: "object",
        required: ["question"],
        properties: {
          question: { type: "string", description: "The question to ask, in full." },
          options: {
            type: "array",
            items: { type: "string" },
            description: "Short answers the user can pick from. Omit for a free-text question.",
          },
        },
      },
    },
  },
} as Record<string, unknown>;

interface Parsed {
  question: string;
  options: string[];
}

/** The questions in an askQuestion call, or undefined when the arguments carry none. */
export function questionsOf(args: unknown): Parsed[] | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const raw = (args as Record<string, unknown>).questions;
  if (!Array.isArray(raw)) return undefined;
  const out: Parsed[] = [];
  for (const q of raw) {
    if (typeof q !== "object" || q === null) continue;
    const question = (q as Record<string, unknown>).question;
    if (typeof question !== "string" || question === "") continue;
    const rawOptions = (q as Record<string, unknown>).options;
    const options = Array.isArray(rawOptions)
      ? rawOptions.filter((o): o is string => typeof o === "string")
      : [];
    out.push({ question, options });
  }
  return out.length > 0 ? out : undefined;
}

/** The text one interaction response answers with; undefined when the question went unanswered. */
export function answerOf(response: AgentInteractionResponse): string | undefined {
  if (response.type === "text") return response.text;
  if (response.type === "values") return JSON.stringify(response.values);
  return response.optionId === "deny" ? undefined : response.optionId;
}

const text = (t: string, isError = false): SDKCustomToolResult => ({
  content: [{ type: "text", text: t }],
  ...(isError && { isError: true }),
});

/** valet's own askQuestion: the builtin rejects interactive questions in local SDK runs, so this one takes its place. */
export function askQuestionTool(
  interact: (request: AgentInteractionRequest) => Promise<AgentInteractionResponse>,
): SDKCustomTool {
  return {
    description,
    inputSchema: inputSchema as never,
    execute: async (args, context) => {
      const questions = questionsOf(args);
      if (questions === undefined) return text("askQuestion needs a non-empty questions array", true);
      const pending = questions.map((q) => ({
        q,
        response: interact({
          kind: "question",
          title: q.question,
          summary: q.question,
          ...(context.toolCallId !== undefined && { callId: context.toolCallId }),
          detail: q,
          ...(q.options.length > 0 && {
            options: q.options.map((label) => ({ id: label, label, tone: "neutral" as const })),
          }),
        }),
      }));
      const answers: Record<string, string> = {};
      for (const { q, response } of pending) {
        const answer = answerOf(await response);
        if (answer !== undefined) answers[q.question] = answer;
      }
      if (Object.keys(answers).length === 0)
        return text("The user did not answer; decide yourself and note the assumption.", true);
      return text(JSON.stringify({ answers }));
    },
  };
}
