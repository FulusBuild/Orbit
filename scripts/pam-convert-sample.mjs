import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  buildPamV1FromPortableContext,
  summarizePamConversion,
} from "../packages/context/dist/pam-v1.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const samplePath = resolve(root, "examples/pam/orbit-context-v1.sample.json");

let context;
try {
  context = JSON.parse(await readFile(samplePath, "utf8"));
} catch (error) {
  throw new Error("Unable to read the ORBIT PAM sample input.", { cause: error });
}

const ownerId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
// This is a synthetic fixture identifier, not a real ORBIT account ID.
const document = buildPamV1FromPortableContext(context, {
  // Synthetic fixture represents the complete set of confirmed memories.
  snapshotScope: "all_confirmed",
  ownerId,
  exportId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  exportDate: context.generatedAt,
});
const summary = summarizePamConversion(context);

console.error(
  "PAM sample conversion: " +
  summary.exported + "/" + summary.total + " memories exported; " +
  summary.skippedCandidates + " candidates and " +
  summary.skippedRejected + " rejected memories skipped.",
);
console.log(JSON.stringify(document, null, 2));
