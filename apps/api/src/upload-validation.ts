export type UploadExtension = "txt" | "md" | "pdf" | "docx" | "json";
export type UploadMimeType =
  | "text/plain"
  | "text/markdown"
  | "application/pdf"
  | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  | "application/json";

const mimeTypes: Record<UploadExtension, UploadMimeType> = {
  txt: "text/plain",
  md: "text/markdown",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  json: "application/json",
};

export type UploadValidation =
  | {
      ok: true;
      extension: UploadExtension;
      title: string;
      mimeType: UploadMimeType;
    }
  | {
      ok: false;
      status: 400 | 413 | 415;
      error: string;
    };

/**
 * Validate the file-level checks shared by the upload API and its tests.
 * Container formats receive deeper structural validation in the parser child.
 */
export function validateUploadFile(input: {
  filename: string;
  bytes: Buffer;
  maxBytes: number;
}): UploadValidation {
  const originalName = input.filename.split(/[\\/]/u).pop() ?? "";
  const extension = originalName.split(".").pop()?.toLowerCase() ?? "";
  const supported = ["txt", "md", "pdf", "docx", "json"] as const;

  if (!supported.includes(extension as UploadExtension)) {
    return {
      ok: false,
      status: 415,
      error: "ORBIT supports TXT, Markdown, PDF, DOCX and JSON conversation files.",
    };
  }
  if (input.bytes.byteLength > input.maxBytes) {
    return {
      ok: false,
      status: 413,
      error: "This file is too large. Choose a file under the upload limit.",
    };
  }
  if (input.bytes.length === 0) {
    return { ok: false, status: 400, error: "This file is empty." };
  }

  const validExtension = extension as UploadExtension;
  if (validExtension === "pdf" && input.bytes.subarray(0, 5).toString("ascii") !== "%PDF-") {
    return {
      ok: false,
      status: 415,
      error: "This file does not appear to be a valid PDF.",
    };
  }
  if (validExtension === "docx" && input.bytes.subarray(0, 4).toString("hex") !== "504b0304") {
    return {
      ok: false,
      status: 415,
      error: "This file does not appear to be a valid DOCX document.",
    };
  }

  if (validExtension === "txt" || validExtension === "md" || validExtension === "json") {
    try {
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(input.bytes);
      if (decoded.includes("\u0000")) {
        return {
          ok: false,
          status: 415,
          error: "This text file contains unsupported binary data.",
        };
      }
    } catch {
      return {
        ok: false,
        status: 415,
        error: "This file is not valid UTF-8 text.",
      };
    }
  }

  const title = originalName.replace(/[\u0000-\u001f\u007f]/gu, "").slice(0, 160) || "Imported file";
  return {
    ok: true,
    extension: validExtension,
    title,
    mimeType: mimeTypes[validExtension],
  };
}
