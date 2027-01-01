import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEnvFile, upsertEnvFile, validateLocalDatabaseUrl, validateLocalClusterName, validateLocalSchemaState, quoteSqlLiteral } from './setup-local.mjs';

test('parses env values without treating comments as variables', () => {
  assert.deepEqual(parseEnvFile('# note\nA=one\nB="two words"\nC=three=parts\n'), { A: 'one', B: 'two words', C: 'three=parts' });
});

test('upserts keys while preserving comments and unrelated values', () => {
  const actual = upsertEnvFile('# keep\nA=old\nB=untouched\n', { A: 'new', C: 'added' });
  assert.equal(actual, '# keep\nA=new\nB=untouched\nC=added\n');
});

test('accepts only loopback orbit database URLs and expected role', () => {
  assert.equal(validateLocalDatabaseUrl('postgresql://orbit_api:secret@127.0.0.1:5432/orbit', 'orbit_api').hostname, '127.0.0.1');
  assert.throws(() => validateLocalDatabaseUrl('postgresql://orbit_api:secret@db.example.com:5432/orbit', 'orbit_api'), /localhost/);
  assert.throws(() => validateLocalDatabaseUrl('postgresql://orbit_api:secret@127.0.0.1:5432/production', 'orbit_api'), /disposable database/);
  assert.throws(() => validateLocalDatabaseUrl('postgresql://postgres:secret@127.0.0.1:5432/orbit', 'orbit_api'), /orbit_api/);
});

test('escapes SQL string literals', () => {
  assert.equal(quoteSqlLiteral("it's safe"), "'it''s safe'");
});

test('requires the dedicated local Compose PostgreSQL cluster', () => {
  assert.equal(validateLocalClusterName('orbit-staging-local'), 'orbit-staging-local');
  assert.throws(() => validateLocalClusterName('production'), /refusing to modify this database/);
});

test('recognizes a genuinely fresh local database', () => {
  assert.equal(validateLocalSchemaState({
    roleCount: 0,
    tableCount: 0,
    missingTables: [],
    hasMemoryCurationColumn: false,
    hasMemoryCategoryConstraint: false,
  }), 'fresh');
});

test('reuses only a complete current ORBIT schema', () => {
  assert.equal(validateLocalSchemaState({
    roleCount: 6,
    tableCount: 24,
    missingTables: [],
    hasMemoryCurationColumn: true,
    hasMemoryCategoryConstraint: true,
  }), 'existing');
});

test('refuses partial or outdated local schemas without attempting repairs', () => {
  const complete = {
    roleCount: 6,
    tableCount: 24,
    missingTables: [],
    hasMemoryCurationColumn: true,
    hasMemoryCategoryConstraint: true,
  };
  assert.throws(
    () => validateLocalSchemaState({ ...complete, hasMemoryCategoryConstraint: false }),
    /partially initialized or is missing required ORBIT migrations/u,
  );
  assert.throws(
    () => validateLocalSchemaState({ ...complete, missingTables: ['orbit.file_purges'] }),
    /partially initialized or is missing required ORBIT migrations/u,
  );
  assert.throws(
    () => validateLocalSchemaState({ ...complete, roleCount: 5 }),
    /partially initialized or is missing required ORBIT migrations/u,
  );
});
