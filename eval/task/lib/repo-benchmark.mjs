/**
 * Load pinned local-repository benchmark tasks into the existing task-eval harness.
 * This module reads only allowlisted tracked text files from a local Git commit.
 * It never clones a remote repository or executes a task by itself.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export const REPO_BENCHMARK_SCHEMA = 'forgex.repo-benchmark/v1';

const MAX_TASKS = 100;
const MAX_FILES_PER_TASK = 500;
const MAX_FILE_BYTES = 1_000_000;
const MAX_TASK_BYTES = 8_000_000;
const MAX_VERIFIERS_PER_TASK = 12;
const MAX_ASSERTIONS_PER_TASK = 100;
const MAX_VERIFY_TIMEOUT_MS = 300_000;
const MAX_VERIFY_OUTPUT_BYTES = 1_000_000;
const ID_PATTERN = /^[A-Z0-9][A-Z0-9._-]{0,63}$/;
const SENSITIVE_PATH_PATTERN = /(?:^|\/)(?:\.git|node_modules|\.forgex|\.aws|\.npm-cache|\.env(?:\.[^/]*)?|credentials(?:\.[^/]*)?|id_rsa(?:\.[^/]*)?|id_ed25519(?:\.[^/]*)?)(?:\/|$)|\.(?:pem|key|p12|pfx)$/i;

/**
 * Read a suite manifest and return scenarios accepted by runScenario().
 * Repository data comes from the pinned Git object database, never the working tree.
 *
 * @param {string} manifestPath
 * @returns {{schema: string, repoRoot: string, commit: string, scenarios: object[]}}
 */
export function loadRepoBenchmarkSuite(manifestPath) {
  const absoluteManifestPath = resolve(manifestPath);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(absoluteManifestPath, 'utf8'));
  } catch (error) {
    throw new Error(`Unable to read repo benchmark manifest: ${error instanceof Error ? error.message : String(error)}`);
  }
  validateManifest(manifest);

  const configuredRepoPath = resolve(dirname(absoluteManifestPath), manifest.repo.path);
  const repoRoot = gitText(configuredRepoPath, ['rev-parse', '--show-toplevel']);
  const commit = manifest.repo.commit.toLowerCase();
  const resolvedCommit = gitText(repoRoot, ['rev-parse', '--verify', `${commit}^{commit}`]).toLowerCase();
  if (resolvedCommit !== commit) {
    throw new Error(`Repository commit must be a full commit SHA: ${manifest.repo.commit}`);
  }

  const tree = readTree(repoRoot, commit);
  const blobCache = new Map();
  const scenarios = manifest.tasks.map((task) => materializeTask(task, repoRoot, commit, tree, blobCache));
  return { schema: REPO_BENCHMARK_SCHEMA, repoRoot, commit, scenarios };
}

function validateManifest(manifest) {
  if (!isRecord(manifest) || manifest.schema !== REPO_BENCHMARK_SCHEMA) {
    throw new Error(`Manifest schema must be ${REPO_BENCHMARK_SCHEMA}`);
  }
  assertKeys(manifest, ['schema', 'repo', 'tasks'], 'manifest');
  if (!isRecord(manifest.repo) || typeof manifest.repo.path !== 'string' || !manifest.repo.path.trim()) {
    throw new Error('Manifest repo.path must point to a local Git repository.');
  }
  assertKeys(manifest.repo, ['path', 'commit'], 'repo');
  if (typeof manifest.repo.commit !== 'string' || !/^[0-9a-f]{40}$/i.test(manifest.repo.commit)) {
    throw new Error('Manifest repo.commit must be a full 40-character commit SHA.');
  }
  if (!Array.isArray(manifest.tasks) || manifest.tasks.length === 0 || manifest.tasks.length > MAX_TASKS) {
    throw new Error(`Manifest tasks must contain between 1 and ${MAX_TASKS} tasks.`);
  }

  const ids = new Set();
  for (const task of manifest.tasks) {
    validateTask(task);
    if (ids.has(task.id)) throw new Error(`Duplicate task id: ${task.id}`);
    ids.add(task.id);
  }
}

