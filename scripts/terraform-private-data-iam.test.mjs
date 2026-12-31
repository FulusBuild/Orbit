import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [privateDataTerraform, rootTerraform] = await Promise.all([
  readFile(resolve(root, "infra/terraform/modules/private-data/main.tf"), "utf8"),
  readFile(resolve(root, "infra/terraform/main.tf"), "utf8"),
]);

function policySection(source, name, endMarker) {
  const start = source.indexOf(`data "aws_iam_policy_document" "${name}"`);
  assert.notEqual(start, -1, `Missing ${name} IAM policy document.`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `Missing end of ${name} IAM policy document.`);
  return source.slice(start, end);
}

function statementForAction(policy, action) {
  const actionIndex = policy.indexOf(`actions   = ["${action}"]`);
  assert.notEqual(actionIndex, -1, `Missing ${action} statement.`);
  const start = policy.lastIndexOf("  statement {", actionIndex);
  const end = policy.indexOf("\n  }", actionIndex);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  return policy.slice(start, end + 4);
}

for (const policyName of ["worker", "restore"]) {
  test(`${policyName} version listing is limited to UUID owner prefixes`, () => {
    const endMarker = policyName === "worker"
      ? 'data "aws_iam_policy_document" "restore"'
      : 'resource "aws_iam_policy" "api"';
    const policy = policySection(privateDataTerraform, policyName, endMarker);
    const statement = statementForAction(policy, "s3:ListBucketVersions");
    assert.ok(statement.includes("????????-????-????-????-????????????/*"));
    assert.equal(statement.includes("_orbit/deleting/"), false);
  });
}

for (const policyName of ["worker", "restore"]) {
  test(`${policyName} retains exact deletion-marker ListBucket access`, () => {
    const endMarker = policyName === "worker"
      ? 'data "aws_iam_policy_document" "restore"'
      : 'resource "aws_iam_policy" "api"';
    const policy = policySection(privateDataTerraform, policyName, endMarker);
    const statement = statementForAction(policy, "s3:ListBucket");
    assert.ok(statement.includes("_orbit/deleting/*"));
  });
}

test("Terraform refuses a deletion ledger in the application AWS account", () => {
  assert.match(rootTerraform, /data "aws_caller_identity" "application"/);
  assert.match(rootTerraform, /data "aws_caller_identity" "ledger"[\s\S]*?provider\s*=\s*aws\.ledger/);
  assert.match(
    rootTerraform,
    /data\.aws_caller_identity\.application\.account_id\s*!=\s*data\.aws_caller_identity\.ledger\.account_id/,
  );
  assert.match(rootTerraform, /ledger_account_role_arn[\s\S]*?data\.aws_caller_identity\.ledger\.account_id/);
});
