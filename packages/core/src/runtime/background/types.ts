/**
 * 后台任务的内部契约。
 *
 * 设计边界（务必保持）：
 *  - TypeScript 侧只负责调度、状态机与通知，不实现新的进程模型；
 *  - 真正的执行仍然交给既有执行器（Rust Executor / Node 兜底 / OS 沙箱），
 *    由调用方通过 `run(signal, onOutput)` 注入；
 *  - 权限、审批、审计、路径校验仍然发生在 ToolDispatcher，本模块不得绕过。
 */
import type { BackgroundCommandStartRequest } from '@forgex/shared';

/** 流式输出片段（仅 Node 执行器支持实时回调；Rust/沙箱路径在结束时一次性写入） */
export interface BackgroundOutputChunk {
  stream: 'stdout' | 'stderr';
  text: string;
}

/** 管理器接受的任务描述：与工具层共享同一个契约 */
export type BackgroundTaskStartInput = BackgroundCommandStartRequest;

/** 等待后台任务通知的结果 */
export type BackgroundWaitOutcome = 'notified' | 'timeout' | 'aborted';
