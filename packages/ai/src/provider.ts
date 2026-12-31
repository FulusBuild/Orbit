import { z } from "zod";
import { ORBIT_EXTRACTION_PROMPT } from "./prompt.js";

const candidateSchema = z.object({
  content: z.string().trim().min(8).max(1200),
  category: z.enum([
    "Personal", "Preferences", "Goals", "Knowledge", "Decisions", "Projects", "Relationships",
  ]),
  origin: z.enum(["stated", "inferred"]),
  confidence: z.number().min(0).max(1),
  source_passage_ids: z.array(z.string().uuid()).min(1).max(5),
}).strict();

const responseSchema = z.object({
  candidates: z.array(candidateSchema).max(30),
}).strict();

export type SourcePassageInput = { id: string; text: string };
export type MemoryCandidate = z.infer<typeof candidateSchema>;
export type ExtractionResult = {
  candidates: MemoryCandidate[];
  usage: { inputTokens: number; outputTokens: number };
  provider: "openai_compatible";
  model: string;
};
export type ExtractorConfig = {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  maxOutputTokens?: number;
  maxInputCharacters?: number;
  production?: boolean;
};

export type ExtractionOptions = { signal?: AbortSignal };

export class ExtractionError extends Error {
  constructor(
    readonly code: "not_configured" | "invalid_config" | "input_too_large" | "timeout" | "cancelled" | "rate_limited" | "provider_error" | "invalid_response",
  ) {
    super(code);
    this.name = "ExtractionError";
  }
}

/**
 * Adapter for hosted endpoints implementing the common OpenAI Chat Completions
 * JSON-object contract. The ORBIT domain remains independent of any vendor.
 */
export function createOpenAICompatibleExtractor(
  config: ExtractorConfig,
  fetchImplementation: typeof fetch = fetch,
) {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const timeoutMs = config.timeoutMs ?? 45_000;
  const maxOutputTokens = config.maxOutputTokens ?? 2_000;
  const maxInputCharacters = config.maxInputCharacters ?? 24_000;

  if (!config.apiKey.trim() || !config.model.trim()) throw new ExtractionError("not_configured");
  if (config.production && baseUrl.protocol !== "https:") throw new ExtractionError("invalid_config");
  if (!config.production && baseUrl.protocol !== "https:" && baseUrl.hostname !== "localhost" && baseUrl.hostname !== "127.0.0.1") {
    throw new ExtractionError("invalid_config");
  }
  if (timeoutMs < 1_000 || timeoutMs > 120_000 || maxOutputTokens < 128 || maxOutputTokens > 8_000) {
    throw new ExtractionError("invalid_config");
  }

  return {
    async extract(passages: SourcePassageInput[], options: ExtractionOptions = {}): Promise<ExtractionResult> {
      if (options.signal?.aborted) throw new ExtractionError("cancelled");
      if (passages.length === 0 || passages.length > 12) throw new ExtractionError("input_too_large");

      const totalCharacters = passages.reduce((total, passage) => total + passage.text.length, 0);
      if (
        totalCharacters > maxInputCharacters ||
        passages.some((passage) => passage.text.length > 5_000 || !z.string().uuid().safeParse(passage.id).success)
      ) {
        throw new ExtractionError("input_too_large");
      }

      const allowedIds = new Set(passages.map((passage) => passage.id));
      if (allowedIds.size !== passages.length) throw new ExtractionError("invalid_response");

      const controller = new AbortController();
      const abortFromCaller = () => controller.abort();
      if (options.signal?.aborted) controller.abort();
      else options.signal?.addEventListener("abort", abortFromCaller, { once: true });
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImplementation(new URL("chat/completions", baseUrl), {
          method: "POST",
          headers: {
            authorization: `Bearer ${config.apiKey}`,
            "content-type": "application/json",
          },
          signal: controller.signal,
          body: JSON.stringify({
            model: config.model,
            temperature: 0,
            max_tokens: maxOutputTokens,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: ORBIT_EXTRACTION_PROMPT },
              {
                role: "user",
                content: JSON.stringify({
                  task: "Extract candidate memories from these source passages.",
                  source_passages: passages.map((passage) => ({
                    source_passage_id: passage.id,
                    text: passage.text,
                  })),
                  response_shape: {
                    candidates: [{
                      content: "concise memory statement",
                      category: "one allowed category",
                      origin: "stated or inferred",
                      confidence: "number from 0 to 1",
                      source_passage_ids: ["exact supplied UUID"],
                    }],
                  },
                }),
              },
            ],
          }),
        });

        if (response.status === 429) throw new ExtractionError("rate_limited");
        if (!response.ok) throw new ExtractionError("provider_error");

        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          if (controller.signal.aborted) throw new ExtractionError("timeout");
          throw new ExtractionError("invalid_response");
        }

        const completion = z.object({
          choices: z.array(z.object({
            message: z.object({ content: z.string() }),
            finish_reason: z.string().nullable().optional(),
          })).min(1),
          usage: z.object({
            prompt_tokens: z.number().int().nonnegative(),
            completion_tokens: z.number().int().nonnegative(),
          }),
        }).safeParse(payload);

        if (!completion.success) throw new ExtractionError("invalid_response");
        const choice = completion.data.choices[0];
        if (!choice.message.content || choice.finish_reason === "length") {
          throw new ExtractionError("invalid_response");
        }

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(choice.message.content);
        } catch {
          throw new ExtractionError("invalid_response");
        }

        const validated = responseSchema.safeParse(parsedJson);
        if (!validated.success) throw new ExtractionError("invalid_response");

        for (const candidate of validated.data.candidates) {
          if (candidate.source_passage_ids.some((id) => !allowedIds.has(id))) {
            throw new ExtractionError("invalid_response");
          }
        }

        return {
          candidates: validated.data.candidates,
          usage: {
            inputTokens: completion.data.usage.prompt_tokens,
            outputTokens: completion.data.usage.completion_tokens,
          },
          provider: "openai_compatible",
          model: config.model,
        };
      } catch (error) {
        if (options.signal?.aborted) throw new ExtractionError("cancelled");
        if (controller.signal.aborted) throw new ExtractionError("timeout");
        if (error instanceof ExtractionError) throw error;
        throw new ExtractionError("provider_error");
      } finally {
        clearTimeout(timeout);
        options.signal?.removeEventListener("abort", abortFromCaller);
      }
    },
  };
}

function normalizeBaseUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value.endsWith("/") ? value : `${value}/`);
  } catch {
    throw new ExtractionError("invalid_config");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ExtractionError("invalid_config");
  }
  return url;
}
