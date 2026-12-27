/**
 * 纯文本交互模式（默认，也用于非 TTY / CI）。
 *
 * 特点：
 *  - 使用 readline 读取输入，流式输出模型增量；
 *  - 工具调用、审批、提示都以纯文本行展示，不依赖终端控制序列；
 *  - Ctrl+C 只取消当前一轮，再次 Ctrl+C 退出。
 */
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { fileDisplayText, formatMs, type AgentEvent } from '@forgex/shared';
import { formatFileChanges } from './file-changes.js';
import type { ForgeRuntime } from '../runtime/create-runtime.js';
import { dispatchWorkerHubCommand, isWorkerHubCommand } from '../runtime/worker-hub.js';
import { dispatchMemoryCommand, isMemoryCommand } from '../runtime/memory-command.js';
import { MODEL_PRESETS } from '../runtime/connect-core.js';
import { checkModelConnectivity, formatConfiguredModels, switchModel, switchModelRole } from '../runtime/model-switch.js';
import { applyApiKey, currentApiKeyEnv } from '../runtime/api-key.js';
import { parsePermissionMode, permissionModeHelp, permissionModeList } from '../config/permission-mode.js';
import { ProductionQualityGate } from '../task-run/production-quality-gate.js';
import { EDIT_TOOLS, runChatVerification } from '../task-run/chat-verification.js';
import { REVIEW_TOOLS, buildReviewPrompt } from '../runtime/review-prompt.js';
import type { ApprovalBridge } from './approval-bridge.js';