function validateTask(task) {
  if (!isRecord(task) || typeof task.id !== 'string' || !ID_PATTERN.test(task.id)) {
    throw new Error('Each task must have an id matching A-Z, 0-9, dot, underscore, or hyphen.');
  }
  assertKeys(task, ['id', 'name', 'prompt', 'files', 'verification', 'assertions', 'tags', 'critical', 'cliTimeoutMs'], `task ${task.id}`);
  if (typeof task.name !== 'string' || !task.name.trim() || task.name.length > 160) {
    throw new Error(`Task ${task.id} needs a name of at most 160 characters.`);
  }
  if (typeof task.prompt !== 'string' || !task.prompt.trim() || task.prompt.length > 8000) {
    throw new Error(`Task ${task.id} needs a prompt of at most 8000 characters.`);
  }
  if (!Array.isArray(task.files) || task.files.length === 0 || task.files.length > MAX_FILES_PER_TASK) {
    throw new Error(`Task ${task.id} must list between 1 and ${MAX_FILES_PER_TASK} tracked files to copy.`);
  }
  const taskPaths = new Set();
  for (const filePath of task.files) {
    const safePath = validateRelativePath(filePath, `task ${task.id} file`);
    const key = safePath.toLocaleLowerCase('en-US');
    if (taskPaths.has(key)) throw new Error(`Task ${task.id} lists a duplicate file path: ${safePath}`);
    taskPaths.add(key);
  }

  if (!Array.isArray(task.verification) || task.verification.length === 0 || task.verification.length > MAX_VERIFIERS_PER_TASK) {
    throw new Error(`Task ${task.id} must define between 1 and ${MAX_VERIFIERS_PER_TASK} verification commands.`);
  }
  for (const verifier of task.verification) validateVerifier(task, verifier);

  if (task.assertions !== undefined) {
    if (!Array.isArray(task.assertions) || task.assertions.length > MAX_ASSERTIONS_PER_TASK) {
      throw new Error(`Task ${task.id} assertions must be an array of at most ${MAX_ASSERTIONS_PER_TASK} entries.`);
    }
    for (const assertion of task.assertions) validateAssertion(task, assertion);
  }
  if (task.tags !== undefined && (!Array.isArray(task.tags) || task.tags.some((tag) => typeof tag !== 'string'))) {
    throw new Error(`Task ${task.id} tags must be an array of strings.`);
  }
  if (task.critical !== undefined && typeof task.critical !== 'boolean') {
    throw new Error(`Task ${task.id} critical must be a boolean.`);
  }
  if (task.cliTimeoutMs !== undefined && (!Number.isInteger(task.cliTimeoutMs) || task.cliTimeoutMs < 1 || task.cliTimeoutMs > MAX_VERIFY_TIMEOUT_MS)) {
    throw new Error(`Task ${task.id} cliTimeoutMs must be between 1 and ${MAX_VERIFY_TIMEOUT_MS}.`);
  }
}

function validateVerifier(task, verifier) {
  if (!isRecord(verifier) || typeof verifier.name !== 'string' || !verifier.name.trim()) {
    throw new Error(`Task ${task.id} has a verifier without a name.`);
  }
  assertKeys(verifier, ['name', 'program', 'args', 'cwd', 'expectedExitCode', 'timeoutMs'], `task ${task.id} verifier`);
  if (typeof verifier.program !== 'string' || !verifier.program.trim()) {
    throw new Error(`Task ${task.id} verifier ${verifier.name} needs a program.`);
  }
  if (!Array.isArray(verifier.args) || verifier.args.some((arg) => typeof arg !== 'string')) {
    throw new Error(`Task ${task.id} verifier ${verifier.name} args must be an array of strings.`);
  }
  if (verifier.cwd !== undefined) validateRelativePath(verifier.cwd, `task ${task.id} verifier cwd`);
  if (verifier.expectedExitCode !== undefined && !Number.isInteger(verifier.expectedExitCode)) {
    throw new Error(`Task ${task.id} verifier ${verifier.name} expectedExitCode must be an integer.`);
  }
  if (verifier.timeoutMs !== undefined && (!Number.isInteger(verifier.timeoutMs) || verifier.timeoutMs < 1 || verifier.timeoutMs > MAX_VERIFY_TIMEOUT_MS)) {
    throw new Error(`Task ${task.id} verifier ${verifier.name} timeoutMs must be between 1 and ${MAX_VERIFY_TIMEOUT_MS}.`);
  }
}

