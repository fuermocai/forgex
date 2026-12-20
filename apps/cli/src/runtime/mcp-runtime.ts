import { createMcpTools, connectMcpStdioServer } from '@forgex/integrations';
import { ForgeError } from '@forgex/shared';
import { ToolRegistry, type RegisteredTool } from '@forgex/tools';

export interface McpRuntimeServerConfig {
  id: string;
  enabled: boolean;
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  inheritEnv: readonly string[];
  timeoutMs: number;
  startupTimeoutMs: number;
  maxOutputBytes: number;
}

/** Owns explicitly started MCP stdio servers and registers their tools atomically. */
export class McpRuntime {
  private readonly registry: ToolRegistry;
  private readonly servers: readonly McpRuntimeServerConfig[];
  private connected = false;
  private closed = false;
  private connectPromise: Promise<void> | undefined;
  private closePromise: Promise<void> | undefined;
  private connections: Array<{ serverId: string; close(): Promise<void> }> = [];

  constructor(registry: ToolRegistry, servers: readonly McpRuntimeServerConfig[]) {
    this.registry = registry;
    this.servers = servers;
  }

  /** Connects enabled servers once and registers their tools through the shared registry. */
  connect(): Promise<void> {
    if (this.closed) return Promise.reject(new ForgeError('MCP_CONNECT_FAILED', 'MCP runtime is closed'));
    if (this.connected) return Promise.resolve();
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = this.connectServers();
    return this.connectPromise;
  }

  /** Closes all server processes. Safe to call repeatedly. */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      await this.connectPromise?.catch(() => undefined);
      const connections = this.connections.splice(0);
      const results = await Promise.allSettled(connections.map((connection) => connection.close()));
      const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failed) {
        throw new ForgeError('MCP_PROTOCOL_ERROR', 'Could not close every MCP server process', { cause: failed.reason });
      }
    })();
    return this.closePromise;
  }

  private async connectServers(): Promise<void> {
    const opened: Array<{ serverId: string; close(): Promise<void> }> = [];
    const tools: RegisteredTool[] = [];
    try {
      for (const config of this.servers) {
        if (!config.enabled) continue;
        if (this.closed) throw new ForgeError('MCP_CONNECT_FAILED', 'MCP runtime was closed while connecting');
        const client = await connectMcpStdioServer({
          serverId: config.id,
          command: config.command,
          args: config.args,
          ...(config.cwd ? { cwd: config.cwd } : {}),
          ...(config.env ? { env: config.env } : {}),
          inheritEnv: config.inheritEnv,
          timeoutMs: config.timeoutMs,
          startupTimeoutMs: config.startupTimeoutMs,
        });
        opened.push({ serverId: config.id, close: () => client.close() });
        tools.push(...createMcpTools(client, {
          serverId: config.id,
          timeoutMs: config.timeoutMs,
          maxOutputBytes: config.maxOutputBytes,
        }));
      }

      const stagedRegistry = new ToolRegistry(tools);
      const existing = new Set(this.registry.names());
      const collisions = stagedRegistry.names().filter((name) => existing.has(name));
      if (collisions.length > 0) {
        throw new ForgeError('CONFIG_INVALID', `MCP tool name collision: ${collisions.join(', ')}`);
      }
      if (this.closed) throw new ForgeError('MCP_CONNECT_FAILED', 'MCP runtime was closed while connecting');
      this.registry.registerAll(tools);
      this.connections = opened;
      this.connected = true;
    } catch (error) {
      await Promise.allSettled(opened.map((connection) => connection.close()));
      if (error instanceof ForgeError) throw error;
      throw new ForgeError('MCP_CONNECT_FAILED', 'Could not initialize configured MCP servers', { cause: error });
    }
  }
}
