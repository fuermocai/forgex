# ForgeX Agent SDK

`@forgex/sdk` creates a UI-independent ForgeX Agent runtime for Node.js applications. It composes the existing model provider, Core Agent, Tool Dispatcher, workspace guard, approval manager, audit logger, and session store. It does not import the CLI, TUI, or Electron application.

## Create a runtime

```ts
import { createForgeXRuntime } from '@forgex/sdk';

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
  const result = await runtime.agent.run('Summarize the current project.');
  process.stdout.write(`\n${result.reason}\n`);
} finally {
  unsubscribe();
  runtime.close();
}
```

You can pass an existing `ModelProvider` instead of `model`. The SDK model defaults match the CLI: 32,768 context tokens, 4,096 output tokens, temperature `0.2`, 120 second request timeout, two retries, and streaming enabled.
If `agent.systemPrompt` is omitted, the SDK uses a domain-neutral assistant prompt; provide your own for business-specific behavior.

## Add application tools

Tools are injected by the host application. The SDK registers none by default, so creating a runtime does not expose filesystem or command tools to the model.

```ts
import { z } from 'zod';
import { defineForgeXTool } from '@forgex/sdk';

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

Set each tool's `riskLevel` accurately. For filesystem tools, resolve paths through the provided `ToolContext.workspace` and declare approval paths/previews where needed. The dispatcher validates tool input and applies policy, approval, timeout, cancellation, concurrency, and audit handling.

## Security and scope

- Permission mode defaults to `standard`; writes and command execution require approval by default. If no approval handler is supplied, approvals are denied.
- Hard policy denials remain active in every permission mode.
- Custom tool code runs in the host process. The SDK does not OS-sandbox arbitrary application tools. It does not add `run_command` by default; command-capable applications must provide a fail-closed isolated executor in their tool implementation.
- Session events are kept in memory by default. Set `persistence.sessionPath` for durable sessions; evidence and separate audit files are opt-in.
- An `Advisor` or `MemoryManager` can be injected through `agent`; the host application owns and closes those injected instances.
- This SDK package covers the single-Agent runtime. CLI task Harness, TUI, Desktop UI, and CLI-managed subagent worktrees remain application-layer features.

## Build

From the ForgeX workspace, build `@forgex/sdk` with the repository TypeScript project build. The workspace package is private. The root npm packaging config exposes its bundle at `forgex-agent/sdk`; `pnpm build:npm` prepares that subpath for a later release.