export async function runPlainChat(runtime: ForgeRuntime, bridge: ApprovalBridge): Promise<void> {
  const rl = createInterface({ input: stdin, output: stdout, terminal: Boolean(stdin.isTTY) });
  const agent = runtime.agent;

  bridge.onRequest((request) => {
    void (async () => {
      const command = request.preview ? `\n  ${request.preview}` : '';
      const review = request.previewMustBeReviewed ? `\n  [完整审批预览，共 ${request.preview?.length ?? 0} 个字符；上方内容未截断]` : '';
      const answer = await rl.question(
        `\n[审批] ${request.tool}（${request.riskLevel}）: ${request.reason}${command}${review}\n批准执行？(y/N) `,
      );
      bridge.respond(/^y(es)?$/i.test(answer.trim()));
    })();
  });

  const streamState = { streamed: false };
  const off = agent.events.on((event) => printEvent(event, streamState));

  let busy = false;
  let controller: AbortController | null = null;
  let activeRun: Promise<void> | null = null;

  rl.on('SIGINT', () => {
    if (busy && controller) {
      controller.abort();
      stdout.write('\n[提示] 已请求取消当前任务，等待工具安全退出…\n');
      return;
    }
    rl.close();
  });

  stdout.write(
    [
      'ForgeX 交互模式（纯文本）',
      `模型: ${agent.modelName} (${agent.modelRole ?? 'default'})  工作区: ${runtime.settings.workspaceRoots[0]}`,
      `权限模式: ${runtime.settings.mode}  会话: ${agent.sessionId}`,
      ...(runtime.config.model.apiKey
        ? []
        : [`未检测到 API Key：输入 /key <API Key> 填写，或 export ${currentApiKeyEnv(runtime)}=...`]),
      '输入 /help 查看命令，Ctrl+C 取消当前任务，再按一次退出。',
      '',
    ].join('\n'),
  );

  for await (const line of rl) {
    const text = line.trim();
    if (!text) continue;

    if (text === '/exit' || text === '/quit') {
      if (busy && controller) controller.abort();
      break;
    }
    if (isWorkerHubCommand(text)) {
      void dispatchWorkerHubCommand(runtime, text).then((message) => {
        stdout.write(`${message}\n`);
      }).catch((err: unknown) => {
        stdout.write(`[错误] Agent Hub 命令失败：${err instanceof Error ? err.message : String(err)}\n`);
      });
      continue;
    }
    if (isMemoryCommand(text)) {
      void dispatchMemoryCommand(runtime, text).then((message) => {
        stdout.write(`${message}\n`);
      }).catch((err: unknown) => {
        stdout.write(`[错误] Memory 命令失败：${err instanceof Error ? err.message : String(err)}\n`);
      });
      continue;
    }
    if (busy) {
      if (text === '/queue') {
        const items = agent.listQueuedInputs();
        stdout.write(items.length ? `${items.map((item) => `${item.id} [${item.mode}] ${item.text}`).join('\n')}\n` : '排队队列为空\n');
      } else if (text.startsWith('/queue-remove ')) {
        const id = text.slice('/queue-remove '.length).trim();
        stdout.write(agent.removeQueuedInput(id) ? `[提示] 已移除 ${id}\n` : `[错误] 队列中没有 ${id}\n`);
      } else if (text.startsWith('/followup ')) {
        const queued = agent.enqueueInput(text.slice('/followup '.length), 'followup');
        stdout.write(`[提示] 已排队 follow-up: ${queued.id}\n`);
      } else if (text.startsWith('/')) {
        stdout.write('[提示] 任务运行中；可发送普通文本作为 steering，或用 /followup 排队后续任务。\n');
      } else {
        const queued = agent.enqueueInput(text, 'steer');
        stdout.write(`[提示] 已排队 steering: ${queued.id}\n`);
      }
      continue;
    }
    if (text === '/help') {
      printHelp(agent.listExtensionCommands());
      continue;
    }
    if (text === '/session' || text === '/session current') {
      stdout.write(`当前会话：${runtime.store.getSession(agent.sessionId)?.title ?? '新会话'}\n`);
      continue;
    }
    if (text === '/context') {
      const status = agent.rotationStatus();
      stdout.write(
        `当前上下文估算: ${agent.contextTokens()} tokens ` +
          `（占用 ${Math.round(status.usageRatio * 100)}%，轮换阈值 ${Math.round(status.threshold * 100)}%）\n`,
      );
      stdout.write(
        status.lastRotation
          ? `最近轮换: ${status.lastRotation.fromSessionId} → ${status.lastRotation.toSessionId}\n`
          : '最近轮换: 无\n',
      );
      continue;
    }
    if (text === '/plan') {
      agent.setPlanMode(!agent.isPlanMode);
      stdout.write(
        agent.isPlanMode
          ? `[提示] 已进入计划模式（权限 ${agent.permissionMode}）：只读分析并输出计划\n`
          : `[提示] 已退出计划模式（权限 ${agent.permissionMode}）\n`,
      );
      continue;
    }
    if (text === '/mode' || text.startsWith('/mode ')) {
      const target = text.slice('/mode'.length).trim().toLowerCase();
      if (!target) {
        stdout.write(`${permissionModeHelp(agent.permissionMode, agent.isPlanMode)}\n`);
        continue;
      }
      if (target === 'plan' || target === 'agent') {
        const wantPlan = target === 'plan';
        if (wantPlan === agent.isPlanMode) {
          stdout.write(`[提示] ${wantPlan ? '已处于计划模式' : `当前已是执行模式（${agent.permissionMode}）`}\n`);
          continue;
        }
        // 切换结果由 agent 的 notice 事件统一打印，避免这里和事件各输出一遍
        agent.setPlanMode(wantPlan);
        continue;
      }
      const mode = parsePermissionMode(target);
      if (!mode) {
        stdout.write(`[错误] 未知权限模式: ${target}（可选：${permissionModeList()}，或 plan / agent）\n`);
        continue;
      }
      agent.setPermissionMode(mode);
      continue;
    }
    if (text === '/models' || text.startsWith('/models ')) {
      const target = text.slice('/models'.length).trim();
      if (!target) {
        stdout.write(`${formatConfiguredModels(runtime)}\n\n预设模型：\n${MODEL_PRESETS.map((preset) => `  ${preset.model} — ${preset.label}`).join('\n')}\n`);
        continue;
      }
      try {
        const [operation, ...parts] = target.split(/\s+/);
        if (operation === 'role') {
          const [role, modelId] = parts;
          if (!role) throw new Error('用法: /models role <角色> [model-id]');
          const result = switchModelRole(runtime, role, modelId);
          stdout.write(`[提示] 已切换 ${result.role} 角色: ${result.modelId} (${result.model})${result.saved ? '（配置已保存）' : '（本次会话生效，配置未保存）'}\n`);
          continue;
        }
        if (operation === 'check') {
          const modelId = parts[0];
          if (!modelId) throw new Error('用法: /models check <model-id>');
          const result = await checkModelConnectivity(runtime, modelId);
          stdout.write(`[${result.ok ? '正常' : '失败'}] ${modelId}: ${result.reason}${result.detail ? `（${result.detail}）` : ''}${result.latencyMs !== undefined ? ` ${result.latencyMs}ms` : ''}\n`);
          continue;
        }
        const result = switchModel(runtime, target);
        stdout.write(
          `[提示] 已切换模型: ${result.model} @ ${result.baseUrl}` +
            (result.saved ? `（已写入 ${result.savedPath ?? '配置文件'}）` : '（仅本次会话生效）') +
            '\n',
        );
        if (!result.keyReady) {
          stdout.write(
            `[提示] 该模型需要 ${result.apiKeyEnv ?? 'API Key'}：用 /key <API Key> 填一个（换提供方后旧 Key 不沿用）\n`,
          );
        }
      } catch (err) {
        stdout.write(`[错误] 切换模型失败: ${err instanceof Error ? err.message : String(err)}\n`);
      }
      continue;
    }
    if (text === '/key' || text.startsWith('/key ')) {
      const key = text.slice('/key'.length).trim();
      const envName = currentApiKeyEnv(runtime);
      if (!key) {
        stdout.write(
          [
            `API Key 状态：${runtime.config.model.apiKey ? '已配置' : '未配置'}（环境变量 ${envName}）`,
            '用法：/key <API Key>   直接替换当前模型的 Key',
            `      export ${envName}=...   在 shell 里设置（优先级最高）`,
            '',
          ].join('\n'),
        );
        continue;
      }
      try {
        const result = applyApiKey(runtime, key);
        stdout.write(`[提示] API Key 已更新（${result.masked}）\n`);
        stdout.write(
          result.saved
            ? `[提示] 已保存到 ${result.hint}（变量 ${result.envName}），重开会话自动读取\n`
            : `[提示] 未能自动保存：${result.hint}\n`,
        );
        if (!result.configSaved) {
          stdout.write('[提示] 配置文件写入失败：重启后模型与 baseUrl 可能回到默认值，请检查 ~/.forgex 是否可写\n');
        }
      } catch (err) {
        stdout.write(`[错误] 更新 API Key 失败: ${err instanceof Error ? err.message : String(err)}\n`);
      }
      continue;
    }
    if (text === '/connect') {
      stdout.write('[提示] 纯文本模式不支持交互式向导，可用 /key <API Key> 直接填写；完整向导请运行：forgex connect\n');
      continue;
    }
    if (text.startsWith('/')) {
      const [name, ...args] = text.slice(1).split(/\s+/);
      try {
        if (!await agent.executeExtensionCommand(name!, args.join(' '))) stdout.write(`[错误] 未知命令: /${name}\n`);
      } catch (err) {
        stdout.write(`[错误] 扩展命令失败：${err instanceof Error ? err.message : String(err)}\n`);
      }
      continue;
    }

    busy = true;
    controller = new AbortController();
    const signal = controller.signal;
    let editedThisTurn = false;
    const untrackEdits = agent.events.on((event) => {
      if (event.type === 'tool:start' && EDIT_TOOLS.has(event.name)) editedThisTurn = true;
    });
    activeRun = agent.run(text, { signal }).then(async (result) => {
      const metrics = result.metrics;
      const status = result.reason === 'completed' ? '完成' : result.reason === 'aborted' ? '已取消' : '未完成';
      stdout.write(
        `\n[${status}] 结束原因=${result.reason} 用时=${formatMs(metrics.totalMs)} ` +
          `模型=${metrics.modelCalls} 次 工具=${metrics.toolCalls} 次 tokens=${metrics.totalTokens}\n`,
      );
      if ((metrics.cachedPromptTokens ?? 0) > 0 || (metrics.cacheCreationPromptTokens ?? 0) > 0) {
        const cached = metrics.cachedPromptTokens ?? 0;
        const ratio = Math.round((cached / Math.max(1, metrics.promptTokens)) * 100);
        const writes = metrics.cacheCreationPromptTokens ?? 0;
        stdout.write(`[缓存] 命中 ${cached} tokens (${ratio}%)${writes > 0 ? ` · 写入 ${writes} tokens` : ''}\n`);
      }
      // 上下文达到阈值后已交接给新会话：明确显示新会话 id（旧会话记录保留）
      if (result.rotation) {
        const title = runtime.store.getSession(result.rotation.toSessionId)?.title ?? '新会话';
        stdout.write(
          `[会话轮换] 上下文已占用 ${Math.round(result.rotation.usageRatio * 100)}% ≥ ` +
            `${Math.round(result.rotation.threshold * 100)}%，已交接至「${title}」（旧会话记录与消息保留）\n`,
        );
      }
      if (result.reason !== 'completed') {
        if (result.error) stdout.write(`[错误] ${result.error.code}: ${result.error.message}\n`);
        else stdout.write('[提示] 本轮没有完成，请根据结束原因决定是否继续。\n');
        return;
      }
      // 本轮改动了源码 → 确定性验证；失败交给同一 Agent 定点修复一次后重跑门禁。
      const workspace = runtime.settings.workspaceRoots[0];
      if (!editedThisTurn || !workspace) return;
      const mode = runtime.config.verification.chat;
      try {
        await runChatVerification({
          mode,
          signal,
          task: text,
          workspace,
          sessionId: agent.sessionId,
          gate: new ProductionQualityGate(runtime),
          repairTurn: (prompt) => agent.run(prompt, { signal }).then((r) => ({ reason: r.reason })),
          ...(runtime.config.verification.reviewOnPass
            ? {
                review: () =>
                  agent
                    .run(buildReviewPrompt('本轮自动验证相关的改动'), { signal, allowedTools: REVIEW_TOOLS })
                    .then((r) => ({ reason: r.reason })),
              }
            : {}),
          ...(mode === 'confirm'
            ? {
                confirm: async () =>
                  /^y(es)?$/i.test((await rl.question('\n[验证] 本轮改动了源码，运行 build/typecheck/test？(y/N) ')).trim()),
              }
            : {}),
          log: (line) => stdout.write(line),
        });
      } catch (err) {
        stdout.write(`[验证] 执行异常：${err instanceof Error ? err.message : String(err)}\n`);
      }
    }).catch((err: unknown) => {
      stdout.write(`[错误] ${err instanceof Error ? err.message : String(err)}\n`);
    }).finally(() => {
      untrackEdits();
      busy = false;
      controller = null;
    });
  }

  if (activeRun) await activeRun;
  off();
  rl.close();
  await runtime.close();
}

