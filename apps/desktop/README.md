# ForgeX Desktop

ForgeX Desktop is a Windows-first local client. The Electron main process runs the same ForgeX Agent runtime used by the CLI; the React renderer only talks to it through the typed preload bridge.

## Development

Requires Node.js 22.12 or newer and pnpm 11.20.

```powershell
pnpm install
pnpm desktop:dev
```

## Build a Windows installer

```powershell
pnpm desktop:package:win
```

The NSIS x64 installer is written to `apps/desktop/release/`. The packaged app includes its own Electron/Node runtime; users do not need Node.js installed.

## Task execution

The **Tasks** view calls the same `forgex run` command implementation used by the CLI. It supports plan-only previews, workflow guidance, requirements tracking, configured or extended task budgets, optional Git worktrees, per-step verification, the production quality gate, and the explicitly enabled one-repair/one-rerun flow. A generated plan must be reviewed and approved in the desktop UI before execution.

Task records and snapshots use the configured ForgeX event store. The task history exposes diagnosis, safe resume, manual reconciliation, worktree diff review, and explicit worktree cleanup. Steps with unknown external side effects stay blocked until a user confirms whether they completed, may be retried, or should remain blocked. Budget reset is available for older runs without a saved budget snapshot and requires an explicit choice.

The **Chat** view remains ordinary Agent conversation. Use **Tasks** when a request needs the CLI's structured plan, deterministic verification, quality gate, or recovery lifecycle.

## Live file changes

Chat shows a diff in conversation order after each successful edit, hashline replacement, file write or applied LSP workspace edit. Tasks shows the same previews below the run progress, including for isolated worktrees. Select a file name to collapse or expand its changes. The two columns show the original and updated line numbers.

Previews show up to 40 lines per file. Long lines are shortened and common credentials are masked. Sensitive files and overwrites without a usable prior snapshot may show only a summary. These live previews stay in memory and are not replayed from session history. Use Git or the task worktree diff to review all tracked changes, including edits made by commands.

## Configuration and data

- New installs use the light paper appearance by default. Existing saved appearance preferences are kept.
- Model settings use the existing ForgeX `~/.forgex/config.json` and `~/.forgex/credentials.json` storage.
- Recent project paths are kept in Electron's per-user `userData/recent-projects.json` file.
- Sessions, project memory, audit events, and tool permissions continue to use the existing workspace/config paths.
- The project sidebar supports creating, renaming, and deleting sessions. Deletion hides the session from normal history while retaining its append-only event records; the active session cannot be deleted while a task is running.
- Task runs share the project's configured session event store and task budget with the CLI. Worktree runs remain separate from the selected project's ordinary chat workspace and must be reviewed or cleaned explicitly.

## Security and platform limits

The renderer has Node integration disabled, context isolation and Chromium sandbox enabled, and a small allow-listed IPC API. The main process validates IPC senders and payloads. Agent permissions and OS sandbox support are still determined by the selected project's ForgeX configuration and the current platform provider; the desktop shell does not add a new OS sandbox.

The top-bar permission picker supports `readonly`, `standard`, `trusted`, and `yolo`. A selection applies to the current desktop process, including chat and task runs, and is not written to the project config; restarting ForgeX restores the configured mode. Mode changes are blocked while a chat or task is running. The core policy's hard-deny rules remain in force in every mode.

The first packaged target is Windows x64. macOS and Linux packaging will need platform-specific verification, especially for native dependencies and sandbox providers.
