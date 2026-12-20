import { describe, expect, it } from 'vitest';
import { createMcpTools } from '../src/mcp/mcp-tool-adapter.js';

describe('MCP input schema compatibility', () => {
  it('ignores a valid root $schema dialect while enforcing the supported schema subset', () => {
    const [tool] = createMcpTools({
      tools: [{
        name: 'echo_text',
        inputSchema: {
          $schema: 'http://json-schema.org/draft-07/schema#',
          type: 'object',
          properties: { text: { type: 'string', maxLength: 64 } },
          required: ['text'],
          additionalProperties: false,
        },
      }],
      async callTool() {
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    }, { serverId: 'probe' });

    expect(tool?.parameters.safeParse({ text: 'hello' }).success).toBe(true);
    expect(tool?.parameters.safeParse({ text: 123 }).success).toBe(false);
  });

  it('rejects invalid dialect metadata and unsupported nested schema keywords', () => {
    expect(() => createMcpTools({
      tools: [{ name: 'invalid', inputSchema: { $schema: 42, type: 'object' } }],
      async callTool() { return {}; },
    }, { serverId: 'probe' })).toThrow(/\$schema/);

    expect(() => createMcpTools({
      tools: [{
        name: 'nested',
        inputSchema: {
          type: 'object',
          properties: { value: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'string' } },
        },
      }],
      async callTool() { return {}; },
    }, { serverId: 'probe' })).toThrow(/\$schema/);
  });
});
