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
  allowSensitiveEnv?: boolean;
  timeoutMs: number;
  startupTimeoutMs: number;
  maxOutputBytes: number;
}

/** One server's shutdown outcome. */
export interface McpCloseFailure {
  serverId: string;
  message: string;
}

/**
 * 关闭结果。关闭失败**不回抛错误**：退出流程不该被一个不肯死的子进程阻断，
 * 由宿主决定"记一条告警"还是"当作致命"（09·P3）。
 */
export interface McpCloseResult {
  closed: string[];
  failed: McpCloseFailure[];
}

/** Owns explicitly started MCP stdio servers and registers their tools atomically. */
export class McpRuntime {
  private readonly registry: ToolRegistry;
  private readonly servers: readonly McpRuntimeServerConfig[];
  private connected = false;
  private closed = false;
  private connectPromise: Promise<void> | undefined;
  private closePromise: Promise<McpCloseResult> | undefined;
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

  /** Closes all server processes. Safe to call repeatedly; never throws. */
  close(): Promise<McpCloseResult> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      await this.connectPromise?.catch(() => undefined);
      const connections = this.connections.splice(0);
      const results = await Promise.allSettled(connections.map((connection) => connection.close()));
      const closed: string[] = [];
      const failed: McpCloseFailure[] = [];
      connections.forEach((connection, index) => {
        const result = results[index];
        if (!result || result.status === 'fulfilled') {
          closed.push(connection.serverId);
          return;
        }
        failed.push({
          serverId: connection.serverId,
          message: result.reason instanceof Error ? result.reason.message : String(result.reason),
        });
      });
      return { closed, failed };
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
          ...(config.allowSensitiveEnv ? { allowSensitiveEnv: true } : {}),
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
