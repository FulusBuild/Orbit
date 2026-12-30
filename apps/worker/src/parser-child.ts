import { readFile } from "node:fs/promises";
import mammoth from "mammoth";
import { PDFParse } from "pdf-parse";

const MAX_PARSED_CHARACTERS = 50_000;
const MAX_PDF_PAGES = 100;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map(collectText).filter(Boolean).join("\n");
  }
  if (!isRecord(value)) return "";
  if (typeof value.text === "string") return value.text;
  if (Array.isArray(value.parts)) return collectText(value.parts);
  if (typeof value.content === "string") return value.content;
  if (Array.isArray(value.content)) return collectText(value.content);
  if (isRecord(value.content)) return collectText(value.content);
  return "";
}

function messageRecords(root: unknown): JsonRecord[] {
  const results: JsonRecord[] = [];
  const addMessages = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isRecord(item)) results.push(item);
      }
    }
  };

  const addConversation = (value: unknown) => {
    if (!isRecord(value)) return;
    const looksLikeMessage = (
      (typeof value.role === "string" || typeof value.sender === "string" || isRecord(value.author)) &&
      ("content" in value || "text" in value)
    );
    if (looksLikeMessage) results.push(value);
    addMessages(value.messages);
    addMessages(value.chat_messages);
    if (isRecord(value.mapping)) {
      for (const node of Object.values(value.mapping)) {
        if (isRecord(node) && isRecord(node.message)) results.push(node.message);
      }
    }
    if (Array.isArray(value.conversations)) {
      for (const conversation of value.conversations) addConversation(conversation);
    }
  };

  if (Array.isArray(root)) {
    for (const item of root) addConversation(item);
  } else {
    addConversation(root);
  }
  return results;
}
function extractConversationJson(value: unknown): string {
  const output: string[] = [];
  for (const message of messageRecords(value)) {
    const author = isRecord(message.author) ? message.author : {};
    const roleValue = typeof message.role === "string"
      ? message.role
      : typeof author.role === "string"
        ? author.role
        : typeof message.sender === "string"
          ? message.sender
          : "";
    const role = roleValue.toLowerCase();
    if (role !== "user" && role !== "assistant" && role !== "human") continue;

    const body = collectText(message.content ?? message.text);
    if (body.trim()) output.push("[" + (role === "human" ? "user" : role) + "]\n" + body.trim());
  }
  if (!output.some((item) => item.startsWith("[user]"))) {
    throw new Error("JSON_NOT_RECOGNISED_AS_CONVERSATION");
  }
  return output.join("\n\n");
}

async function parseDocument(filePath: string, extension: string): Promise<{ text: string; pageCount?: number }> {
  const buffer = await readFile(filePath);
  let text: string;
  let pageCount: number | undefined;

  switch (extension) {
    case "txt":
    case "md": {
      text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
      break;
    }
    case "json": {
      const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
      text = extractConversationJson(value);
      break;
    }
    case "docx": {
      const result = await mammoth.extractRawText({ buffer });
      text = result.value;
      break;
    }
    case "pdf": {
      const parser = new PDFParse({ data: new Uint8Array(buffer) });
      try {
        const info = await parser.getInfo();
        pageCount = info.total;
        if (pageCount < 1 || pageCount > MAX_PDF_PAGES) {
          throw new Error("PDF_PAGE_LIMIT_EXCEEDED");
        }
        const result = await parser.getText();
        text = result.text.replace(/\n-- \d+ of \d+ --\s*/gu, "\n");
      } finally {
        await parser.destroy();
      }
      break;
    }
    default:
      throw new Error("UNSUPPORTED_FILE_TYPE");
  }

  text = text.replace(/\u0000/gu, "").trim();
  if (!text) throw new Error("NO_TEXT_EXTRACTED");
  if (text.length > MAX_PARSED_CHARACTERS) throw new Error("PARSED_TEXT_LIMIT_EXCEEDED");
  return { text, pageCount };
}

async function main(): Promise<void> {
  const [filePath, extension] = process.argv.slice(2);
  if (!filePath || !["txt", "md", "json", "docx", "pdf"].includes(extension ?? "")) {
    throw new Error("INVALID_PARSER_ARGUMENTS");
  }
  const result = await parseDocument(filePath, extension);
  process.stdout.write(JSON.stringify(result));
}

main().catch((error: unknown) => {
  const code = error instanceof Error && /^[A-Z0-9_]+$/u.test(error.message)
    ? error.message
    : "DOCUMENT_PARSE_FAILED";
  process.stderr.write(code + "\n");
  process.exitCode = 1;
});
