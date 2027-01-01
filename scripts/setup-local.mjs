import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, copyFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV_PATH = resolve(ROOT, '.env');
const WEB_ENV_PATH = resolve(ROOT, 'apps/web/.env.local');
const EXPECTED_ROLES = {
  APP_DATABASE_URL: 'orbit_api',
  AUTH_DATABASE_URL: 'orbit_auth',
  AUTH_MIGRATION_URL: 'orbit_migrator',
  QUEUE_MIGRATION_URL: 'orbit_migrator',
  QUEUE_DATABASE_URL: 'orbit_queue',
  WORKER_DATABASE_URL: 'orbit_worker',
};
const REQUIRED_DB_ROLES = ['orbit_api', 'orbit_auth', 'orbit_migrator', 'orbit_queue', 'orbit_worker', 'orbit_owner'];

export function parseEnvFile(source) {
  const values = {};
  for (const line of source.split(/\r?\n/u)) {
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u);
    if (!match) continue;
    let value = match[2].trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replaceAll('\\n', '\n').replaceAll('\\"', '"');
    else if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
    values[match[1]] = value;
  }
  return values;
}

export function upsertEnvFile(source, updates) {
  const remaining = new Set(Object.keys(updates));
  const normalizedSource = source.replace(/\r\n/gu, '\n').replace(/\n+$/u, '');
  const lines = (normalizedSource ? normalizedSource.split('\n') : []).map((line) => {
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=/u);
    if (!match || !(match[1] in updates)) return line;
    remaining.delete(match[1]);
    return `${match[1]}=${String(updates[match[1]])}`;
  });
  for (const key of remaining) lines.push(`${key}=${String(updates[key])}`);
  return `${lines.join('\n').replace(/\n+$/u, '')}\n`;
}

export function validateLocalDatabaseUrl(value, expectedUser, keyName = 'database URL') {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${keyName} is not a valid PostgreSQL URL.`);
  }
  const host = url.hostname.toLowerCase();
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error(`${keyName} must use PostgreSQL.`);
  if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(host)) throw new Error(`${keyName} must point to localhost; remote databases are refused.`);
  if (url.port && url.port !== '5432') throw new Error(`${keyName} must use the local Compose port 5432.`);
  if (url.pathname !== '/orbit') throw new Error(`${keyName} must target the disposable database named orbit.`);
  if (decodeURIComponent(url.username) !== expectedUser) throw new Error(`${keyName} must use the ${expectedUser} PostgreSQL role.`);
  if (url.search || url.hash) throw new Error(`${keyName} must not contain query parameters or fragments.`);
  return url;
}

export function validateLocalClusterName(value) {
  if (value !== 'orbit-staging-local') {
    throw new Error('PostgreSQL is not the ORBIT local Compose cluster; refusing to modify this database.');
  }
  return value;
}

export function validateLocalSchemaState({
  roleCount,
  tableCount,
  missingTables = [],
  hasMemoryCurationColumn,
  hasMemoryCategoryConstraint,
}) {
  if (roleCount === 0 && tableCount === 0) return 'fresh';

  const isComplete = roleCount === REQUIRED_DB_ROLES.length
    && tableCount > 0
    && missingTables.length === 0
    && hasMemoryCurationColumn
    && hasMemoryCategoryConstraint;
  if (isComplete) return 'existing';

  throw new Error(
    'The local orbit database appears partially initialized or is missing required ORBIT migrations. ' +
    'No schema changes were made. Inspect it or create a new disposable local database, then run setup again. ' +
    'The helper never drops volumes or deletes database data.',
  );
}

export function quoteSqlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function execute(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    env: options.env ?? process.env,
    input: options.input,
    encoding: 'utf8',
    stdio: options.capture ? ['pipe', 'pipe', 'inherit'] : options.input !== undefined ? ['pipe', 'inherit', 'inherit'] : 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed${result.status === null ? '' : ` (exit ${result.status})`}.`);
  return options.capture ? result.stdout.trim() : '';
}

function available(command, args) {
  const result = spawnSync(command, args, { cwd: ROOT, stdio: 'ignore' });
  return !result.error && result.status === 0;
}

function delay(milliseconds) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

function normalizeRoleUrl(value, keyName, roleName) {
  const url = validateLocalDatabaseUrl(value, roleName, keyName);
  let password = decodeURIComponent(url.password);
  if (!password || password === 'change-me' || password.startsWith('replace-')) {
    password = randomBytes(32).toString('base64url');
  }
  url.password = password;
  return { value: url.toString(), password };
}

