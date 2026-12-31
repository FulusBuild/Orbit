import { readFile } from "node:fs/promises";
import mammoth from "mammoth";
import { CanvasFactory } from "pdf-parse/worker";
import { PDFParse } from "pdf-parse";

const MAX_PARSED_CHARACTERS = 50_000;
const MAX_DOCX_UNCOMPRESSED_BYTES = 25 * 1024 * 1024;
const MAX_DOCX_ENTRIES = 4_096;

function validateDocxArchive(buffer: Buffer): void {
  if (buffer.length < 22) throw new Error("DOCX_INVALID_CONTAINER");

  const searchStart = Math.max(0, buffer.length - 65_557);
  let endRecord = -1;
  for (let offset = buffer.length - 22; offset >= searchStart; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      endRecord = offset;
      break;
    }
  }
  if (endRecord < 0) throw new Error("DOCX_INVALID_CONTAINER");

  const diskNumber = buffer.readUInt16LE(endRecord + 4);
  const centralDisk = buffer.readUInt16LE(endRecord + 6);
  const entriesOnDisk = buffer.readUInt16LE(endRecord + 8);
  const entryCount = buffer.readUInt16LE(endRecord + 10);
  const centralSize = buffer.readUInt32LE(endRecord + 12);
  const centralOffset = buffer.readUInt32LE(endRecord + 16);
  const commentLength = buffer.readUInt16LE(endRecord + 20);

  if (
    diskNumber !== 0 ||
    centralDisk !== 0 ||
    entriesOnDisk !== entryCount ||
    entryCount < 1 ||
    entryCount > MAX_DOCX_ENTRIES ||
    centralSize === 0xffffffff ||
    centralOffset === 0xffffffff ||
    endRecord + 22 + commentLength > buffer.length ||
    centralOffset + centralSize > endRecord
  ) {
    throw new Error("DOCX_INVALID_CONTAINER");
  }

  let cursor = centralOffset;
  let uncompressedTotal = 0;
  let hasContentTypes = false;
  let hasDocumentXml = false;

  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > centralOffset + centralSize || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("DOCX_INVALID_CONTAINER");
    }

    const flags = buffer.readUInt16LE(cursor + 8);
    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const fileNameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const entryCommentLength = buffer.readUInt16LE(cursor + 32);
    const next = cursor + 46 + fileNameLength + extraLength + entryCommentLength;

    if (
      next > centralOffset + centralSize ||
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      (flags & 0x0001) !== 0 ||
      (compressionMethod !== 0 && compressionMethod !== 8)
    ) {
      throw new Error("DOCX_INVALID_CONTAINER");
    }

    const fileName = buffer.toString("utf8", cursor + 46, cursor + 46 + fileNameLength);
    const normalizedName = fileName.replaceAll("\\", "/");
    if (normalizedName.startsWith("/") || normalizedName.split("/").includes("..")) {
      throw new Error("DOCX_INVALID_CONTAINER");
    }

    if (uncompressedSize > 0 && (compressedSize === 0 || uncompressedSize / compressedSize > 200)) {
      throw new Error("DOCX_EXPANSION_RATIO_EXCEEDED");
    }
    uncompressedTotal += uncompressedSize;
    if (uncompressedTotal > MAX_DOCX_UNCOMPRESSED_BYTES) {
      throw new Error("DOCX_UNCOMPRESSED_SIZE_EXCEEDED");
    }

    if (normalizedName === "[Content_Types].xml") hasContentTypes = true;
    if (normalizedName === "word/document.xml") hasDocumentXml = true;
    cursor = next;
  }

  if (cursor !== centralOffset + centralSize || !hasContentTypes || !hasDocumentXml) {
    throw new Error("DOCX_INVALID_CONTAINER");
  }
}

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
      validateDocxArchive(buffer);
      const result = await mammoth.extractRawText({ buffer });
      text = result.value;
      break;
    }
    case "pdf": {
      const parser = new PDFParse({ data: new Uint8Array(buffer), CanvasFactory });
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
  if (error && typeof error === "object") {
    const safeValue = (value: unknown): string =>
      typeof value === "string" && /^[A-Za-z0-9_]{1,48}$/u.test(value)
        ? value
        : "UNKNOWN";
    const errorCode = "code" in error ? safeValue(error.code) : "UNKNOWN";
    if (errorCode === "ERR_SYSTEM_ERROR") {
      const errno = "errno" in error && typeof error.errno === "number" && Number.isSafeInteger(error.errno)
        ? String(error.errno)
        : "UNKNOWN";
      const syscall = "syscall" in error ? safeValue(error.syscall) : "UNKNOWN";
      process.stderr.write(`ORBIT_PARSER_CHILD_SYSTEM_ERROR errno=${errno} syscall=${syscall}\n`);
    }
  }
  const code = error instanceof Error && /^[A-Z0-9_]+$/u.test(error.message)
    ? error.message
    : "DOCUMENT_PARSE_FAILED";
  process.stderr.write(code + "\n");
  process.exitCode = 1;
});
