import { z } from "zod";

const SUPPORTED_EXTENSIONS = new Set(["txt", "md", "json", "docx", "pdf"]);
const MAX_FILE_BYTES = 10 * 1024 * 1024;

export const parserOutputSchema = (maxCharacters: number) => z.object({
  text: z.string().trim().min(1).max(maxCharacters),
  pageCount: z.number().int().positive().max(100).optional(),
}).strict();

export type ParserSandboxOptions = {
  url: string;
  authToken: string;
  timeoutMs: number;
  maxCharacters: number;
  signal?: AbortSignal;
};

export async function parseFileThroughSandbox(
  buffer: Buffer,
  extension: string,
  options: ParserSandboxOptions,
): Promise<{ text: string; pageCount?: number }> {
  if (buffer.byteLength > MAX_FILE_BYTES) throw new Error("SOURCE_FILE_TOO_LARGE");
  if (!SUPPORTED_EXTENSIONS.has(extension)) throw new Error("UNSUPPORTED_FILE_TYPE");
  if (options.authToken.length < 32) throw new Error("PARSER_SANDBOX_CONFIGURATION_INVALID");

  if (options.signal?.aborted) throw new Error("DOCUMENT_PARSE_CANCELLED");

  const controller = new AbortController();
  let timedOut = false;
  const abortFromCaller = () => controller.abort();
  options.signal?.addEventListener("abort", abortFromCaller, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs);

  let response: Response;
  try {
    response = await fetch(new URL("/v1/parse", options.url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.authToken}`,
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
      body: JSON.stringify({ extension, fileBase64: buffer.toString("base64") }),
      signal: controller.signal,
      redirect: "error",
    });
  } catch (error) {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abortFromCaller);
    if (options.signal?.aborted) throw new Error("DOCUMENT_PARSE_CANCELLED");
    if (timedOut || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))) {
      throw new Error("DOCUMENT_PARSE_TIMEOUT");
    }
    throw new Error("PARSER_SANDBOX_UNAVAILABLE");
  }

  let responseText: string;
  try {
    responseText = await response.text();
  } catch {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abortFromCaller);
    if (options.signal?.aborted) throw new Error("DOCUMENT_PARSE_CANCELLED");
    if (timedOut) throw new Error("DOCUMENT_PARSE_TIMEOUT");
    throw new Error("PARSER_SANDBOX_INVALID_RESPONSE");
  }
  if (responseText.length > options.maxCharacters * 4 + 2_048) {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abortFromCaller);
    throw new Error("PARSER_SANDBOX_INVALID_RESPONSE");
  }

  if (!response.ok) {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abortFromCaller);
    switch (response.status) {
      case 401:
      case 403:
        throw new Error("PARSER_SANDBOX_UNAUTHORIZED");
      case 413:
        throw new Error("SOURCE_FILE_TOO_LARGE");
      case 415:
        throw new Error("UNSUPPORTED_FILE_TYPE");
      case 429:
        throw new Error("PARSER_SANDBOX_BUSY");
      case 422: {
        let safeCode = "DOCUMENT_PARSE_FAILED";
        try {
          const payload = JSON.parse(responseText) as { error?: unknown };
          if (typeof payload.error === "string" && /^[A-Z][A-Z0-9_]{0,79}$/u.test(payload.error)) {
            safeCode = payload.error;
          }
        } catch {
          // Never expose an unstructured parser response.
        }
        throw new Error(safeCode);
      }
      default:
        throw new Error("PARSER_SANDBOX_UNAVAILABLE");
    }
  }

  let payload: unknown;
  try {
    payload = JSON.parse(responseText);
  } catch {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abortFromCaller);
    throw new Error("PARSER_SANDBOX_INVALID_RESPONSE");
  }
  const parsed = parserOutputSchema(options.maxCharacters).safeParse(payload);
  if (!parsed.success) {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abortFromCaller);
    throw new Error("PARSER_SANDBOX_INVALID_RESPONSE");
  }
  clearTimeout(timer);
  options.signal?.removeEventListener("abort", abortFromCaller);
  if (options.signal?.aborted) throw new Error("DOCUMENT_PARSE_CANCELLED");
  return parsed.data;
}
