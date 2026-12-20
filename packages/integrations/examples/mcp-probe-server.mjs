import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({
  name: 'forgex-mcp-probe',
  version: '1.0.0',
});

server.registerTool(
  'echo_text',
  {
    description: 'Returns the text supplied by the caller.',
    inputSchema: { text: z.string().max(4_000) },
  },
  async ({ text }) => ({
    content: [{ type: 'text', text }],
  }),
);

server.registerTool(
  'sum',
  {
    description: 'Adds two safe integers and returns the result.',
    inputSchema: {
      a: z.number().int().safe(),
      b: z.number().int().safe(),
    },
  },
  async ({ a, b }) => {
    const result = a + b;
    if (!Number.isSafeInteger(result)) {
      return {
        content: [{ type: 'text', text: 'The sum exceeds the safe integer range.' }],
        isError: true,
      };
    }
    return {
      content: [{ type: 'text', text: String(result) }],
    };
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
