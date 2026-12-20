import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const options = new Set(process.argv.slice(2));
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let callCount = 0;

function send(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function respond(id, result) {
  send({ jsonrpc: '2.0', id: options.has('--mismatch-id') ? id + 1 : id, result });
}

function toolDefinitions(page) {
  if (page === 1) {
    return [{ name: 'echo', description: 'Returns the supplied arguments', inputSchema: {
      type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false,
    } }];
  }
  return [{ name: 'slow', description: 'Waits before replying', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }];
}

rl.on('line', (line) => {
  let request;
  try { request = JSON.parse(line); } catch { process.exit(2); }
  if (request.method === 'initialize') {
    const result = {
      protocolVersion: '2024-11-05',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'fixture', version: '1.0.0' },
    };
    if (options.has('--delay-initialize')) setTimeout(() => respond(request.id, result), 500);
    else respond(request.id, result);
    return;
  }
  if (request.method === 'notifications/initialized') return;
  if (request.method === 'notifications/cancelled') return;
  if (request.method === 'tools/list') {
    if (options.has('--rpc-error')) {
      send({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: 'fixture failure' } });
      return;
    }
    if (options.has('--bad-json')) {
      process.stdout.write('this is not json\n');
      return;
    }
    if (options.has('--oversized-line')) {
      process.stdout.write(`${'x'.repeat(1024 * 1024 + 1)}\n`);
      return;
    }
    const page = request.params?.cursor === 'page-2' ? 2 : 1;
    if (options.has('--loop-cursor')) {
      respond(request.id, { tools: toolDefinitions(page), nextCursor: 'page-2' });
      return;
    }
    respond(request.id, page === 1
      ? { tools: toolDefinitions(1), nextCursor: 'page-2' }
      : { tools: toolDefinitions(2) });
    return;
  }
  if (request.method === 'tools/call') {
    callCount += 1;
    if (request.params?.name === 'slow' || options.has('--slow-call')) {
      setTimeout(() => respond(request.id, { content: [{ type: 'text', text: 'slow result' }] }), 500);
      return;
    }
    if (request.params?.name === 'crash' || options.has('--exit-on-call')) process.exit(23);
    if (request.params?.name === 'echo') {
      const probeName = process.env.MCP_FIXTURE_PROBE_ENV;
      const result = {
        content: [{ type: 'text', text: request.params.arguments.text }],
        structuredContent: {
          echoed: request.params.arguments.text,
          callCount,
          ...(probeName ? { probedEnvValue: process.env[probeName] ?? null } : {}),
        },
      };
      respond(request.id, options.has('--is-error') ? { ...result, isError: true } : result);
      return;
    }
    respond(request.id, { content: [{ type: 'text', text: 'fixture result' }] });
    return;
  }
  send({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } });
});

process.on('exit', () => {
  if (process.env.MCP_FIXTURE_STOP_FILE) appendFileSync(process.env.MCP_FIXTURE_STOP_FILE, 'stopped\n');
});
