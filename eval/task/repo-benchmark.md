# Local repository benchmark tasks

This format lets the task evaluation suite grow beyond inline fixtures while keeping each case small and reproducible. A manifest points to a local Git repository and a full commit SHA. Each task lists the tracked files needed for the task; the loader reads those exact Git blobs and converts the entry into a scenario accepted by `runScenario()`.

## Manifest example

```json
{
  "schema": "forgex.repo-benchmark/v1",
  "repo": {
    "path": "../../path/to/local/repository",
    "commit": "0123456789abcdef0123456789abcdef01234567"
  },
  "tasks": [
    {
      "id": "DOCS-001",
      "name": "Document the configuration default",
      "prompt": "Update the configuration reference to document the default timeout.",
      "tags": ["docs", "regression"],
      "critical": true,
      "files": ["README.md", "src/config.ts"],
      "verification": [
        {
          "name": "Documentation contains the setting",
          "program": "node",
          "args": ["scripts/check-docs.mjs", "timeout"],
          "timeoutMs": 30000
        }
      ],
      "assertions": [
        {
          "name": "README mentions the timeout",
          "type": "file_contains",
          "path": "README.md",
          "text": "timeout"
        }
      ],
      "cliTimeoutMs": 180000
    }
  ]
}
```

The SHA above is a placeholder; replace it with the repository's full commit ID. `repo.path` is resolved relative to the manifest file. The `files` list is an explicit allowlist copied into the task workspace. Include a `package.json` or test script only when the task needs it.

## Loading and running

The helper is loaded by `live.mjs` when `--repo-suite <manifest.json>` is passed. It adds manifest tasks alongside the existing fixtures, so `--only` can select either kind:

```js
import { loadRepoBenchmarkSuite } from './lib/repo-benchmark.mjs';
import { runScenario } from './lib/harness.mjs';

const suite = loadRepoBenchmarkSuite(manifestPath);
for (const scenario of suite.scenarios) {
  const result = await runScenario(scenario, options);
  // Pass results to the existing report aggregation.
}
```

The CLI caller still chooses an explicitly configured live model. Loading a manifest makes no model call, and does not clone, fetch, checkout, install dependencies, or modify the source repository. The working tree is ignored: selected content always comes from the pinned commit's Git object database.

## Task fields

- `id`, `name`, and `prompt` identify the case and describe the requested change.
- `files` is a non-empty list of tracked regular UTF-8 files to copy from the pinned commit.
- `verification` contains one or more independent commands. Each uses `program` plus an `args` array, optional workspace-relative `cwd`, `expectedExitCode` (default `0`), and `timeoutMs` (default two minutes).
- `assertions` optionally checks `file_contains`, `file_exists`, or `file_absent` conditions after the agent run.
- `tags` defaults to `["live", "repo"]`; `critical` defaults to `true`.
- `cliTimeoutMs` defaults to five minutes.

Verification uses direct process execution with `shell: false`. Commands must be available on the host and must not depend on shell syntax. On Windows, `.cmd` and `.bat` wrappers are not directly executable with this setting; use a native executable such as `node` with a script path instead. The verifier gets a reduced environment with its home and temporary directories pointed at the evaluation workspace/artifacts, but the helper does not provide OS-level sandboxing. Manifests and verifier commands must therefore be trusted; run them in a disposable environment and do not add network-dependent install commands.

## Bounds and exclusions

The loader accepts at most 100 tasks, 500 files per task, 1 MB per file, 8 MB of selected files per task, 12 verifier commands, 100 assertions, and a five-minute timeout per verifier. It rejects absolute paths, traversal segments, symlinks, binary or oversized files, and common secret/generated paths such as `.git`, `node_modules`, `.env*`, credentials, and private-key files. It reads from a local Git object database only; it never downloads repositories.

The helper is not wired into `live.mjs` yet. Integration should add an explicit manifest option or curated manifest import, call `loadRepoBenchmarkSuite()`, and merge its scenarios with the existing fixtures before normal filtering, execution, and reporting.