function writePrivateEnv(path, content) {
  writeFileSync(path, content, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(path, 0o600);
}

async function main() {
  if (process.env.NODE_ENV === 'production') throw new Error('Refusing local setup while NODE_ENV=production.');
  if (process.platform === 'win32') {
    throw new Error('Run this setup inside WSL or a Linux/macOS shell. ORBIT uses POSIX migration scripts.');
  }
  if (Number(process.versions.node.split('.')[0]) < 22 || (Number(process.versions.node.split('.')[0]) === 22 && Number(process.versions.node.split('.')[1]) < 16)) {
    throw new Error('Node.js 22.16 or later is required.');
  }
  if (!available('npm', ['--version'])) throw new Error('npm 10 or later is required.');
  const npmVersion = execute('npm', ['--version'], { capture: true });
  if (Number(npmVersion.split('.')[0]) < 10) throw new Error(`npm 10 or later is required; found ${npmVersion}.`);
  if (!available('docker', ['compose', 'version'])) throw new Error('Docker Compose v2 is required. Install Docker Desktop/Engine and enable the Compose plugin.');
  if (!available('psql', ['--version'])) throw new Error('The PostgreSQL client (psql) is required on PATH.');

  const examplePath = resolve(ROOT, '.env.example');
  if (!existsSync(ENV_PATH)) {
    if (!existsSync(examplePath)) throw new Error('Could not find .env.example in the repository root.');
    copyFileSync(examplePath, ENV_PATH);
    console.log('Created root .env from .env.example.');
  }

  let envSource = readFileSync(ENV_PATH, 'utf8');
  const env = parseEnvFile(envSource);
  const adminRaw = env.DATABASE_URL || 'postgresql://postgres:dev@127.0.0.1:5432/orbit';
  const adminUrl = validateLocalDatabaseUrl(adminRaw, 'postgres', 'DATABASE_URL');
  if (!adminUrl.password || decodeURIComponent(adminUrl.password) === 'change-me') adminUrl.password = 'dev';
  if (decodeURIComponent(adminUrl.password) !== 'dev') {
    throw new Error('The included Compose database uses the local password "dev". Set DATABASE_URL to postgresql://postgres:dev@127.0.0.1:5432/orbit for this helper, or follow the manual setup for a custom database.');
  }
  const updates = { DATABASE_URL: adminUrl.toString() };
  const rolePasswords = {};
  for (const [key, role] of Object.entries(EXPECTED_ROLES)) {
    const fallback = `postgresql://${role}:change-me@127.0.0.1:5432/orbit`;
    const normalized = normalizeRoleUrl(env[key] || fallback, key, role);
    const rolePassword = rolePasswords[role] ?? normalized.password;
    const roleUrl = new URL(normalized.value);
    roleUrl.password = rolePassword;
    updates[key] = roleUrl.toString();
    rolePasswords[role] = rolePassword;
  }

  const authSecret = env.AUTH_SECRET;
  updates.AUTH_SECRET = authSecret && authSecret.length >= 32 && !authSecret.startsWith('replace-')
    ? authSecret
    : randomBytes(48).toString('base64url');
  updates.AUTH_BASE_URL = 'http://localhost:4000';
  updates.WEB_ORIGIN = 'http://localhost:3000';
  updates.API_HOST = '127.0.0.1';
  updates.API_PORT = '4000';
  updates.AUTH_EMAIL_MODE = 'console';
  updates.AI_PROCESSING_ENABLED = 'false';
  updates.ORBIT_STORAGE_DRIVER = 'local';
  updates.ORBIT_STORAGE_DIR = resolve(ROOT, '.local/orbit-storage');
  envSource = upsertEnvFile(envSource, updates);
  writePrivateEnv(ENV_PATH, envSource);
  mkdirSync(updates.ORBIT_STORAGE_DIR, { recursive: true });

  let webEnv = existsSync(WEB_ENV_PATH) ? readFileSync(WEB_ENV_PATH, 'utf8') : '';
  if (!existsSync(dirname(WEB_ENV_PATH))) mkdirSync(dirname(WEB_ENV_PATH), { recursive: true });
  webEnv = upsertEnvFile(webEnv, { NEXT_PUBLIC_API_URL: 'http://localhost:4000' });
  writePrivateEnv(WEB_ENV_PATH, webEnv);

  if (!existsSync(resolve(ROOT, 'node_modules'))) {
    console.log('Installing locked npm dependencies...');
    execute('npm', ['ci', '--no-audit', '--no-fund']);
  }

  const localEnvironment = { ...process.env, ...updates };

  console.log('Starting only the local PostgreSQL service (no cloud resources)...');
  execute('docker', ['compose', 'up', '-d', 'postgres']);
  let ready = false;
  for (let attempt = 0; attempt < 45; attempt += 1) {
    const probe = spawnSync('docker', ['compose', 'exec', '-T', 'postgres', 'pg_isready', '-U', 'postgres', '-d', 'orbit'], {
      cwd: ROOT, stdio: 'ignore',
    });
    if (!probe.error && probe.status === 0) { ready = true; break; }
    await delay(1000);
  }
  if (!ready) throw new Error('Local PostgreSQL did not become ready. Check `docker compose logs postgres`.');

  const clusterName = execute('psql', [adminUrl.toString(), '-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', "SELECT current_setting('cluster_name', true);"], { capture: true });
  validateLocalClusterName(clusterName);

  const requiredTables = [
    'orbit.users',
    'orbit.memories',
    'orbit.sources',
    'orbit.ai_processing_consents',
    'orbit.processing_attempts',
    'orbit.ai_usage',
    'orbit.ai_global_usage',
    'orbit.file_purges',
    'orbit.account_deletion_jobs',
  ];
  const requiredTableValues = requiredTables.map((table) => `(${quoteSqlLiteral(table)})`).join(',');
  const stateSql = `SELECT
    (SELECT count(*) FROM pg_roles WHERE rolname IN (${REQUIRED_DB_ROLES.map(quoteSqlLiteral).join(',')}))::text || '|' ||
    (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND c.relkind IN ('r','p'))::text || '|' ||
    COALESCE((SELECT string_agg(required.rel, ',') FROM (VALUES ${requiredTableValues}) AS required(rel) WHERE to_regclass(required.rel) IS NULL), '') || '|' ||
    (CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'orbit' AND table_name = 'memories' AND column_name = 'user_edited_at') THEN '1' ELSE '0' END) || '|' ||
    (CASE WHEN EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('orbit.memories') AND conname = 'memories_category_check') THEN '1' ELSE '0' END);`;
  const [rolesText, tablesText, missingTablesText, hasMemoryCurationColumnText, hasMemoryCategoryConstraintText] =
    execute('psql', [adminUrl.toString(), '-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', stateSql], { capture: true }).split('|');
  const schemaState = validateLocalSchemaState({
    roleCount: Number(rolesText),
    tableCount: Number(tablesText),
    missingTables: missingTablesText ? missingTablesText.split(',') : [],
    hasMemoryCurationColumn: hasMemoryCurationColumnText === 'true',
    hasMemoryCategoryConstraint: hasMemoryCategoryConstraintText === 'true',
  });
  if (schemaState === 'fresh') {
    console.log('Fresh local database detected; applying numbered migrations and RLS checks...');
    execute('npm', ['run', 'db'], { env: localEnvironment });
  } else {
    console.log('Complete local ORBIT schema detected; preserving data and skipping numbered migrations.');
  }

  const alterStatements = Object.entries(rolePasswords).map(([role, password]) =>
    `ALTER ROLE ${role} WITH LOGIN PASSWORD ${quoteSqlLiteral(password)};`
  );
  alterStatements.push('ALTER ROLE orbit_owner WITH NOLOGIN;');
  execute('psql', [adminUrl.toString(), '-X', '-v', 'ON_ERROR_STOP=1'], { input: `${alterStatements.join('\n')}\n` });

  console.log('Applying Better Auth schema, pg-boss schema and queue setup...');
  execute('npm', ['run', 'auth:migrate'], { env: localEnvironment });
  execute('npm', ['run', 'queue:migrate'], { env: localEnvironment });
  execute('npm', ['run', 'queue:provision'], { env: localEnvironment });

  console.log('\nLocal setup completed. No AWS, hosted AI, SMTP service or paid API was used.');
  console.log('Verification email and password-reset links will appear in the API terminal.');
  console.log('\nOpen three terminals at the repository root and run:');
  console.log('  Terminal 1: npm run dev:api');
  console.log('  Terminal 2: npm run dev:worker');
  console.log('  Terminal 3: npm run dev:web');
  console.log('\nThen open http://localhost:3000. Hosted AI remains disabled.');
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : 'Unknown local setup error';
    process.stderr.write(`ORBIT local setup stopped safely: ${message}\n`);
    process.exitCode = 1;
  });
}
