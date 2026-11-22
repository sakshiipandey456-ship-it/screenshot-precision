import { GatewayError, generateResponse } from "@lovable.dev/ai-gateway";

export const ADVISOR_MODEL = "openai/gpt-6.1-sol";

export class AiUnavailableError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

export type AiMessage =
  | { role: "user" | "assistant"; content: string }
  | {
      role: "user";
      content: (
        | { type: "input_text"; text: string }
        | { type: "input_image"; image_url: string; detail: "auto" }
      )[];
    };

/** Maps gateway failures to short messages that are safe to show to users. */
function toUnavailable(err: unknown): AiUnavailableError {
  if (err instanceof AiUnavailableError) return err;
  if (err instanceof GatewayError) {
    console.error("AI gateway error", err.code, err.httpStatus, err.ids);
    switch (err.code) {
      case "payment_required":
        return new AiUnavailableError(
          "AI credits have run out for this app. The built-in analysis is shown instead.",
          402,
        );
      case "rate_limited":
        return new AiUnavailableError(
          "Compass AI is busy right now. Please try again in a minute.",
          429,
        );
      case "permission_denied":
        return new AiUnavailableError("AI access is currently blocked for this app.", 403);
      case "configuration_error":
      case "authentication_error":
        return new AiUnavailableError("AI is not configured for this app yet.", 401);
      default:
        return new AiUnavailableError(
          "The AI service is temporarily unavailable.",
          err.httpStatus ?? 500,
        );
    }
  }
  console.error("AI call failed", err);
  return new AiUnavailableError("The AI service is temporarily unavailable.", 500);
}

/** Collects the assistant's text from a Responses result. */
function outputText(res: unknown): string {
  const output =
    (res as { output?: { type?: string; content?: { type?: string; text?: string }[] }[] })
      .output ?? [];
  return output
    .filter((o) => o.type === "message")
    .flatMap((o) => o.content ?? [])
    .filter((c) => c.type === "output_text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("")
    .trim();
}

/**
 * Fallback for hosts that don't provide Lovable's LOVABLE_API_KEY (e.g. Netlify): when only OPENAI_API_KEY is set,
 * call OpenAI's Responses API directly. Lovable's gateway stays the default whenever its key is present.
 * Set OPENAI_MODEL to change the model (default gpt-4o-mini).
 */
function directOpenAiKey(): string | undefined {
  if (typeof process === "undefined" || !process.env) return undefined;
  if (process.env["LOVABLE_API_KEY"]?.trim()) return undefined;
  return process.env["OPENAI_API_KEY"]?.trim() || undefined;
}

async function callOpenAi(apiKey: string, body: Record<string, unknown>): Promise<unknown> {
  const model = process.env["OPENAI_MODEL"]?.trim() || "gpt-4o-mini";
  let res: Response;
  try {
    res = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, store: false, ...body }),
      signal: AbortSignal.timeout(45_000),
    });
  } catch (err) {
    console.error("OpenAI request failed", err instanceof Error ? err.name : "unknown");
    throw new AiUnavailableError("The AI service is temporarily unavailable.", 503);
  }
  if (!res.ok) {
    const detail = await res.json().catch(() => null);
    console.error(
      "OpenAI error",
      res.status,
      (detail as { error?: { code?: string } } | null)?.error?.code,
    );
    if (res.status === 401 || res.status === 403)
      throw new AiUnavailableError("The OpenAI API key is invalid or not allowed.", 401);
    if (res.status === 429) {
      const code = (detail as { error?: { code?: string } } | null)?.error?.code;
      throw code === "insufficient_quota"
        ? new AiUnavailableError(
            "The OpenAI account has no credit left. The built-in analysis is shown instead.",
            402,
          )
        : new AiUnavailableError(
            "Compass AI is busy right now. Please try again in a minute.",
            429,
          );
    }
    throw new AiUnavailableError("The AI service is temporarily unavailable.", 502);
  }
  return res.json();
}

export async function generateTextStreamed(
  instructions: string,
  messages: AiMessage[],
): Promise<string> {
  try {
    const openAiKey = directOpenAiKey();
    const res = openAiKey
      ? await callOpenAi(openAiKey, { instructions, input: messages })
      : await generateResponse({
          model: ADVISOR_MODEL,
          instructions,
          input: messages,
          reasoning: { effort: "low" },
        });
    const text = outputText(res);
    if (!text) throw new AiUnavailableError("Compass AI returned an empty answer.", 502);
    return text;
  } catch (err) {
    throw toUnavailable(err);
  }
}

/** Strict-JSON answer parsed into T. */
export async function generateObjectStreamed<T>(
  instructions: string,
  messages: AiMessage[],
  schema: Record<string, unknown>,
): Promise<T> {
  try {
    const format = { type: "json_schema", name: "result", strict: true, schema } as const;
    const openAiKey = directOpenAiKey();
    const res = openAiKey
      ? await callOpenAi(openAiKey, { instructions, input: messages, text: { format } })
      : await generateResponse({
          model: ADVISOR_MODEL,
          instructions,
          input: messages,
          reasoning: { effort: "low" },
          text: { format },
        });
    const text = outputText(res);
    if (!text) throw new AiUnavailableError("Compass AI returned an empty answer.", 502);
    return JSON.parse(text) as T;
  } catch (err) {
    throw toUnavailable(err);
  }
}