function printEvent(event: AgentEvent, state: { streamed: boolean }): void {
  switch (event.type) {
    case 'user:message':
      state.streamed = false;
      break;
    case 'assistant:delta':
      state.streamed = true;
      stdout.write(event.text);
      break;
    case 'assistant:message':
      // 非流式响应不会产生 delta，这里补打完整文本，避免"模型回答了但终端没显示"
      if (event.text && !state.streamed) stdout.write(`${event.text}\n`);
      else if (event.text) stdout.write('\n');
      state.streamed = false;
      break;
    case 'tool:start':
      stdout.write(`\n[工具] 调用 ${event.name}\n`);
      break;
    case 'tool:end':
      stdout.write(
        `[工具] ${event.name} ${event.result.ok ? '成功' : '失败'} (${formatMs(event.result.durationMs)}) ` +
          `${event.fileChanges ? fileDisplayText(event.result.summary) : event.result.summary}\n`,
      );
      if (event.result.ok && event.fileChanges) {
        stdout.write(formatFileChanges(event.fileChanges, event.name === 'apply_workspace_edit'));
      }
      break;
    case 'notice':
      stdout.write(`[提示] ${event.message}\n`);
      break;
    case 'model:response':
      if (event.fallbackReason) stdout.write(`[模型回退] ${event.modelName} (${event.modelId})：${event.fallbackReason}\n`);
      break;
    case 'advisor:review':
      if (event.verdict === 'warn' || event.verdict === 'block') {
        stdout.write(`[Advisor ${event.verdict}] (${event.stage}) ${event.reason}\n`);
      }
      break;
    case 'worker:state':
      stdout.write(`[Worker ${event.status}] ${event.workerId} ${event.name}: ${event.progress}\n`);
      break;
    case 'worker:progress': {
      const usage = event.usage ? ` · ${event.usage.totalTokens} tokens / ${event.usage.toolCalls} 工具` : '';
      stdout.write(`[Worker] ${event.workerId}: ${event.progress}${usage}\n`);
      break;
    }
    case 'approval:resolved':
      stdout.write(`[审批] ${event.decision === 'approved' ? '已批准' : '已拒绝/超时'}\n`);
      break;
    default:
      break;
  }
}

