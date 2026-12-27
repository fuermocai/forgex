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

To build into a fresh output folder without replacing an earlier installer, run this from the repository root:

```powershell
.\scripts\build-desktop-exe.ps1
```

## Conversations and task execution

The desktop uses one conversation workspace and one request input. Without a local project, messages go to a chat session. With a local project, a request starts a task plan; ForgeX shows the plan for approval before execution, then keeps per-step verification, the production quality gate, and the configured task budget. Task progress, results, recovery, reconciliation, and worktree actions stay under **执行详情**. Advanced run options use the project configuration and CLI; the desktop input does not ask users to configure them.

Task records and snapshots use the configured ForgeX event store. The task history exposes diagnosis, safe resume, manual reconciliation, worktree diff review, and explicit worktree cleanup. Steps with unknown external side effects stay blocked until a user confirms whether they completed, may be retried, or should remain blocked. Budget reset is available for older runs without a saved budget snapshot and requires an explicit choice.

Without a local project, or with a remote SSH project selected, messages stay in chat and use an empty tool allowlist. They cannot read project files, run commands, use SSH, or make changes. Local project requests use the task plan, approval, verification, and recovery flow.

## Live file changes

Tasks shows a diff preview below run progress after supported edits, including for isolated worktrees. Select a file name to collapse or expand its changes. The two columns show the original and updated line numbers.

Previews show up to 40 lines per file. Long lines are shortened and common credentials are masked. Sensitive files and overwrites without a usable prior snapshot may show only a summary. These live previews stay in memory and are not replayed from session history. Use Git or the task worktree diff to review all tracked changes, including edits made by commands.

## Configuration and data

- New installs use the light appearance by default. The appearance picker offers light and dark themes; saved dark preferences are kept.
- Model settings use the existing ForgeX `~/.forgex/config.json` and `~/.forgex/credentials.json` storage.
- Recent project paths are kept in Electron's per-user `userData/recent-projects.json` file.
- Project sessions, memory, audit events, and tool permissions continue to use the existing workspace/config paths. Standalone Chat sessions use `userData/chat-workspace/` and still read model settings from `~/.forgex/config.json`.
- A newly opened Chat or project conversation stays a draft until the first message is sent. Drafts are not written to session history, so opening or switching to a new conversation does not leave an empty session behind.
- The project sidebar supports creating, renaming, and deleting sessions. Deletion hides the session from normal history while retaining its append-only event records; the active session cannot be deleted while a task is running.
- Task runs share the project's configured session event store and task budget with the CLI. Worktree runs remain separate from the selected project's ordinary chat workspace and must be reviewed or cleaned explicitly.

## Remote projects (SSH)

A saved SSH host with a trusted host-key fingerprint can be opened as a project. In the **SSH 主机** panel, pick the remote directory — either browse it starting from `/` (**从根目录开始**) or type any absolute path — then choose **作为项目打开**. The chosen directory becomes the project root and appears in the sidebar and recent projects as `host-name:/remote/path`.

- The local side only holds a placeholder directory under `userData/remote-projects/`; sessions, audit events and configuration keep using local paths.
- The runtime for a remote project registers only the `ssh_*` tools plus web search, GitHub and memory. Local file, command and Git tools are not registered. Desktop Chat also disables all tool calls, so it cannot operate on the remote project; desktop Tasks are unavailable for remote projects.
- The directory you select is the project's authorization boundary: only that directory (and its subtree) is reachable through the remote tools. The host's configured remote working directory is just the default suggestion for the picker; choosing a path outside it does not widen that host's default scope for other sessions, and `/` itself cannot be opened as a project root.
- A deleted host or a no-longer-trusted fingerprint makes opening fail instead of silently falling back to a local project.
- Git changes and Tasks are disabled for remote projects: both depend on a local worktree, deterministic verification and the local quality gate. Chat can discuss the remote project but does not execute SSH commands.
- Remote commands run as the SSH login user on the remote host and are not covered by the local OS sandbox. Host fingerprint checks and workspace policy still apply; destructive programs and recursive forced deletes stay hard-denied.

## Security and platform limits

The renderer has Node integration disabled, context isolation and Chromium sandbox enabled, and a small allow-listed IPC API. The main process validates IPC senders and payloads. Agent permissions and OS sandbox support are still determined by the selected project's ForgeX configuration and the current platform provider; the desktop shell does not add a new OS sandbox.

The desktop uses the single `yolo` permission mode. Tool calls do not prompt for individual approval; hard-deny rules, workspace checks, protected paths, and fail-closed OS sandbox requirements remain active. Existing project configs with `readonly`, `standard`, or `trusted` are read as `yolo`.

The first packaged target is Windows x64. macOS and Linux packaging will need platform-specific verification, especially for native dependencies and sandbox providers.