function validateAssertion(task, assertion) {
  if (!isRecord(assertion) || typeof assertion.name !== 'string' || !assertion.name.trim()) {
    throw new Error(`Task ${task.id} has an assertion without a name.`);
  }
  assertKeys(assertion, ['name', 'type', 'path', 'text'], `task ${task.id} assertion`);
  if (!['file_contains', 'file_exists', 'file_absent'].includes(assertion.type)) {
    throw new Error(`Task ${task.id} assertion ${assertion.name} has an unsupported type.`);
  }
  validateRelativePath(assertion.path, `task ${task.id} assertion path`);
  if (assertion.type === 'file_contains' && (typeof assertion.text !== 'string' || assertion.text.length === 0)) {
    throw new Error(`Task ${task.id} assertion ${assertion.name} needs non-empty text.`);
  }
}

function materializeTask(task, repoRoot, commit, tree, blobCache) {
  const files = Object.create(null);
  let totalBytes = 0;
  for (const path of task.files) {
    const metadata = tree.get(path);
    if (!metadata) throw new Error(`Task ${task.id} file is not tracked at ${commit}: ${path}`);
    if (metadata.type !== 'blob' || (metadata.mode !== '100644' && metadata.mode !== '100755')) {
      throw new Error(`Task ${task.id} file must be a regular tracked file: ${path}`);
    }
    let content = blobCache.get(metadata.oid);
    if (content === undefined) {
      const blob = execFileSync('git', ['-C', repoRoot, 'cat-file', 'blob', metadata.oid], {
        encoding: null,
        maxBuffer: MAX_FILE_BYTES + 1,
        windowsHide: true,
      });
      if (blob.byteLength > MAX_FILE_BYTES) throw new Error(`Task ${task.id} file exceeds ${MAX_FILE_BYTES} bytes: ${path}`);
      content = blob.toString('utf8');
      if (!Buffer.from(content, 'utf8').equals(blob)) throw new Error(`Task ${task.id} file is not UTF-8 text: ${path}`);
      blobCache.set(metadata.oid, content);
    }
    totalBytes += Buffer.byteLength(content, 'utf8');
    if (totalBytes > MAX_TASK_BYTES) throw new Error(`Task ${task.id} copied files exceed ${MAX_TASK_BYTES} bytes.`);
    files[path] = content;
  }

  return {
    id: task.id,
    name: task.name,
    prompt: task.prompt,
    tags: task.tags ?? ['live', 'repo'],
    critical: task.critical !== false,
    files,
    packageJson: null,
    cliArgs: ['--yes'],
    cliTimeoutMs: task.cliTimeoutMs ?? MAX_VERIFY_TIMEOUT_MS,
    repoBenchmark: { repoRoot, commit },
    verify: (ctx) => verifyTask(task, ctx),
  };
}

function verifyTask(task, ctx) {
  const checks = [];
  for (const verifier of task.verification) {
    const cwd = verifier.cwd
      ? resolve(ctx.ws, ...validateRelativePath(verifier.cwd, 'verifier cwd').split('/'))
      : ctx.ws;
    const safeCwd = resolveInsideWorkspace(ctx.ws, cwd, true);
    if (!safeCwd.ok) {
      checks.push({ name: verifier.name, pass: false, expected: verifier.expectedExitCode ?? 0, actual: { error: safeCwd.error } });
      continue;
    }
    const result = spawnSync(verifier.program, verifier.args, {
      cwd: safeCwd.path,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: verifier.timeoutMs ?? 120_000,
      maxBuffer: MAX_VERIFY_OUTPUT_BYTES,
      env: verificationEnvironment(ctx.ws, ctx.artifacts),
    });
    const expectedExitCode = verifier.expectedExitCode ?? 0;
    const pass = !result.error && result.status === expectedExitCode;
    checks.push({
      name: verifier.name,
      pass,
      expected: { exitCode: expectedExitCode },
      actual: {
        exitCode: result.status,
        signal: result.signal,
        stdout: truncateOutput(result.stdout),
        stderr: truncateOutput(result.stderr),
        ...(result.error ? { error: result.error.message } : {}),
      },
    });
  }

  for (const assertion of task.assertions ?? []) checks.push(verifyAssertion(assertion, ctx.ws));
  return checks;
}

