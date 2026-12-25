# ForgeX Agent SDK

The SDK embeds one ForgeX Agent in a Node.js host. It exposes a small public facade for Agent runs, events, sessions, tools, model providers, and shutdown. Core, security, and tool registry classes stay private to the package.

The workspace package is `@forgex/sdk`. The root npm package exposes the same API from `forgex-agent/sdk`.

## Create and close a runtime

```ts
import { createForgeXRuntime } from 'forgex-agent/sdk';

const runtime = createForgeXRuntime({
  model: {
    baseUrl: process.env.FORGEX_BASE_URL ?? 'https://api.example.com/v1',
    apiKey: process.env.FORGEX_API_KEY,
    model: 'assistant-model',
  },
  workspaceRoot: process.cwd(),
  persistence: {
    sessionPath: './data/forgex-events.jsonl',
    evidencePath: './data/forgex-evidence.jsonl',
  },
});

const unsubscribe = runtime.agent.events.on((event) => {
  if (event.type === 'assistant:delta') process.stdout.write(event.text);
});

try {
  const result = await runtime.agent.run('Summarize the current project.', {
    signal: AbortSignal.timeout(60_000),
  });
  process.stdout.write(`\n${result.reason}\n`);
} finally {
  unsubscribe();
  await runtime.close();
}
```

Pass an existing `ForgeXModelProvider` instead of `model` to manage model routing in the host. Built-in provider defaults are 32,768 context tokens, 4,096 output tokens, temperature `0.2`, a 120 second request timeout, two retries, and streaming enabled. If `agent.systemPrompt` is omitted, the SDK uses a domain-neutral assistant prompt.

For a host-managed OAuth model provider such as OpenAI Responses, set `model.protocol` and pass a `model.getAccessToken` callback. The SDK does not perform sign-in or store host credentials; the host owns token storage and refresh.

The stable customization points currently cover model providers and application tools. Core advisor, memory-manager, and extension classes are not part of the public contract.

`close()` is idempotent. It aborts active runs, waits for them to settle, then closes the runtime-owned stores. The host remains responsible for the lifetime of injected model providers, tools, log sinks, and other resources it creates.

## Add application tools

The SDK registers no filesystem or command tools by default. If evidence persistence is enabled, Core adds `read_evidence`, scoped to the active session. The Dispatcher validates tool input and applies policy, approval, timeout, cancellation, and audit handling. Path-aware tools can declare approval paths so the workspace guard checks their boundaries.

```ts
import { defineForgeXTool, createForgeXRuntime } from 'forgex-agent/sdk';
import { z } from 'zod';

const lookupPolicy = defineForgeXTool({
  name: 'lookup_policy',
  description: 'Look up an approved policy record by identifier.',
  parameters: z.object({ id: z.string().min(1) }).strict(),
  riskLevel: 'read',
  timeoutMs: 5_000,
  maxOutputBytes: 16_384,
  async execute({ id }) {
    const record = await policyStore.get(id);
    return record
      ? { ok: true, summary: 'Policy record loaded.', data: record }
      : { ok: false, summary: 'Policy record not found.', error: { code: 'NOT_FOUND', message: 'Policy record not found.' } };
  },
});

const runtime = createForgeXRuntime({
  provider,
  workspaceRoot: process.cwd(),
  tools: [lookupPolicy],
});
```

For filesystem tools, resolve paths through `context.workspace.resolve()` and describe any write paths with approval metadata. Tool code runs in the host process. The SDK does not OS-sandbox arbitrary application tools; any command-capable host tool must use a fail-closed isolated executor itself.

## Sessions, errors, and security

- `runtime.sessions` provides workspace-scoped `list`, `get`, `getMessages`, `fork`, `rename`, and `delete`. A session from another workspace cannot be resumed or accessed through this facade.
- Catch `ForgeXError` for SDK operation failures. `code` and `retryable` are stable machine-readable fields; Agent model/tool outcomes are returned in `ForgeXRunResult`.
  `code` reuses the internal error code vocabulary, so hosts can branch on it instead of parsing messages — for example `POLICY_DENIED` / `APPROVAL_DENIED` mean "denied by policy" while `TOOL_FAILED` / `TOOL_INVALID_INPUT` mean "the tool itself failed". `details` carries redacted structured diagnostics, and `cause` keeps the original error. Anything the SDK cannot classify is reported as `SDK_ERROR`.
- Permission mode defaults to `standard`; `write_file`, `edit_file`, and `edit_file_hashline` edits inside writable workspace roots are auto-approved. Other writes and command execution require approval by default. Set `requireApprovalForWrite: true` to ask before each ordinary file edit. If no approval handler is supplied, approval requests are denied.
- Hard policy denials stay active in every permission mode.
- Session events are kept in memory by default. `sessionPath` enables durable sessions; evidence and separate audit files are opt-in.
- The SDK provides the single-Agent runtime plus a host-injected task Harness facade. TUI, Desktop UI, CLI task persistence and CLI-managed subagent worktrees remain application-layer features.

## Host-provided task orchestration

The SDK also exposes `createForgeXTaskHarness`, a facade over the same state machine used by the CLI. The host supplies trusted planning, step execution and deterministic verification callbacks, an explicit approval hook where required, optional bounded repair, and snapshot persistence. The facade does not register tools, execute commands, or grant permissions. Use the runtime's policy-controlled tools for side effects; validate persisted snapshots and reconcile uncertain execution outcomes before resuming. An interrupted gate or repair is blocked rather than replayed automatically.

```ts
import { createForgeXTaskHarness } from 'forgex-agent/sdk';

const harness = createForgeXTaskHarness({
  generatePlan: async (goal) => ({ goal }),
  executePlan: async (plan, ctx) => {
    // Replace with host-managed, independently verified step execution.
    // This deliberately reports no completed work rather than a fake pass.
    return { completed: 0, failed: 0, cancelled: 0, total: 1, status: 'pending' };
  },
  runGate: async () => ({ verdict: 'unverified' as const }),
});
const result = await harness.run({ goal: 'A host-managed task', approve: async () => false });
```

CLI-specific project discovery, task storage, worktrees and policy configuration are not automatically installed by this factory. A host must implement those integrations explicitly.

## Build

Build `@forgex/sdk` with the repository TypeScript project. The workspace package is private. `pnpm build:npm` bundles it at `forgex-agent/sdk` for the root npm package.
