import assert from "node:assert/strict";
import test from "node:test";
import { validateUploadFile } from "./upload-validation.js";

function validate(filename: string, content: Buffer, maxBytes = 1024) {
  return validateUploadFile({ filename, bytes: content, maxBytes });
}

test("accepts supported text formats and normalizes the extension", () => {
  for (const [filename, content, extension, mimeType] of [
    ["notes.TXT", Buffer.from("hello"), "txt", "text/plain"],
    ["journal.md", Buffer.from("# Hello"), "md", "text/markdown"],
    ["conversation.JSON", Buffer.from('{"messages":[]}'), "json", "application/json"],
  ] as const) {
    const result = validate(filename, content);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.extension, extension);
      assert.equal(result.mimeType, mimeType);
    }
  }
});

test("accepts PDF and DOCX only when their expected container signatures are present", () => {
  const pdf = validate("scan.pdf", Buffer.from("%PDF-1.7\nbody"));
  assert.equal(pdf.ok, true);
  if (pdf.ok) assert.equal(pdf.mimeType, "application/pdf");

  const docx = validate("report.docx", Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]));
  assert.equal(docx.ok, true);
  if (docx.ok) {
    assert.equal(docx.extension, "docx");
    assert.equal(
      docx.mimeType,
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
  }
});

test("rejects unsupported extensions regardless of supplied content", () => {
  const result = validate("archive.zip", Buffer.from("anything"));
  assert.deepEqual(result, {
    ok: false,
    status: 415,
    error: "ORBIT supports TXT, Markdown, PDF, DOCX and JSON conversation files.",
  });
});

test("uses only the basename and does not interpret path components as an extension", () => {
  const result = validate("../folder\\notes.TXT", Buffer.from("hello"));
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.title, "notes.TXT");
    assert.equal(result.extension, "txt");
  }
});

test("rejects an empty file", () => {
  const result = validate("empty.txt", Buffer.alloc(0));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.status, 400);
});

test("enforces the inclusive file-size boundary", () => {
  const atLimit = validate("ok.txt", Buffer.alloc(10, 0x20), 10);
  assert.equal(atLimit.ok, true);

  const overLimit = validate("large.txt", Buffer.alloc(11, 0x20), 10);
  assert.equal(overLimit.ok, false);
  if (!overLimit.ok) assert.equal(overLimit.status, 413);
});

test("rejects PDF and DOCX files with mismatched magic bytes", () => {
  const pdf = validate("bad.pdf", Buffer.from("not a pdf"));
  assert.equal(pdf.ok, false);
  if (!pdf.ok) assert.equal(pdf.status, 415);

  const docx = validate("bad.docx", Buffer.from("not a zip"));
  assert.equal(docx.ok, false);
  if (!docx.ok) assert.equal(docx.status, 415);
});

test("rejects invalid UTF-8 and NUL bytes in text formats", () => {
  const invalidUtf8 = validate("bad.txt", Buffer.from([0xc3, 0x28]));
  assert.equal(invalidUtf8.ok, false);
  if (!invalidUtf8.ok) assert.match(invalidUtf8.error, /UTF-8/u);

  const binaryText = validate("bad.md", Buffer.from([0x61, 0x00, 0x62]));
  assert.equal(binaryText.ok, false);
  if (!binaryText.ok) assert.match(binaryText.error, /binary data/u);
});

test("removes control characters from a display title without changing the extension", () => {
  const result = validate("notes\u0000\u001f.txt", Buffer.from("hello"));
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.title, "notes.txt");
    assert.equal(result.extension, "txt");
  }
});