function printHelp(extensionCommands: ReadonlyArray<{ name: string; description: string }> = []): void {
  stdout.write(
    [
      '可用命令：',
      '  /models           查看已配置模型与角色',
      '  /models role <角色> [model-id]  切换任务角色/指定模型',
      '  /models check <model-id>       检查模型凭据与连通性',
      '  /models <模型名>  旧式模型切换',
      '  /workers          查看 worker 状态与资源用量',
      '  /memory           管理项目记忆：list/search/show/edit/forget/clear/export/candidates/approve/reject',
      '  /worker <id> [transcript] 查看 worker 摘要；指定 transcript 才显示对话',
      '  /steer <id> <指令> 向运行中的 worker 发送指令',
      '  /cancel-worker <id> 取消 worker',
      '  /retry-worker <id> 重试已结束的 worker',
      '  /wait-worker <id> 等待 worker 结束',
      '  /key <API Key>    直接填写或替换当前模型的 API Key',
      '  /mode [yolo]      查看固定放开权限（/mode plan、/mode agent 控制计划模式）',
      '  /plan             进入或退出计划模式（只读，只出计划）',
      '  /connect          提示退出后运行 forgex connect（完整向导）',
      '  /session          显示当前会话标题',
      '  /context          显示上下文 token 估算',
      '  /queue            查看运行中排队输入；普通输入会作为 steering',
      '  /followup <文本>  当前任务完成后执行',
      '  /queue-remove <id> 移除尚未执行的输入',
      '  /exit             退出',
      ...extensionCommands.map((command) => `  /${command.name}  ${command.description}`),
      '',
    ].join('\n'),
  );
}
