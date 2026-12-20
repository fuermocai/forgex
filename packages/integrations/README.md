# ForgeX Integrations

This package contains adapters for Git, CI systems, and external tool protocols.

## MCP tool adapter

`connectMcpStdioServer(config)` starts a configured MCP process over newline-delimited JSON-RPC stdio, initializes it, and discovers tools (including `tools/list` pagination). `createMcpTools(transport, { serverId })` wraps its tool list as ForgeX `ToolDefinition`s. Register the returned tools in the normal `ToolRegistry`; model calls then pass through `ToolDispatcher` input validation, policy, approval, cancellation/timeout handling, output limits, and audit.

The stdio client uses `@forgex/tools` launch and process-tree termination helpers and exposes an idempotent `close()`. Child processes inherit only launch-related system variables by default; additional parent variables must be named in the server's `inheritEnv` allowlist, and `env` provides server-specific values. The CLI runtime connects configured servers explicitly; `createRuntime()` itself does not start MCP processes. There is no HTTP/SSE transport or MCP server implementation. A configured process runs with the current OS user's privileges and is not isolated by ToolDispatcher approval or ForgeX's command sandbox, so only use trusted servers and constrain their environment separately.

All wrapped tools are classified as `privileged`, request approval, and use an exclusive resource lock because remote side effects are otherwise unknown. They are rejected in `yolo` mode. Transport errors and server-reported tool errors are marked as outcome-unknown and must be checked before retrying. The adapter accepts a bounded JSON Schema subset (`object`, string, number/integer, boolean, null, arrays, and string enums); unsupported or overly complex schemas fail during registration.

The MCP adapter keeps all tools `privileged`, requires complete approval, serializes calls with an exclusive resource lock, and rejects them in `yolo` mode. The stdio client fails closed on invalid protocol data, timeouts, cancellation, or process exit. Transport failures and server-reported tool errors are marked as outcome-unknown; check for side effects before retrying. CLI `forgex config` redacts configured MCP environment variable values.

## Local probe server

`examples/mcp-probe-server.mjs` is a small MCP server built with the official TypeScript SDK. It exposes `echo_text` and `sum` over stdio and performs no file, network, or credential access. It exists to try the ForgeX MCP client against an SDK implementation; it is not a server feature provided by the ForgeX runtime. Install the repository dependencies, then add this script as an enabled `mcp.servers` entry using `node` and its absolute path. MCP calls still follow ForgeX's normal permission mode and approval rules.