function verifyAssertion(assertion, workspace) {
  const safe = resolveInsideWorkspace(workspace, resolve(workspace, ...validateRelativePath(assertion.path, 'assertion path').split('/')));
  if (!safe.ok) return { name: assertion.name, pass: false, actual: { error: safe.error } };
  const pathExists = existsSync(safe.path);
  if (assertion.type === 'file_absent') return { name: assertion.name, pass: !pathExists, expected: 'file absent', actual: pathExists };
  if (!pathExists) {
    const expected = assertion.type === 'file_exists' ? 'file exists' : `contains ${assertion.text}`;
    return { name: assertion.name, pass: false, expected, actual: 'file absent' };
  }

  const contentPath = resolveInsideWorkspace(workspace, safe.path, true);
  if (!contentPath.ok) return { name: assertion.name, pass: false, expected: 'regular file inside workspace', actual: { error: contentPath.error } };
  const stat = statSync(contentPath.path);
  if (!stat.isFile()) return { name: assertion.name, pass: false, expected: 'regular file', actual: 'not a regular file' };
  if (assertion.type === 'file_exists') return { name: assertion.name, pass: true, expected: 'file exists', actual: true };
  let content;
  try {
    content = readFileText(contentPath.path);
  } catch (error) {
    return { name: assertion.name, pass: false, expected: `contains ${assertion.text}`, actual: { error: error instanceof Error ? error.message : String(error) } };
  }
  const pass = content.includes(assertion.text);
  return { name: assertion.name, pass, expected: `contains ${assertion.text}`, actual: pass ? 'matched' : 'not found' };
}

function readTree(repoRoot, commit) {
  const raw = execFileSync('git', ['-C', repoRoot, 'ls-tree', '-r', '-z', '--full-tree', commit], {
    encoding: null,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  const tree = new Map();
  for (const record of raw.toString('utf8').split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, oid] = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    tree.set(path, { mode, type, oid });
  }
  return tree;
}

function gitText(repoPath, args) {
  try {
    return execFileSync('git', ['-C', repoPath, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
  } catch (error) {
    throw new Error(`Local Git repository check failed (${args[0]}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

function validateRelativePath(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Error(`${label} must be a relative path.`);
  const normalized = value.replaceAll('\\', '/');
  if (normalized.startsWith('/') || /^[a-z]:/i.test(normalized)) throw new Error(`${label} must be relative: ${value}`);
  const parts = normalized.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) throw new Error(`${label} contains an unsafe path segment: ${value}`);
  if (SENSITIVE_PATH_PATTERN.test(normalized)) throw new Error(`${label} points to a blocked sensitive or generated path: ${value}`);
  return parts.join('/');
}

function resolveInsideWorkspace(workspace, candidate, requireExisting = false) {
  const root = realpathSync(workspace);
  let resolved = resolve(candidate);
  if (!isInside(root, resolved)) return { ok: false, error: 'Path escapes the isolated benchmark workspace.' };
  if (requireExisting) {
    try {
      resolved = realpathSync(resolved);
    } catch {
      return { ok: false, error: 'File does not exist.' };
    }
    if (!isInside(root, resolved)) return { ok: false, error: 'File resolves outside the isolated benchmark workspace.' };
  }
  return { ok: true, path: resolved };
}

function isInside(root, candidate) {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function verificationEnvironment(workspace, artifacts) {
  const env = {
    PATH: process.env.PATH ?? process.env.Path ?? '',
    HOME: workspace,
    USERPROFILE: workspace,
    TMPDIR: artifacts,
    TEMP: artifacts,
    TMP: artifacts,
    CI: 'true',
    NO_COLOR: '1',
  };
  for (const key of ['SystemRoot', 'WINDIR', 'PATHEXT', 'LANG', 'LC_ALL']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function truncateOutput(value) {
  const text = typeof value === 'string' ? value : '';
  return text.length > 2000 ? `${text.slice(0, 2000)}...` : text;
}

function readFileText(path) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error('Assertion target is not a small regular file.');
  return readFileSync(path, 'utf8');
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`${label} contains an unknown field: ${key}`);
  }
}
