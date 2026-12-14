# ForgeX Integrations

This package contains adapters for Git, CI systems, and external tool protocols.

## MCP tool adapter

`createMcpTools(transport, { serverId })` wraps a host-provided MCP tool list as ForgeX `ToolDefinition`s. Register the returned tools in the normal `ToolRegistry`; model calls then pass through `ToolDispatcher` input validation, policy, approval, cancellation/timeout handling, output limits, and audit.

The adapter currently provides no MCP client, stdio process launcher, or HTTP transport. The host must create an isolated and allowlisted transport and own its lifecycle. Do not pass a transport that can reach unrestricted local processes, files, or networks: ToolDispatcher approval does not provide that isolation.

All wrapped tools are classified as `privileged`, request approval, and use an exclusive resource lock because remote side effects are otherwise unknown. They are rejected in `yolo` mode. Transport errors and server-reported tool errors are marked as outcome-unknown and must be checked before retrying. The adapter accepts a bounded JSON Schema subset (`object`, string, number/integer, boolean, null, arrays, and string enums); unsupported or overly complex schemas fail during registration.

This API is an integration seam only. It is not configured or registered by the CLI runtime yet.
