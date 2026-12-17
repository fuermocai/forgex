import { z } from 'zod';
import type { AgentEvent, ApprovalRequest } from './index.js';

export const FORGEX_RPC_PROTOCOL_VERSION = 1;
export const FORGEX_RPC_MAX_LINE_BYTES = 1_048_576;

const requestId = z.string().min(1).max(128);
const sessionId = z.string().min(1).max(128);
const empty = z.object({}).strict();
const base = z.object({ type: z.literal('request'), id: requestId }).strict();

export const ForgeXRpcRequestSchema = z.discriminatedUnion('method', [
  base.extend({ method: z.literal('ping'), params: empty }),
  base.extend({ method: z.literal('get_state'), params: empty }),
  base.extend({ method: z.literal('run'), params: z.object({ message: z.string().trim().min(1).max(1_000_000) }).strict() }),
  base.extend({ method: z.literal('abort'), params: z.object({ runId: requestId.optional() }).strict() }),
  base.extend({
    method: z.literal('enqueue_input'),
    params: z.object({ message: z.string().trim().min(1).max(1_000_000), mode: z.enum(['steer', 'followup']).optional() }).strict(),
  }),
  base.extend({ method: z.literal('list_queued_inputs'), params: empty }),
  base.extend({ method: z.literal('remove_queued_input'), params: z.object({ id: requestId }).strict() }),
  base.extend({ method: z.literal('set_plan_mode'), params: z.object({ enabled: z.boolean() }).strict() }),
  base.extend({
    method: z.literal('set_model_role'),
    params: z.object({
      role: z.enum(['default', 'cheap', 'reasoning', 'coding', 'vision']),
      modelId: z.string().trim().min(1).max(128).optional(),
    }).strict(),
  }),
  base.extend({ method: z.literal('get_messages'), params: z.object({ sessionId: sessionId.optional() }).strict() }),
  base.extend({ method: z.literal('get_session_stats'), params: z.object({ sessionId: sessionId.optional() }).strict() }),
  base.extend({ method: z.literal('list_sessions'), params: z.object({ limit: z.number().int().min(1).max(200).optional() }).strict() }),
  base.extend({ method: z.literal('new_session'), params: empty }),
  base.extend({ method: z.literal('open_session'), params: z.object({ sessionId }).strict() }),
  base.extend({ method: z.literal('fork_session'), params: z.object({ sessionId, messageId: requestId.optional() }).strict() }),
  base.extend({ method: z.literal('rename_session'), params: z.object({ sessionId, title: z.string().trim().min(1).max(200) }).strict() }),
  base.extend({ method: z.literal('delete_session'), params: z.object({ sessionId }).strict() }),
  base.extend({ method: z.literal('approval_respond'), params: z.object({ requestId, approved: z.boolean() }).strict() }),
  base.extend({ method: z.literal('shutdown'), params: empty }),
]);

export type ForgeXRpcRequest = z.infer<typeof ForgeXRpcRequestSchema>;
export type ForgeXRpcMethod = ForgeXRpcRequest['method'];

export interface ForgeXRpcReadyMessage {
  type: 'ready';
  protocolVersion: number;
  forgeXVersion: string;
  workspaceRoot: string;
  sessionId: string;
  capabilities: readonly ForgeXRpcMethod[];
}

export interface ForgeXRpcError {
  code: string;
  message: string;
  retryable?: boolean;
}

export type ForgeXRpcServerMessage =
  | ForgeXRpcReadyMessage
  | { type: 'response'; id: string | null; ok: true; result: unknown }
  | { type: 'response'; id: string | null; ok: false; error: ForgeXRpcError }
  | { type: 'event'; sequence: number; runId?: string; event: AgentEvent }
  | { type: 'approval_request'; request: ApprovalRequest; timeoutMs: number };
