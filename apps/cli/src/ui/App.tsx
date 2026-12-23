/**
 * Ink TUI 主界面（参考 OpenCode 的布局与信息层级）。
 *
 * 设计：
 *  - 历史消息用 <Static> 渲染（只追加，避免整屏闪烁）；
 *  - 底部固定「输入框 + 状态栏」，上方是流式输出与运行中的工具；
 *  - 用户消息 `❯`、助手消息 `◆`、工具调用 `⏺`，文件修改附带局部差异；
 *  - 输入 `/` 弹出命令面板（↑/↓ 选择、Tab 补全、Enter 运行）；
 *  - 审批与 /connect 向导以圆角面板替换输入区，避免普通输入误触。
 *
 * 运行时命令：
 *  - /models  切换模型（只替换 Provider，会话历史保留）
 *  - /plan    计划模式开关（权限降为 readonly + 系统提示词追加规划约束）
 *  - /connect 在 TUI 内完成 Key 校验、持久化与配置落盘
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Static, Text, useApp, useInput, useStdout } from 'ink';
import stringWidth from 'string-width';
import type { SessionRecord } from '@forgex/core';
import { fileDisplayText, formatMs, redactText, type AgentEvent, type ApprovalRequest, type FileChangePreview, type RunMetrics } from '@forgex/shared';
import type { ModelConfig } from '@forgex/models';
import type { ForgeRuntime } from '../runtime/create-runtime.js';
import { REVIEW_TOOLS, buildReviewPrompt } from '../runtime/review-prompt.js';
import { ProductionQualityGate } from '../task-run/production-quality-gate.js';
import { EDIT_TOOLS, runChatVerification } from '../task-run/chat-verification.js';
import { dispatchWorkerHubCommand, isWorkerHubCommand } from '../runtime/worker-hub.js';
import { dispatchMemoryCommand, isMemoryCommand } from '../runtime/memory-command.js';
import { checkModelConnectivity, formatConfiguredModels, switchModel as applyModelSwitch, switchModelRole } from '../runtime/model-switch.js';
import { applyApiKey, currentApiKeyEnv } from '../runtime/api-key.js';
import { VERSION } from '../version.js';
import type { ApprovalBridge } from './approval-bridge.js';
import { applyInputKey, type EditKeyState } from './input-edit.js';
import { layoutComposerInput } from './input-layout.js';
import { paginateApprovalPreview } from './approval-preview.js';
import { fileChangeRows } from './file-changes.js';
import {
  PERMISSION_MODES,
  PERMISSION_MODE_LABELS,
  nextPermissionMode,
  parsePermissionMode,
  permissionModeList,
} from '../config/permission-mode.js';
import {
  MODEL_PRESETS,
  PROVIDERS,
  PROVIDERS_KEYS,
  defaultConfigPath,
  maskKey,
  persistApiKey,
  readExistingConfig,
  resolveProvider,
  saveConnectionConfig,
  testConnectivity,
} from '../runtime/connect-core.js';

type LineKind = 'banner' | 'user' | 'assistant' | 'tool' | 'notice' | 'error';
type ToolStatus = 'ok' | 'fail';

interface Line {
  id: number;
  kind: LineKind;
  text: string;
  detail?: string;
  status?: ToolStatus;
  fileChanges?: FileChangePreview[];
}

interface ActiveTool {
  callId: string;
  name: string;
  detail: string;
}

/** `/connect` 向导状态机 */
type WizardStep =
  | { step: 'provider' }
  | { step: 'baseUrl'; provider: string }
  | { step: 'apiKey'; provider: string; baseUrl: string }
  | { step: 'model'; provider: string; baseUrl: string; apiKey: string }
  | { step: 'pickModel' };

export interface AppProps {
  runtime: ForgeRuntime;
  bridge: ApprovalBridge;
}

const THEME = {
  brand: 'magenta',
  accent: 'cyan',
  success: 'green',
  warning: 'yellow',
  error: 'red',
  muted: 'gray',
} as const;

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const COMMANDS = [
  { name: '/review', desc: '只读审查改动：正确性、规范、格式、测试与安全' },
  { name: '/models', desc: '查看已配置模型、切换角色或检查连通性' },
  { name: '/memory', desc: '查看、搜索、纠正和审核项目记忆' },
  { name: '/workers', desc: '查看当前会话 worker 状态' },
  { name: '/worker', desc: '查看 worker 摘要或 transcript' },
  { name: '/steer', desc: '向运行中的 worker 发送指令' },
  { name: '/cancel-worker', desc: '取消 worker' },
  { name: '/retry-worker', desc: '重试已结束的 worker' },
  { name: '/wait-worker', desc: '等待 worker 完成' },
  { name: '/key', desc: '填写 API Key（隐藏输入，回车即存）' },
  { name: '/mode', desc: '切换权限模式（readonly/standard/trusted/yolo）' },
  { name: '/plan', desc: '计划模式：只读，只出方案不改代码' },
  { name: '/connect', desc: '连接模型向导（provider → baseUrl → Key → 模型）' },
  { name: '/context', desc: '查看上下文 token 用量' },
  { name: '/sessions', desc: '打开会话列表，用方向键切换历史会话' },
  { name: '/session', desc: '打开会话列表，或按 ID / 序号直接切换' },
  { name: '/queue', desc: '查看运行中排队的指令' },
  { name: '/queue-remove', desc: '移除队列项：/queue-remove <id>' },
  { name: '/followup', desc: '当前任务完成后执行：/followup <指令>' },
  { name: '/help', desc: '帮助与快捷键' },
  { name: '/exit', desc: '退出 ForgeX' },
];

const HELP = [
  '命令',
  '  /review [范围] 只读审查当前改动；可选指定文件或关注点',
  '  /models   查看已配置模型与角色',
  '  /models role <角色> [model-id]  切换模型任务角色',
  '  /models check <model-id>       检查模型连通性',
  '  /memory list                   列出当前工作区的项目记忆',
  '  /memory search <词>            搜索项目记忆',
  '  /memory show <id>              查看记忆来源、证据与状态',
  '  /memory edit <id> <内容>       纠正记忆并保留旧版本',
  '  /memory forget <id>            作废一条记忆',
  '  /memory clear confirm          清空当前工作区活动记忆（保留历史）',
  '  /memory export                 导出项目记忆 JSON',
  '  /memory candidates             查看待审核记忆候选',
  '  /memory approve|reject <id>    批准或拒绝候选',
  '  /workers                       查看 worker 状态与资源用量',
  '  /worker <id> [transcript]      查看摘要；指定 transcript 才显示完整对话',
  '  /steer <id> <指令>             向运行中的 worker 发送指令',
  '  /cancel-worker <id>            取消 worker',
  '  /retry-worker <id>             重试已结束的 worker',
  '  /wait-worker <id>              等待 worker 结束',
  '  /key      填写 API Key：/key（隐藏输入，推荐）或 /key sk-xxx（会立即校验连通性）',
  '  /mode     查看或切换权限模式：/mode standard、/mode plan、/mode agent',
  '  /plan     进入/退出计划模式（只读，只出计划不改代码）',
  '  /connect  连接模型向导：选提供方 → 确认 baseUrl → 输入 Key → 选模型',
  '  /context  显示上下文 token 估算',
  '  /sessions      打开会话列表；↑/↓ 选择，Enter 切换，Esc 返回',
  '  /session       同 /sessions',
  '  /session current  显示当前会话标题',
  '  /session <序号|id>  切换到列表中的序号或指定会话 id',
  '  /queue    查看运行中排队的指令；运行时普通输入会作为 steering 插入',
  '  /queue-remove <id>  移除尚未执行的队列项',
  '  /followup <指令>  当前任务完成后执行',
  '  /help     显示帮助',
  '  /exit     退出',
  '',
  '快捷键',
  '  Shift+Tab 循环权限模式（计划模式下则退出计划模式）',
  '  ↑/↓       在命令面板中选择；空输入时浏览命令历史',
  '  Tab       补全命令',
  '  ←/→       移动光标',
  '  Shift+Enter 换行；Enter 发送消息',
  '  Ctrl+A/E  行首 / 行尾',
  '  Ctrl+C    取消当前任务；空闲时再按一次退出',
  '  审批时    ←/→ 选择，Enter 确认，Esc 拒绝；完整预览用 ↑/↓ 翻页并看完后才能批准',
].join('\n');

export function App({ runtime, bridge }: AppProps): React.ReactElement {
  const { agent } = runtime;
  const { exit } = useApp();
  const { stdout } = useStdout();

  const [pendingLines, setPendingLines] = useState<Line[]>([]);
  const [lineEpoch, setLineEpoch] = useState(0);
  const [streamingPreview, setStreamingPreview] = useState('');
  const [input, setInput] = useState('');
  const [cursor, setCursor] = useState(0);
  const [commandHistory, setCommandHistory] = useState<string[]>([]);
  const [commandHistoryIndex, setCommandHistoryIndex] = useState(-1);
  const [busy, setBusy] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);
  const [approvalChoice, setApprovalChoice] = useState(1);
  const [approvalPreviewPage, setApprovalPreviewPage] = useState(0);
  const [highestReviewedPreviewPage, setHighestReviewedPreviewPage] = useState(0);
  const [metrics, setMetrics] = useState<RunMetrics | null>(null);
  const [contextTokens, setContextTokens] = useState(0);
  const [queuedInputs, setQueuedInputs] = useState<Array<{ id: string; mode: 'steer' | 'followup'; text: string }>>([]);
  const [modelName, setModelName] = useState(agent.modelName);
  const [mode, setMode] = useState(agent.permissionMode);
  const [planMode, setPlanMode] = useState(agent.isPlanMode);
  const [wizard, setWizard] = useState<WizardStep | null>(null);
  const [wizardSelectionIndex, setWizardSelectionIndex] = useState(0);
  /** `/key` 不带参数时进入的隐藏输入态：输入内容以 • 显示，回车提交、Esc 取消 */
  const [keyEntry, setKeyEntry] = useState(false);
  const [activeTools, setActiveTools] = useState<ActiveTool[]>([]);
  const [sessionPickerSessions, setSessionPickerSessions] = useState<SessionRecord[] | null>(null);
  const [sessionPickerIndex, setSessionPickerIndex] = useState(0);
  const [sessionTitle, setSessionTitle] = useState(() => runtime.store.getSession(agent.sessionId)?.title ?? '新会话');
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [modePicker, setModePicker] = useState(false);
  const [modePickerIndex, setModePickerIndex] = useState(0);
  const [width, setWidth] = useState(stdout?.columns ?? 80);
  const [height, setHeight] = useState(stdout?.rows ?? 24);
  const streamingPreviewRows = Math.max(1, Math.min(8, height - 10));
  const streamingPreviewWidth = Math.max(8, width - 4);
  // 带边框面板留 1 列余量：面板宽度等于终端列数时，最右侧边框正好落在最后一列，
  // 一旦终端对歧义宽度字符或 CJK 宽度的判定与 Ink 不同，行会被自动折行，
  // 而 Ink 的 eraseLines 按逻辑行数擦除，少擦一行就是可见的残影/颤动。
  const panelWidth = Math.max(1, width - 1);

  const counter = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const commandHistoryDraftRef = useRef('');
  const streamingRef = useRef('');
  const streamingPreviewRef = useRef('');
  const streamingPreviewLimitsRef = useRef({ rows: streamingPreviewRows, columns: streamingPreviewWidth });
  streamingPreviewLimitsRef.current = { rows: streamingPreviewRows, columns: streamingPreviewWidth };
  /** 流式输出节流定时器：控制预览更新频率，避免 Ink 频繁重绘导致闪烁 */
  const streamingThrottleTimer = useRef<NodeJS.Timeout | null>(null);
  /**
   * 流式内容是否已并入历史（收尾标记）。
   * 收尾时“追加历史行”和“清空流式区”是两次状态更新；若 React 未合批，
   * 中间会渲染出一帧“文本消失”的画面，肉眼即一次闪烁。渲染时据此标记
   * 跳过流式块，保证中间帧内容已由 <Static> 承接，不出现空白跳变。
   */
  const streamingFinalizedRef = useRef(false);
  const editedThisTurnRef = useRef(false);
  const workspace = runtime.settings.workspaceRoots[0] ?? process.cwd();

  /* ---------------- 终端尺寸 / 动画 ---------------- */

  useEffect(() => {
    if (!stdout) return;
    const onResize = () => {
      setWidth(stdout.columns ?? 80);
      setHeight(stdout.rows ?? 24);
    };
    stdout.on('resize', onResize);
    return () => {
      stdout.off('resize', onResize);
    };
  }, [stdout]);

  /* ---------------- 消息与事件 ---------------- */

  const push = useCallback((kind: LineKind, text: string, extra?: Pick<Line, 'detail' | 'status' | 'fileChanges'>) => {
    counter.current += 1;
    // id 必须在调用时就取定：setLines 的更新函数是在渲染阶段才执行的，
    // 若在更新函数内部读 counter.current，同一 tick 里的多次 push（比如
    // 启动时连续 push banner/notice）会读到同一个值，导致 React key 重复。
    const id = counter.current;
    setPendingLines((prev) => [...prev, { id, kind, text, ...extra }]);
  }, []);

  // Ink has already copied rendered <Static> items to terminal scrollback;
  // keep only the not-yet-emitted batch in React state and reset its item index.
  useEffect(() => {
    if (pendingLines.length === 0) return;
    const renderedCount = pendingLines.length;
    const timer = setTimeout(() => {
      setPendingLines((current) => current.slice(renderedCount));
      setLineEpoch((current) => current + 1);
    }, 0);
    return () => clearTimeout(timer);
  }, [pendingLines.length]);

  // 记录本轮是否改动了源码，供回合结束后决定是否触发验证门禁。
  useEffect(() => {
    const off = agent.events.on((event) => {
      if (event.type === 'tool:start' && EDIT_TOOLS.has(event.name)) editedThisTurnRef.current = true;
    });
    return off;
  }, [agent]);

  useEffect(() => {
    const offEvent = agent.events.on((event: AgentEvent) => {
      switch (event.type) {
        case 'model:response':
          setModelName(event.modelName);
          if (event.fallbackReason) push('notice', `模型已回退到 ${event.modelName} (${event.modelId})：${event.fallbackReason}`);
          break;
        case 'advisor:review':
          if (event.verdict === 'warn' || event.verdict === 'block') {
            push(event.verdict === 'block' ? 'error' : 'notice', `Advisor ${event.verdict} (${event.stage}): ${event.reason}`);
          }
          break;
        case 'worker:state':
          if (event.parentSessionId === agent.sessionId) {
            push('notice', `Worker ${event.workerId} [${event.status}] ${event.name}: ${event.progress}`);
          }
          break;
        case 'worker:progress':
          if (event.parentSessionId === agent.sessionId) {
            const usage = event.usage ? ` · ${event.usage.totalTokens} tokens / ${event.usage.toolCalls} 工具` : '';
            push('notice', `Worker ${event.workerId}: ${event.progress}${usage}`);
          }
          break;
        case 'assistant:delta': {
          streamingRef.current += event.text;
          // 新一轮增量到达：清除收尾标记，流式区重新可见
          streamingFinalizedRef.current = false;
          // 节流：最多每 50ms 更新一次 UI，避免每个 delta 都触发全组件重渲染导致闪烁
          if (!streamingThrottleTimer.current) {
            streamingThrottleTimer.current = setTimeout(() => {
              setStreamingPreview(streamingPreviewRef.current);
              streamingThrottleTimer.current = null;
            }, 50);
          }
          streamingPreviewRef.current = appendStreamingPreview(
            streamingPreviewRef.current,
            event.text,
            streamingPreviewLimitsRef.current.rows,
            streamingPreviewLimitsRef.current.columns,
          );
          break;
        }
        case 'assistant:message': {
          // 立即清理节流定时器并同步最终内容，避免尾部文本被节流延迟
          if (streamingThrottleTimer.current) {
            clearTimeout(streamingThrottleTimer.current);
            streamingThrottleTimer.current = null;
          }
          // 顺序：先把最终文本并入 <Static> 历史，再清空流式区。
          // 搭配 streamingFinalizedRef，即使两次更新分帧渲染也不会出现空白帧。
          if (event.text.trim().length > 0) {
            streamingFinalizedRef.current = true;
            push('assistant', event.text);
          }
          streamingRef.current = '';
          streamingPreviewRef.current = '';
          setStreamingPreview('');
          break;
        }
        case 'tool:start':
          setActiveTools((prev) => [
            ...prev,
            { callId: event.callId, name: event.name, detail: describeToolInput(event.input) },
          ]);
          break;
        case 'tool:end': {
          setActiveTools((prev) => prev.filter((tool) => tool.callId !== event.callId));
          const ok = event.result.ok;
          const summary = ok ? event.result.summary : event.result.error?.message ?? event.result.summary;
          const detail = `${event.fileChanges ? fileDisplayText(summary) : redactText(summary)} · ${formatMs(event.result.durationMs)}`;
          push('tool', event.name, { detail, status: ok ? 'ok' : 'fail', fileChanges: ok ? event.fileChanges : undefined });
          break;
        }
        case 'session:rotated': {
          const nextTitle = runtime.store.getSession(event.toSessionId)?.title ?? '新会话';
          setSessionTitle(nextTitle);
          push(
            'notice',
            `上下文已占用 ${Math.round(event.usageRatio * 100)}% ≥ ${Math.round(event.threshold * 100)}%：` +
              `已交接至「${nextTitle}」，旧会话记录保留`,
          );
          break;
        }
        case 'notice':
          push(event.level === 'error' ? 'error' : 'notice', event.message);
          break;
        case 'input:queue':
          setQueuedInputs(event.items);
          break;
        case 'approval:resolved':
          bridge.dismiss(event.id);
          setApproval((current) => current?.id === event.id ? null : current);
          break;
        case 'metrics':
          setMetrics(event.metrics);
          setContextTokens(agent.contextTokens());
          break;
        case 'turn:end':
          // 清理节流定时器，确保回合结束时状态同步
          if (streamingThrottleTimer.current) {
            clearTimeout(streamingThrottleTimer.current);
            streamingThrottleTimer.current = null;
          }
          if (streamingRef.current.trim().length > 0) {
            streamingFinalizedRef.current = true;
            push('assistant', streamingRef.current);
          }
          streamingRef.current = '';
          streamingPreviewRef.current = '';
          setStreamingPreview('');
          setBusy(false);
          setActiveTools([]);
          break;
        default:
          break;
      }
    });

    const offApproval = bridge.onRequest((request) => {
      setApprovalPreviewPage(0);
      setHighestReviewedPreviewPage(0);
      setApproval(request);
    });

    push('banner', `v${VERSION}`);
    push('notice', '输入消息开始，或输入 / 查看命令');
    // 没有 Key 时直接给动作入口：只说"未配置"用户还得猜怎么配
    if (!runtime.config.model.apiKey) {
      push(
        'notice',
        `未检测到 API Key：输入 /connect 走向导，或 /key <API Key> 直接填写；` +
          `也可以在 shell 里 export ${currentApiKeyEnv(runtime)}=...`,
      );
    }

    return () => {
      offEvent();
      offApproval();
      // 组件卸载时清理流式输出节流定时器
      if (streamingThrottleTimer.current) {
        clearTimeout(streamingThrottleTimer.current);
        streamingThrottleTimer.current = null;
      }
    };
  }, [agent, bridge, push, runtime]);

  /* ---------------- 模型切换 ---------------- */

  const switchModel = useCallback(
    (name: string) => {
      try {
        const result = applyModelSwitch(runtime, name);
        setModelName(result.model);
        push('notice', `已切换模型: ${result.model} @ ${result.baseUrl}`);
        push(
          'notice',
          result.saved
            ? `已写入配置文件 ${result.savedPath ?? ''}，下次启动保持该模型`.replace('  ', ' ')
            : '未找到可写的配置文件，本次切换仅在当前会话生效',
        );
        if (!result.keyReady) {
          push(
            'notice',
            `该模型需要 ${result.apiKeyEnv ?? 'API Key'}：输入 /key <API Key> 填一个（换提供方后旧 Key 不沿用）`,
          );
        }
      } catch (err) {
        push('error', `切换模型失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [push, runtime],
  );

  /* ---------------- /connect 流程 ---------------- */

  const finishConnect = useCallback(
    async (params: { provider: string; baseUrl: string; apiKey: string; model: string }) => {
      const { provider, baseUrl, apiKey, model } = params;
      setConnecting(true);
      push('notice', `正在测试 ${model} @ ${baseUrl} ...`);
      const result = await testConnectivity({ baseUrl, apiKey, model });
      if (!result.ok) {
        push('error', `连通性测试失败：${result.reason}${result.detail ? `（${result.detail}）` : ''}`);
        setConnecting(false);
        return;
      }

      const preset = PROVIDERS[provider];
      const envName = preset?.apiKeyEnv ?? 'FORGEX_API_KEY';
      const persisted = persistApiKey(envName, apiKey);
      // 当前进程立即可用，无需重开终端
      process.env[envName] = apiKey;

      const configPath = runtime.configPath ?? defaultConfigPath();
      try {
        saveConnectionConfig(configPath, readExistingConfig(configPath), {
          baseUrl,
          model,
          envName,
          ...(preset ? { contextWindow: preset.contextWindow, maxOutputTokens: preset.maxOutputTokens } : {}),
        });
      } catch (err) {
        push('error', `配置写入失败: ${err instanceof Error ? err.message : String(err)}`);
      }

      const next: ModelConfig = {
        ...runtime.config.model,
        protocol: preset?.protocol ?? 'openai-compatible',
        baseUrl,
        model,
        apiKey,
        // 与刚写进配置的 apiKeyEnv 对齐：否则本次会话里再执行 /key 会按旧名字落盘
        apiKeyEnv: envName,
        ...(preset ? { contextWindow: preset.contextWindow, maxOutputTokens: preset.maxOutputTokens } : {}),
      };
      try {
        agent.setProvider(runtime.createProvider(next));
        runtime.config.model = next;
        setModelName(model);
      } catch (err) {
        push('error', `切换 Provider 失败: ${err instanceof Error ? err.message : String(err)}`);
      }

      push(
        'notice',
        `已连接 ${model}（${result.latencyMs}ms）| Key ${maskKey(apiKey)} | ` +
          (persisted.ok ? `${envName} 已持久化（${persisted.hint}）` : `需手动设置：${persisted.hint}`),
      );
      setConnecting(false);
    },
    [agent, push, runtime],
  );

  const advanceWizard = useCallback(
    async (text: string) => {
      if (!wizard) return;
      switch (wizard.step) {
        case 'provider': {
          const provider = resolveProvider(text);
          push('notice', `提供方: ${PROVIDERS[provider]?.name ?? provider}`);
          setWizard({ step: 'baseUrl', provider });
          return;
        }
        case 'baseUrl': {
          const baseUrl = text || PROVIDERS[wizard.provider]?.defaultBaseUrl || '';
          if (!baseUrl) {
            push('error', 'baseUrl 不能为空');
            return;
          }
          setWizard({ step: 'apiKey', provider: wizard.provider, baseUrl });
          return;
        }
        case 'apiKey': {
          if (!text) {
            push('error', 'API Key 不能为空');
            return;
          }
          setWizard({ step: 'model', provider: wizard.provider, baseUrl: wizard.baseUrl, apiKey: text });
          return;
        }
        case 'model': {
          const model = text || PROVIDERS[wizard.provider]?.defaultModel || '';
          if (!model) {
            push('error', '模型名不能为空');
            return;
          }
          const { provider, baseUrl, apiKey } = wizard;
          setWizard(null);
          await finishConnect({ provider, baseUrl, apiKey, model });
          return;
        }
        case 'pickModel': {
          setWizard(null);
          if (!text) {
            push('notice', '已取消模型切换');
            return;
          }
          const index = Number(text);
          const preset =
            Number.isInteger(index) && index >= 1 && index <= MODEL_PRESETS.length
              ? MODEL_PRESETS[index - 1]
              : undefined;
          switchModel(preset ? preset.model : text);
          return;
        }
        default:
          return;
      }
    },
    [finishConnect, push, switchModel, wizard],
  );

  /* ---------------- 权限模式 ---------------- */

  /**
   * Shift+Tab：循环权限模式。
   *
   * 处于计划模式时先退出计划模式，回到进入前的权限；而不是在 readonly 上继续叠一层——
   * 否则用户按一下看到 readonly→standard 变化、再按又回到 readonly，容易误判"没生效"。
   */
  const cyclePermissionMode = useCallback(() => {
    if (agent.isPlanMode) {
      agent.setPlanMode(false);
    } else {
      agent.setPermissionMode(nextPermissionMode(agent.permissionMode));
    }
    setPlanMode(agent.isPlanMode);
    setMode(agent.permissionMode);
  }, [agent]);

  /* ---------------- API Key 更新 ---------------- */

  /**
   * 落盘 Key 并立刻验一次连通性。
   * `/key <sk-...>` 与 `/key`（隐藏输入）共用这一条路径，避免两处行为分叉。
   */
  const applyKey = useCallback(
    (raw: string) => {
      const key = raw.trim();
      if (!key) {
        push('notice', 'API Key 不能为空，已取消');
        return;
      }
      try {
        const result = applyApiKey(runtime, key);
        push('notice', `API Key 已更新（${result.masked}）`);
        push(
          'notice',
          result.saved
            ? `已保存到 ${result.hint}（变量 ${result.envName}），重开会话自动读取`
            : `未能自动保存：${result.hint}`,
        );
        if (!result.configSaved) {
          push('notice', '配置文件写入失败：重启后模型与 baseUrl 可能回到默认值，请检查 ~/.forgex 是否可写');
        }
        // 顺手验一次：Key 打错时当场知道，比等到第一次对话报 401 好
        setConnecting(true);
        void testConnectivity({
          baseUrl: runtime.config.model.baseUrl,
          apiKey: key,
          model: runtime.config.model.model,
        })
          .then((probe) => {
            push(
              probe.ok ? 'notice' : 'error',
              probe.ok
                ? `连通性正常（${probe.latencyMs}ms）`
                : `连通性测试失败：${probe.reason}${probe.detail ? `（${probe.detail}）` : ''}`,
            );
          })
          .finally(() => setConnecting(false));
      } catch (err) {
        push('error', `更新 API Key 失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [push, runtime],
  );

  const runReview = useCallback(
    (command: string, scope: string) => {
      if (busy || connecting) {
        push('notice', '当前任务运行中，结束后再启动代码审查');
        return;
      }

      push('user', command);
      setBusy(true);
      const controller = new AbortController();
      controllerRef.current = controller;

      void agent
        .run(buildReviewPrompt(scope), { signal: controller.signal, allowedTools: REVIEW_TOOLS })
        .then((result) => {
          if (result.reason !== 'completed') {
            push('notice', `代码审查结束：${result.reason}`);
          }
        })
        .catch((err: unknown) => {
          push('error', `代码审查失败：${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => {
          // 清理节流定时器
          if (streamingThrottleTimer.current) {
            clearTimeout(streamingThrottleTimer.current);
            streamingThrottleTimer.current = null;
          }
          if (streamingRef.current.trim().length > 0) {
            streamingFinalizedRef.current = true;
            push('assistant', streamingRef.current);
          }
          streamingRef.current = '';
          streamingPreviewRef.current = '';
          setStreamingPreview('');
          controllerRef.current = null;
          setBusy(false);
          setActiveTools([]);
          setContextTokens(agent.contextTokens());
        });
    },
    [agent, busy, connecting, push],
  );

  /* ---------------- 斜杠命令 ---------------- */

  const switchSession = useCallback((sessionId: string) => {
    if (busy || connecting) {
      push('notice', '当前任务运行中，结束或 Ctrl+C 取消后再切换会话');
      return;
    }
    try {
      agent.switchSession(sessionId);
      setSessionTitle(runtime.store.getSession(agent.sessionId)?.title ?? '未命名会话');
      setContextTokens(agent.contextTokens());
      setModelName(agent.modelName);
      setMode(agent.permissionMode);
      setPlanMode(agent.isPlanMode);
      setMetrics(null);
    } catch (err) {
      push('error', `切换会话失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [agent, busy, connecting, push, runtime]);

  const handleSlash = useCallback(
    (text: string) => {
      const [name = '', ...rest] = text.split(/\s+/);
      const arg = rest.join(' ').trim();

      if (isWorkerHubCommand(text)) {
        void dispatchWorkerHubCommand(runtime, text).then((message) => {
          push('notice', message);
        }).catch((err: unknown) => {
          push('error', `Agent Hub 命令失败：${err instanceof Error ? err.message : String(err)}`);
        });
        return;
      }
      if (isMemoryCommand(text)) {
        void dispatchMemoryCommand(runtime, text).then((message) => {
          push('notice', message);
        }).catch((err: unknown) => {
          push('error', `Memory 命令失败：${err instanceof Error ? err.message : String(err)}`);
        });
        return;
      }

      switch (name) {
        case '/review':
          runReview(text, arg);
          return;
        case '/exit':
        case '/quit':
          exit();
          return;
        case '/help':
          push('notice', [...HELP.split('\n'), ...agent.listExtensionCommands().map((command) => `  /${command.name}  ${command.description}`)].join('\n'));
          return;
        case '/session':
        case '/sessions': {
          if (arg === 'current') {
            push('notice', `当前会话：${runtime.store.getSession(agent.sessionId)?.title ?? '新会话'}`);
            return;
          }
          if (!arg || arg === 'list') {
            if (busy || connecting) {
              push('notice', '当前任务运行中，结束或 Ctrl+C 取消后再切换会话');
              return;
            }
            const sessions = runtime.store.listSessions(Number.MAX_SAFE_INTEGER)
              .filter((item) => item.workspace === workspace)
              .slice(0, 30);
            if (sessions.length === 0) {
              push('notice', '当前工作区暂无历史会话');
              return;
            }
            const currentIndex = sessions.findIndex((item) => item.id === agent.sessionId);
            setSessionPickerIndex(Math.max(0, currentIndex));
            setSessionPickerSessions(sessions);
            return;
          }
          if (busy || connecting) {
            push('notice', '当前任务运行中，结束或 Ctrl+C 取消后再切换会话');
            return;
          }
          if (/^\d+$/.test(arg)) {
            const index = Number(arg) - 1;
            const target = runtime.store.listSessions(Number.MAX_SAFE_INTEGER)
              .filter((item) => item.workspace === workspace)
              .slice(0, 30)[index];
            if (!target) {
              push('error', `会话序号无效：${arg}（输入 /sessions 查看列表）`);
              return;
            }
            switchSession(target.id);
            return;
          }
          switchSession(arg);
          return;
        }
        case '/queue': {
          const items = agent.listQueuedInputs();
          push('notice', items.length === 0
            ? '排队队列为空'
            : items.map((item, index) => `${index + 1}. [${item.mode}] ${item.id}: ${item.text}`).join('\n'));
          return;
        }
        case '/queue-remove': {
          if (!arg) {
            push('error', '用法：/queue-remove <队列项 id>（先用 /queue 查看）');
            return;
          }
          const removed = agent.removeQueuedInput(arg);
          push(removed ? 'notice' : 'error', removed ? `已移除队列项 ${arg}` : `没有找到可移除的队列项 ${arg}`);
          return;
        }
        case '/followup': {
          if (!arg) {
            push('error', '用法：/followup <当前任务完成后执行的指令>');
            return;
          }
          if (!busy) {
            push('notice', '当前没有运行中的任务；请直接发送该指令');
            return;
          }
          const queued = agent.enqueueInput(arg, 'followup');
          push('notice', `已排队 follow-up：${queued.id}`);
          return;
        }
        case '/context': {
          const tokens = agent.contextTokens();
          setContextTokens(tokens);
          const status = agent.rotationStatus();
          push(
            'notice',
            `当前上下文估算: ${tokens} tokens（占用 ${Math.round(status.usageRatio * 100)}%，` +
              `轮换阈值 ${Math.round(status.threshold * 100)}%）\n` +
              (status.lastRotation
                ? `最近轮换: ${status.lastRotation.fromSessionId} → ${status.lastRotation.toSessionId}`
                : '最近轮换: 无'),
          );
          return;
        }
        case '/plan': {
          if (busy) {
            push('notice', '当前任务运行中，结束或 Ctrl+C 取消后再切换计划模式');
            return;
          }
          const next = !agent.isPlanMode;
          agent.setPlanMode(next);
          setPlanMode(next);
          setMode(agent.permissionMode);
          return;
        }
        case '/mode': {
          if (busy) {
            push('notice', '当前任务运行中，结束或 Ctrl+C 取消后再切换权限模式');
            return;
          }
          // 不带参数：打印模式清单与当前值
          if (!arg) {
            setModePickerIndex(Math.max(0, PERMISSION_MODES.indexOf(agent.permissionMode)));
            setModePicker(true);
            return;
          }
          const target = arg.toLowerCase();
          // /mode plan 与 /mode agent 是"计划模式"的显式说法，和 /plan 等价但语义更直观
          if (target === 'plan' || target === 'agent') {
            const wantPlan = target === 'plan';
            if (wantPlan === agent.isPlanMode) {
              push('notice', wantPlan ? '已处于计划模式' : `当前已是执行模式（${agent.permissionMode}）`);
              return;
            }
            agent.setPlanMode(wantPlan);
            setPlanMode(agent.isPlanMode);
            setMode(agent.permissionMode);
            return;
          }
          const parsedMode = parsePermissionMode(arg);
          if (!parsedMode) {
            push('error', `未知权限模式: ${arg}（可选：${permissionModeList()}，或 plan / agent）`);
            return;
          }
          agent.setPermissionMode(parsedMode);
          setPlanMode(agent.isPlanMode);
          setMode(agent.permissionMode);
          return;
        }
        case '/models':
        case '/model': {
          if (busy) {
            push('notice', '当前任务运行中，无法切换模型');
            return;
          }
          if (arg) {
            const [operation, roleOrId, modelId] = arg.split(/\s+/);
            if (operation === 'role') {
              if (!roleOrId) {
                push('error', '用法: /models role <角色> [model-id]');
                return;
              }
              try {
                const result = switchModelRole(runtime, roleOrId, modelId);
                setModelName(result.model);
                push('notice', `已切换 ${result.role} 角色: ${result.modelId} (${result.model})${result.saved ? '（配置已保存）' : '（本次会话生效，配置未保存）'}`);
              } catch (err) {
                push('error', `切换模型角色失败: ${err instanceof Error ? err.message : String(err)}`);
              }
              return;
            }
            if (operation === 'check') {
              if (!roleOrId) {
                push('error', '用法: /models check <model-id>');
                return;
              }
              void checkModelConnectivity(runtime, roleOrId).then((result) => {
                push(result.ok ? 'notice' : 'error', `${roleOrId}: ${result.reason}${result.detail ? `（${result.detail}）` : ''}${result.latencyMs !== undefined ? ` ${result.latencyMs}ms` : ''}`);
              }).catch((err: unknown) => push('error', `模型检查失败: ${err instanceof Error ? err.message : String(err)}`));
              return;
            }
            switchModel(arg);
            return;
          }
          if (runtime.config.models.some((model) => model.id !== 'legacy-default')) {
            push('notice', formatConfiguredModels(runtime));
            return;
          }
          setWizardSelectionIndex(Math.max(0, MODEL_PRESETS.findIndex((preset) => preset.model === modelName)));
          setWizard({ step: 'pickModel' });
          return;
        }
        case '/key': {
          if (busy) {
            push('notice', '当前任务运行中，无法更新 API Key');
            return;
          }
          const envName = currentApiKeyEnv(runtime);
          if (!arg) {
            // 不带参数不再只是打印用法：直接进入隐藏输入态，避免 Key 明文留在屏幕/历史里
            setKeyEntry(true);
            push(
              'notice',
              [
                `API Key 状态：${runtime.config.model.apiKey ? '已配置' : '未配置'}（环境变量 ${envName}）`,
                '请输入 API Key（输入内容以 • 显示），回车确认，Esc 取消',
                '也可以直接 /key <API Key>，或 /connect 走完整向导',
              ].join('\n'),
            );
            return;
          }
          applyKey(arg);
          return;
        }
        case '/connect': {
          if (busy) {
            push('notice', '当前任务运行中，无法重新连接');
            return;
          }
          setWizardSelectionIndex(0);
          setWizard({ step: 'provider' });
          return;
        }
        default:
          if (name.startsWith('/')) {
            void agent.executeExtensionCommand(name.slice(1), arg).then((handled) => {
              if (!handled) push('error', `未知命令: ${name}（输入 /help 查看）`);
            }).catch((err: unknown) => push('error', `扩展命令失败：${err instanceof Error ? err.message : String(err)}`));
          } else {
            push('error', `未知命令: ${name}（输入 /help 查看）`);
          }
      }
    },
    [agent, applyKey, busy, connecting, exit, push, runReview, runtime, switchModel, switchSession, workspace],
  );

  const rememberCommand = useCallback((text: string) => {
    const command = text.trim();
    const name = command.match(/^\/[^\s]+/)?.[0]?.toLowerCase();
    if (!name || name === '/key') return;
    setCommandHistory((previous) => {
      if (previous[previous.length - 1] === command) return previous;
      return [...previous, command].slice(-50);
    });
    commandHistoryDraftRef.current = '';
    setCommandHistoryIndex(-1);
  }, []);

  const submit = useCallback(() => {
    const text = input.trim();
    if (keyEntry) {
      setInput('');
      setCursor(0);
      setKeyEntry(false);
      applyKey(text);
      return;
    }
    if (wizard) {
      setInput('');
      setCursor(0);
      if (wizard.step === 'provider') {
        void advanceWizard(PROVIDERS_KEYS[wizardSelectionIndex] ?? PROVIDERS_KEYS[0] ?? 'deepseek');
      } else if (wizard.step === 'pickModel') {
        void advanceWizard(String(wizardSelectionIndex + 1));
      } else {
        void advanceWizard(text);
      }
      return;
    }
    if (!text) return;
    if (text.startsWith('/') && !text.includes('\n')) {
      rememberCommand(text);
      setInput('');
      setCursor(0);
      handleSlash(text);
      return;
    }
    if (busy) {
      const queued = agent.enqueueInput(text, 'steer');
      setInput('');
      setCursor(0);
      push('notice', `已排队 steering：${queued.id}（当前工具批次结束后生效）`);
      return;
    }
    if (connecting) return;

    setInput('');
    setCursor(0);
    push('user', text);
    setBusy(true);
    const controller = new AbortController();
    controllerRef.current = controller;
    editedThisTurnRef.current = false;

    void agent
      .run(text, { signal: controller.signal })
      .then(async (result) => {
        if (result.reason !== 'completed') {
          push('notice', `本轮结束：${result.reason}`);
          return;
        }
        // 本轮改动过源码 → 确定性验证；失败交给同一 Agent 定点修复一次后重跑门禁。
        const verifyMode = runtime.config.verification.chat;
        if (verifyMode === 'off' || !editedThisTurnRef.current) return;
        try {
          await runChatVerification({
            // TUI 无法在回合中弹交互式询问，confirm 在这里按 auto 处理。
            mode: verifyMode === 'confirm' ? 'auto' : verifyMode,
            signal: controller.signal,
            task: text,
            workspace,
            sessionId: agent.sessionId,
            gate: new ProductionQualityGate(runtime),
            repairTurn: (prompt) => agent.run(prompt, { signal: controller.signal }).then((r) => ({ reason: r.reason })),
            ...(runtime.config.verification.reviewOnPass
              ? {
                  review: () =>
                    agent
                      .run(buildReviewPrompt('本轮自动验证相关的改动'), { signal: controller.signal, allowedTools: REVIEW_TOOLS })
                      .then((r) => ({ reason: r.reason })),
                }
              : {}),
            log: (line) => push('notice', line.trim()),
          });
        } catch (err) {
          push('error', `验证执行异常：${err instanceof Error ? err.message : String(err)}`);
        }
      })
      .catch((err: unknown) => {
        push('error', err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        // 清理节流定时器
        if (streamingThrottleTimer.current) {
          clearTimeout(streamingThrottleTimer.current);
          streamingThrottleTimer.current = null;
        }
        if (streamingRef.current.trim().length > 0) {
          streamingFinalizedRef.current = true;
          push('assistant', streamingRef.current);
        }
        streamingRef.current = '';
        streamingPreviewRef.current = '';
        setStreamingPreview('');
        controllerRef.current = null;
        setBusy(false);
        setActiveTools([]);
        setContextTokens(agent.contextTokens());
      });
    setSessionTitle(runtime.store.getSession(agent.sessionId)?.title ?? '新会话');
  }, [advanceWizard, agent, applyKey, busy, connecting, handleSlash, input, keyEntry, push, rememberCommand, runtime, wizard, wizardSelectionIndex, workspace]);

  /* ---------------- 输入编辑 ---------------- */

  const editInput = useCallback(
    (char: string, key: EditKeyState): boolean => {
      const next = applyInputKey({ text: input, cursor }, char, key);
      if (!next) return false;
      if (next.text !== input) {
        if (commandHistoryIndex >= 0) {
          commandHistoryDraftRef.current = next.text;
          setCommandHistoryIndex(-1);
        }
        setInput(next.text);
      }
      if (next.cursor !== cursor) setCursor(next.cursor);
      return true;
    },
    [commandHistoryIndex, cursor, input],
  );

  const navigateCommandHistory = useCallback((direction: -1 | 1): boolean => {
    if (commandHistory.length === 0) return false;
    if (direction < 0) {
      if (commandHistoryIndex < 0) commandHistoryDraftRef.current = input;
      const nextIndex = commandHistoryIndex < 0
        ? commandHistory.length - 1
        : Math.max(0, commandHistoryIndex - 1);
      const value = commandHistory[nextIndex]!;
      setCommandHistoryIndex(nextIndex);
      setInput(value);
      setCursor(Array.from(value).length);
      return true;
    }

    if (commandHistoryIndex < 0) return false;
    const nextIndex = commandHistoryIndex + 1;
    if (nextIndex >= commandHistory.length) {
      const draft = commandHistoryDraftRef.current;
      commandHistoryDraftRef.current = '';
      setCommandHistoryIndex(-1);
      setInput(draft);
      setCursor(Array.from(draft).length);
      return true;
    }

    const value = commandHistory[nextIndex]!;
    setCommandHistoryIndex(nextIndex);
    setInput(value);
    setCursor(Array.from(value).length);
    return true;
  }, [commandHistory, commandHistoryIndex, input]);

  /* ---------------- 键盘 ---------------- */

  const availableCommands = [
    ...COMMANDS,
    ...agent.listExtensionCommands().map((command) => ({ name: `/${command.name}`, desc: command.description })),
  ];
  const matchingCommands = !wizard && !keyEntry && !busy && !connecting && input.startsWith('/') && !input.includes(' ')
    && !input.includes('\n')
    ? availableCommands.filter((command) => command.name.startsWith(input.toLowerCase()))
    : [];
  const exactCommand = matchingCommands.find((command) => command.name.toLowerCase() === input.toLowerCase());
  const palette = exactCommand
    ? [exactCommand, ...matchingCommands.filter((command) => command !== exactCommand)]
    : matchingCommands;
  // Leave room for the composer and status line. Ink clears the whole terminal
  // whenever its dynamic frame reaches the terminal height, so an unbounded
  // slash palette causes a visible flash on common 24-row terminals.
  const maxPaletteItems = Math.max(0, Math.min(8, height - 11));
  const paletteStart = maxPaletteItems > 0
    ? Math.min(Math.max(0, paletteIndex - maxPaletteItems + 1), Math.max(0, palette.length - maxPaletteItems))
    : 0;
  const visiblePalette = palette.slice(paletteStart, paletteStart + maxPaletteItems);
  const paletteNameWidth = Math.max(10, ...palette.map((command) => stringWidth(command.name)));
  const selectedPalette = palette[Math.min(paletteIndex, Math.max(0, palette.length - 1))];
  const approvalPages = useMemo(() => approval
    ? paginateApprovalPreview(approval.preview ?? '', Math.max(2, width - 18), Math.max(1, Math.min(8, height - 12)))
    : [], [approval, height, width]);
  const visibleApprovalPage = Math.min(approvalPreviewPage, Math.max(0, approvalPages.length - 1));

  useEffect(() => {
    if (!approval) return;
    setApprovalPreviewPage(0);
    setHighestReviewedPreviewPage(0);
    setApprovalChoice(1);
  }, [approval?.id, height, width]);

  useEffect(() => {
    setPaletteIndex(0);
  }, [input]);

  useInput((char, key) => {
    // 审批优先：此时普通输入被屏蔽
    if (approval) {
      if (approval.previewMustBeReviewed && key.downArrow) {
        const nextPage = Math.min(visibleApprovalPage + 1, approvalPages.length - 1);
        setApprovalPreviewPage(nextPage);
        setHighestReviewedPreviewPage((highest) => Math.max(highest, nextPage));
        return;
      }
      if (approval.previewMustBeReviewed && key.upArrow) {
        setApprovalPreviewPage(Math.max(0, visibleApprovalPage - 1));
        return;
      }
      if (key.leftArrow || key.rightArrow) {
        setApprovalChoice((choice) => (choice === 0 ? 1 : 0));
        return;
      }
      if (!approval.previewMustBeReviewed && (key.upArrow || key.downArrow)) {
        setApprovalChoice((choice) => (choice === 0 ? 1 : 0));
        return;
      }
      if (key.return && approvalChoice === 0) {
        if (approval.previewMustBeReviewed && highestReviewedPreviewPage < approvalPages.length - 1) {
          push('notice', '完整审批预览尚未逐页查看；请用 ↓ 继续、↑ 返回，然后再批准');
          return;
        }
        setApproval(null);
        bridge.respond(true);
        push('notice', '已批准');
        return;
      }
      if (key.escape || (key.return && approvalChoice === 1)) {
        setApproval(null);
        bridge.respond(false);
        push('notice', '已拒绝');
        return;
      }
      if (key.ctrl && char === 'c') {
        bridge.cancel();
        setApproval(null);
        push('notice', '已取消审批（按拒绝处理）');
      }
      return;
    }

    if (sessionPickerSessions) {
      if (key.upArrow || key.downArrow) {
        setSessionPickerIndex((index) => (index + (key.downArrow ? 1 : -1) + sessionPickerSessions.length) % sessionPickerSessions.length);
        return;
      }
      if (key.escape || (key.ctrl && char === 'c')) {
        setSessionPickerSessions(null);
        return;
      }
      if (key.return) {
        const selected = sessionPickerSessions[sessionPickerIndex];
        setSessionPickerSessions(null);
        if (selected) switchSession(selected.id);
        return;
      }
      return;
    }

    if (key.ctrl && char === 'c') {
      if (wizard) {
        setWizard(null);
        setInput('');
        setCursor(0);
        push('notice', '已取消向导');
      } else if (busy && controllerRef.current) {
        controllerRef.current.abort();
        push('notice', '已请求取消当前任务…');
      } else {
        exit();
      }
      return;
    }

    if (modePicker) {
      if (key.upArrow || key.downArrow) {
        setModePickerIndex((index) => (index + (key.downArrow ? 1 : -1) + PERMISSION_MODES.length) % PERMISSION_MODES.length);
        return;
      }
      if (key.escape) {
        setModePicker(false);
        return;
      }
      if (key.return) {
        if (busy || connecting) {
          push('notice', '当前任务运行中，结束或 Ctrl+C 取消后再切换权限模式');
          setModePicker(false);
          return;
        }
        const selectedMode = PERMISSION_MODES[modePickerIndex]!;
        agent.setPermissionMode(selectedMode);
        setMode(agent.permissionMode);
        setPlanMode(agent.isPlanMode);
        setModePicker(false);
        push('notice', `权限模式已切换为 ${selectedMode}`);
        return;
      }
      return;
    }

    if (wizard) {
      if (key.upArrow || key.downArrow) {
        const optionCount = wizard.step === 'provider' ? PROVIDERS_KEYS.length : wizard.step === 'pickModel' ? MODEL_PRESETS.length : 0;
        if (optionCount > 0) {
          setWizardSelectionIndex((index) => (index + (key.downArrow ? 1 : -1) + optionCount) % optionCount);
          return;
        }
      }
      if (key.return) {
        submit();
        return;
      }
      if (key.escape) {
        setWizard(null);
        setInput('');
        setCursor(0);
        push('notice', '已取消向导');
        return;
      }
      if (wizard.step === 'provider' || wizard.step === 'pickModel') return;
      editInput(char, key);
      return;
    }

    // `/key` 的隐藏输入态：Enter 提交、Esc 取消，其余按键照常编辑
    if (keyEntry) {
      if (key.return) {
        submit();
        return;
      }
      if (key.escape) {
        setKeyEntry(false);
        setInput('');
        setCursor(0);
        push('notice', '已取消，API Key 保持不变');
        return;
      }
      editInput(char, key);
      return;
    }

    // Shift+Tab 循环权限模式。必须放在命令面板分支之前：
    // 面板打开时普通 Tab 被用来补全命令，Shift+Tab 若排在后面就永远轮不到。
    if (key.tab && key.shift) {
      if (busy || connecting) {
        push('notice', '当前任务运行中，结束或 Ctrl+C 取消后再切换权限模式');
        return;
      }
      cyclePermissionMode();
      return;
    }

    if (connecting) return;

    // Empty input behaves like a shell prompt. Once a history entry is loaded,
    // keep navigation ahead of the slash palette that the recalled command opens.
    if (!keyEntry && (commandHistoryIndex >= 0 || input.length === 0) && (key.upArrow || key.downArrow)) {
      if (navigateCommandHistory(key.downArrow ? 1 : -1)) return;
    }

    if (palette.length > 0) {
      if (key.upArrow) {
        setPaletteIndex((index) => (index - 1 + palette.length) % palette.length);
        return;
      }
      if (key.downArrow) {
        setPaletteIndex((index) => (index + 1) % palette.length);
        return;
      }
      if (key.tab && selectedPalette) {
        setInput(`${selectedPalette.name} `);
        setCursor(selectedPalette.name.length + 1);
        return;
      }
      if (key.return && !key.shift && selectedPalette && input !== selectedPalette.name) {
        setInput(selectedPalette.name);
        setCursor(selectedPalette.name.length);
        return;
      }
      if (key.escape) {
        setInput('');
        setCursor(0);
        return;
      }
    }

    if (key.return) {
      if (key.shift) {
        editInput('\n', {});
        return;
      }
      submit();
      return;
    }
    if (key.upArrow || key.downArrow) {
      setCursor(moveCursorVertically(input, cursor, key.downArrow ? 1 : -1));
      return;
    }
    editInput(char, key);
  });

  /* ---------------- 渲染 ---------------- */

  const modeLabel = planMode ? 'plan' : mode;
  const modeColor = planMode || mode === 'readonly' ? THEME.warning : mode === 'yolo' ? THEME.error : THEME.muted;
  const cwd = truncateMiddle(shortenHome(workspace), Math.max(16, Math.min(48, width - 52)));
  const visibleStreamingPreview = renderStreamingPreview(streamingPreview, streamingPreviewRows, streamingPreviewWidth);

  return (
    <Box flexDirection="column">
      <Static key={lineEpoch} items={pendingLines}>
        {(line) => <LineView key={line.id} line={line} />}
      </Static>

      {activeTools.map((tool) => (
        <Box key={tool.callId} paddingLeft={2}>
          <AnimatedSpinner />
          <Text bold>{tool.name}</Text>
          {tool.detail ? <Text dimColor>  {tool.detail}</Text> : null}
        </Box>
      ))}
      {queuedInputs.length > 0 ? (
        <Box paddingLeft={2}>
          <Text color={THEME.warning}>排队输入 {queuedInputs.length} 条</Text>
          <Text dimColor> · {queuedInputs.map((item) => `${item.mode}: ${item.text}`).join(' | ')}</Text>
        </Box>
      ) : null}

      {/* 收尾标记为 true 时，内容已由 <Static> 承接，跳过流式块以避免中间帧空白/重影 */}
      {visibleStreamingPreview.length > 0 && !streamingFinalizedRef.current ? (
        <Box marginTop={1}>
          <Text color={THEME.brand}>◆ </Text>
          <Box flexDirection="column" flexGrow={1}>
            {visibleStreamingPreview.split('\n').map((line, index) => (
              <Text key={index} wrap="truncate-end">{line || ' '}</Text>
            ))}
          </Box>
        </Box>
      ) : null}

      {approval ? (
        <ApprovalPanel
          approval={approval}
          page={approvalPages[visibleApprovalPage] ?? []}
          pageNumber={visibleApprovalPage + 1}
          pageCount={approvalPages.length}
          fullyReviewed={!approval.previewMustBeReviewed || highestReviewedPreviewPage >= approvalPages.length - 1}
          selectedChoice={approvalChoice}
          width={panelWidth}
        />
      ) : wizard ? (
        <WizardPanel wizard={wizard} input={input} cursor={cursor} modelName={modelName} selectedIndex={wizardSelectionIndex} width={panelWidth} />
      ) : (
        <>
          {sessionPickerSessions ? (
            <SessionPickerPanel
              sessions={sessionPickerSessions}
              selectedIndex={sessionPickerIndex}
              currentSessionId={agent.sessionId}
              width={panelWidth}
              height={height}
            />
          ) : modePicker ? <ModePicker selectedIndex={modePickerIndex} current={mode} width={panelWidth} /> : null}
          {visiblePalette.length > 0 ? (
            <CommandPalette
              commands={visiblePalette}
              selected={selectedPalette}
              offset={paletteStart}
              total={palette.length}
              nameWidth={paletteNameWidth}
              width={panelWidth}
            />
          ) : null}
          <Box
            marginTop={1}
            width={panelWidth}
            borderStyle="round"
            borderColor={busy || connecting ? THEME.muted : THEME.accent}
            paddingX={1}
            flexDirection="column"
          >
            {input.length === 0 ? (
              <Box>
                <Text color={THEME.accent} bold>❯ </Text>
                {busy || connecting ? null : <Text inverse> </Text>}
                <Text dimColor wrap="truncate-end">
                  {keyEntry
                    ? '输入 API Key（已隐藏），回车确认 / Esc 取消'
                    : busy
                      ? '运行中，Ctrl+C 取消'
                      : connecting
                        ? '连接中…'
                        : `${sessionTitle} · 输入消息 · Enter 发送 · Shift+Enter 换行 · ↑/↓ 命令历史`}
                </Text>
              </Box>
            ) : (
              renderComposerInput(input, cursor, keyEntry, Math.max(1, panelWidth - 7), height)
            )}
          </Box>
        </>
      )}

      <Box marginTop={1}>
        <Text wrap="truncate-end">
          {busy || connecting ? (
            <AnimatedSpinner />
          ) : (
            <Text color={THEME.accent}>◆ </Text>
          )}
          <Text color={THEME.accent} bold>
            {modelName}
          </Text>
          <Text dimColor>  ·  </Text>
          <Text color={modeColor}>{modeLabel}</Text>
          {/* 空闲时提示 Shift+Tab 可切模式：按钮式 UI 没有的地方，只能靠状态栏自解释 */}
          {busy || connecting ? null : <Text dimColor> ⇧⇥</Text>}
          <Text dimColor>  ·  ctx {formatTokens(contextTokens)}</Text>
          {metrics ? (
            <>
              <Text dimColor>  ·  </Text>
              <Text color={THEME.muted}>↑{formatTokens(metrics.promptTokens)}</Text>
              {(metrics.cachedPromptTokens ?? 0) > 0 || (metrics.cacheCreationPromptTokens ?? 0) > 0 ? (
                <Text color={THEME.muted}>
                  {' '}cache {formatTokens(metrics.cachedPromptTokens ?? 0)} ({Math.round((metrics.cachedPromptTokens ?? 0) / Math.max(1, metrics.promptTokens) * 100)}%)
                  {(metrics.cacheCreationPromptTokens ?? 0) > 0 ? ` / write ${formatTokens(metrics.cacheCreationPromptTokens ?? 0)}` : ''}
                </Text>
              ) : null}
              <Text dimColor> </Text>
              <Text color={THEME.muted}>↓{formatTokens(metrics.completionTokens)}</Text>
            </>
          ) : null}
          <Text dimColor>  ·  {cwd}</Text>
        </Text>
      </Box>
    </Box>
  );
}

/* ------------------------------------------------------------------ */
/* 组件                                                                */
/* ------------------------------------------------------------------ */

/** 动画状态限制在 spinner 子组件内，避免每帧都重绘整个 TUI。 */
function AnimatedSpinner(): React.ReactElement {
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => {
      setFrame((current) => (current + 1) % SPINNER.length);
    }, 120);
    return () => clearInterval(timer);
  }, []);

  return <Text color={THEME.accent}>{SPINNER[frame]} </Text>;
}

function LineView({ line }: { line: Line }): React.ReactElement {
  switch (line.kind) {
    case 'banner':
      return (
        <Box flexDirection="column" marginBottom={1}>
          <Text>
            <Text color={THEME.brand} bold>
              ◆ ForgeX
            </Text>
            <Text dimColor>  {line.text}</Text>
          </Text>
          <Text dimColor>会话式 Coding Agent</Text>
        </Box>
      );
    case 'user':
      return (
        <Box marginTop={1}>
          <Text color={THEME.accent} bold>
            ❯{' '}
          </Text>
          <Box flexDirection="column" flexGrow={1}>
            <Text bold>{line.text}</Text>
          </Box>
        </Box>
      );
    case 'assistant':
      return (
        <Box marginTop={1}>
          <Text color={THEME.brand}>◆ </Text>
          <Box flexDirection="column" flexGrow={1}>
            <RichText text={line.text} />
          </Box>
        </Box>
      );
    case 'tool':
      return (
        <Box paddingLeft={2} flexDirection="column">
          <Text>
            <Text color={line.status === 'fail' ? THEME.error : THEME.success}>
              {line.status === 'fail' ? '✗ ' : '⏺ '}
            </Text>
            <Text bold>{line.text}</Text>
            {line.detail ? (
              <Text color={line.status === 'fail' ? THEME.error : undefined} dimColor={line.status !== 'fail'}>
                {'  '}{line.detail}
              </Text>
            ) : null}
          </Text>
          {line.fileChanges && fileChangeRows(line.fileChanges, line.text === 'apply_workspace_edit').map((row, index) => (
            <Text key={index} wrap="truncate-end" dimColor={row.tone === 'equal'} bold={row.tone === 'header'}
              color={row.tone === 'add' ? THEME.success : row.tone === 'del' ? THEME.error : undefined}>
              {'  '}{row.text}
            </Text>
          ))}
        </Box>
      );
    case 'error':
      return (
        <Box flexDirection="column" paddingLeft={2}>
          {line.text.split('\n').map((part, index) => (
            <Text key={index} color={THEME.error}>
              {index === 0 ? '✗ ' : '  '}
              {part}
            </Text>
          ))}
        </Box>
      );
    case 'notice':
    default:
      return (
        <Box flexDirection="column" paddingLeft={2}>
          {line.text.split('\n').map((part, index) => (
            <Text key={index} dimColor>
              {index === 0 ? 'ℹ ' : '  '}
              {part}
            </Text>
          ))}
        </Box>
      );
  }
}

function CommandPalette({
  commands,
  selected,
  offset,
  total,
  nameWidth,
  width,
}: {
  commands: Array<{ name: string; desc: string }>;
  selected: { name: string; desc: string } | undefined;
  offset: number;
  total: number;
  nameWidth: number;
  width: number;
}): React.ReactElement {
  return (
    <Box flexDirection="column" marginTop={1} width={Math.max(1, width)} borderStyle="round" borderColor={THEME.muted} paddingX={1}>
      {commands.map((command) => {
        const active = command.name === selected?.name;
        return (
          <Box key={command.name}>
            <Text color={active ? THEME.accent : THEME.muted}>{active ? '❯ ' : '  '}</Text>
            <Text color={active ? THEME.accent : undefined} bold={active}>
              {command.name}{' '.repeat(Math.max(0, nameWidth - stringWidth(command.name)))}{'  '}
            </Text>
            <Text dimColor wrap="truncate-end">{command.desc}</Text>
          </Box>
        );
      })}
      <Text dimColor>↑/↓ 选择 · {offset + 1}-{offset + commands.length}/{total} · Tab 补全 · Enter 运行 · Esc 清空</Text>
    </Box>
  );
}

function ApprovalPanel({
  approval,
  page,
  pageNumber,
  pageCount,
  fullyReviewed,
  selectedChoice,
  width,
}: {
  approval: ApprovalRequest;
  page: ReturnType<typeof paginateApprovalPreview>[number];
  pageNumber: number;
  pageCount: number;
  fullyReviewed: boolean;
  selectedChoice: number;
  width: number;
}): React.ReactElement {
  return (
    <Box marginTop={1} width={Math.max(1, width)} flexDirection="column" borderStyle="round" borderColor={THEME.warning} paddingX={1}>
      <Box>
        <Text color={THEME.warning} bold>
          ⚠ 需要审批
        </Text>
        <Text dimColor>  {approval.tool}</Text>
        <Text color={riskColor(approval.riskLevel)}>  {approval.riskLevel}</Text>
      </Box>
      <Text>{approval.reason}</Text>
      {approval.preview ? (
        <Box flexDirection="column">
          {approval.previewMustBeReviewed ? <Text color={THEME.warning}>完整预览 {pageNumber}/{pageCount} · {fullyReviewed ? '已逐页查看' : '使用 ↓ 继续、↑ 返回；看完后才可批准'}</Text> : null}
          {page.map((line, index) => (
            <Text key={`${pageNumber}-${index}`} dimColor={!line.continuesPrevious} wrap="wrap">
              {line.continuesPrevious ? '↪ ' : ''}{line.text || ' '}
            </Text>
          ))}
        </Box>
      ) : null}
      <Box marginTop={1}>
        <Text color={selectedChoice === 0 ? THEME.success : THEME.muted} inverse={selectedChoice === 0}> 批准 </Text>
        <Text>  </Text>
        <Text color={selectedChoice === 1 ? THEME.error : THEME.muted} inverse={selectedChoice === 1}> 拒绝 </Text>
        <Text dimColor>  ←/→ 选择 · Enter 确认当前选项 · Esc 拒绝</Text>
      </Box>
    </Box>
  );
}

function WizardPanel({
  wizard,
  input,
  cursor,
  modelName,
  selectedIndex,
  width,
}: {
  wizard: WizardStep;
  input: string;
  cursor: number;
  modelName: string;
  selectedIndex: number;
  width: number;
}): React.ReactElement {
  const showList = wizard.step === 'pickModel' || wizard.step === 'provider';
  return (
    <Box marginTop={1} width={Math.max(1, width)} flexDirection="column" borderStyle="round" borderColor={THEME.accent} paddingX={1}>
      <Box>
        <Text color={THEME.accent} bold>
          {wizardTitle(wizard)}
        </Text>
        <Text dimColor>  Esc 取消</Text>
      </Box>

      {wizard.step === 'pickModel' ? <ModelPicker current={modelName} selectedIndex={selectedIndex} /> : null}
      {wizard.step === 'provider' ? <ProviderPicker selectedIndex={selectedIndex} /> : null}

      {!showList ? (
        <Box marginTop={0} flexDirection="column">
          <Text color={THEME.accent}>{wizardPrompt(wizard)}</Text>
          <Box>
            <Text color={THEME.accent} bold>❯{' '}</Text>
            {input.length === 0 ? (
              <><Text inverse> </Text><Text dimColor>{wizardPlaceholder(wizard)}</Text></>
            ) : renderInput(input, cursor, wizard.step === 'apiKey', Math.max(1, width - 16))}
          </Box>
        </Box>
      ) : null}
      <Text dimColor>{wizardHint(wizard)}</Text>
    </Box>
  );
}

function ModelPicker({ current, selectedIndex }: { current: string; selectedIndex: number }): React.ReactElement {
  return (
    <Box flexDirection="column" marginTop={1}>
      {MODEL_PRESETS.map((preset, index) => {
        const active = index === selectedIndex;
        const isCurrent = preset.model === current;
        return (
          <Box key={preset.model}>
            <Text color={active ? THEME.accent : THEME.muted}>{active ? '❯ ' : '  '}</Text>
            <Text bold={active} inverse={active}>
              {preset.model}
            </Text>
            <Text dimColor>  {preset.label}{isCurrent ? ' · 当前' : ''}</Text>
          </Box>
        );
      })}
    </Box>
  );
}

function ProviderPicker({ selectedIndex }: { selectedIndex: number }): React.ReactElement {
  return (
    <Box flexDirection="column" marginTop={1}>
      {PROVIDERS_KEYS.map((key, index) => {
        const preset = PROVIDERS[key]!;
        return (
          <Box key={key}>
            <Text color={index === selectedIndex ? THEME.accent : THEME.muted}>{index === selectedIndex ? '❯ ' : '  '}</Text>
            <Text bold={index === selectedIndex} inverse={index === selectedIndex}>
              {preset.name}
            </Text>
            <Text dimColor>  {preset.defaultBaseUrl}</Text>
          </Box>
        );
      })}
    </Box>
  );
}

/** Renders the Markdown blocks commonly produced in agent replies. */
function RichText({ text }: { text: string }): React.ReactElement {
  const nodes: React.ReactNode[] = [];
  const lines = text.split('\n');
  const tableContinuationLines = new Set<number>();
  let inCode = false;
  let language = '';

  lines.forEach((line, index) => {
    if (tableContinuationLines.has(index)) return;
    const fence = line.trimStart().match(/^```(.*)$/);
    if (fence) {
      if (!inCode) {
        inCode = true;
        language = fence[1]?.trim() ?? '';
        nodes.push(
          <Text key={index} dimColor>
            ┌─ {language || 'code'}
          </Text>,
        );
      } else {
        inCode = false;
        language = '';
        nodes.push(
          <Text key={index} dimColor>
            └─
          </Text>,
        );
      }
      return;
    }
    if (inCode) {
      nodes.push(
        <Box key={index}>
          <Text dimColor>│ </Text>
          <Text color={THEME.muted}>{line || ' '}</Text>
        </Box>,
      );
      return;
    }
    const nextLine = lines[index + 1] ?? '';
    if (line.includes('|') && isMarkdownTableSeparator(nextLine)) {
      const tableRows: string[][] = [splitMarkdownTableRow(line)];
      tableContinuationLines.add(index + 1);
      let rowIndex = index + 2;
      while (rowIndex < lines.length && (lines[rowIndex] ?? '').includes('|')) {
        tableRows.push(splitMarkdownTableRow(lines[rowIndex] ?? ''));
        tableContinuationLines.add(rowIndex);
        rowIndex += 1;
      }
      const columnCount = Math.max(...tableRows.map((row) => row.length));
      const widths = Array.from({ length: columnCount }, (_, column) => Math.min(30, Math.max(3, ...tableRows.map((row) => terminalWidth(row[column] ?? '')))));
      tableRows.forEach((row, rowOffset) => {
        const cells = widths.map((width, column) => {
          const value = row[column] ?? '';
          const padding = Math.max(0, width - terminalWidth(value));
          return <React.Fragment key={column}><Text>{renderInline(value)}</Text><Text>{' '.repeat(padding)}</Text></React.Fragment>;
        });
        nodes.push(
          <Box key={`table-${index}-${rowOffset}`}>
            <Text color={THEME.muted}>│ </Text>{cells.map((cell, cellIndex) => <React.Fragment key={cellIndex}>{cell}<Text color={THEME.muted}> │ </Text></React.Fragment>)}
          </Box>,
        );
        if (rowOffset === 0) {
          nodes.push(<Text key={`table-rule-${index}`} color={THEME.muted}>{`├${widths.map((width) => `─${'─'.repeat(width)}─┼`).join('')} `}</Text>);
        }
      });
      return;
    }
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      nodes.push(
        <Text key={index} color={THEME.accent} bold>
          {renderInline(heading[2] ?? '')}
        </Text>,
      );
      return;
    }
    if (/^\s{0,3}(?:(?:-{3,})|(?:\*{3,})|(?:_{3,}))\s*$/.test(line)) {
      nodes.push(
        <Text key={index} color={THEME.muted}>────────────────────────────────</Text>,
      );
      return;
    }
    const quote = line.match(/^\s{0,3}>\s?(.*)$/);
    if (quote) {
      nodes.push(
        <Box key={index}>
          <Text color={THEME.muted}>│ </Text>
          <Text dimColor>{renderInline(quote[1] ?? '')}</Text>
        </Box>,
      );
      return;
    }
    const list = line.match(/^(\s*)([-*+]\s+|•\s*|\d+[.)]\s+)(.*)$/);
    if (list) {
      const indent = Math.min(8, Math.floor(Array.from(list[1] ?? '').length / 2));
      const marker = (list[2] ?? '•').trim();
      const content = list[3] ?? '';
      nodes.push(
        <Box key={index} paddingLeft={indent}>
          <Text color={THEME.accent}>{/^\d/.test(marker) ? `${marker} ` : '• '}</Text>
          <Text>{renderInline(content)}</Text>
        </Box>,
      );
      return;
    }
    if (line.trim() === '') {
      nodes.push(<Text key={index}> </Text>);
      return;
    }
    nodes.push(<Text key={index}>{renderInline(line)}</Text>);
  });

  return <Box flexDirection="column">{nodes}</Box>;
}

function isMarkdownTableSeparator(line: string): boolean {
  const cells = splitMarkdownTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

function splitMarkdownTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

function terminalWidth(value: string): number {
  return Array.from(value).reduce((width, character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return width + (codePoint >= 0x1100 && (codePoint <= 0x115f || codePoint === 0x2329 || codePoint === 0x232a || (codePoint >= 0x2e80 && codePoint <= 0xa4cf) || (codePoint >= 0xac00 && codePoint <= 0xd7a3) || (codePoint >= 0xf900 && codePoint <= 0xfaff) || (codePoint >= 0xfe10 && codePoint <= 0xfe19) || (codePoint >= 0xfe30 && codePoint <= 0xfe6f) || (codePoint >= 0xff00 && codePoint <= 0xff60) || (codePoint >= 0xffe0 && codePoint <= 0xffe6)) ? 2 : 1);
  }, 0);
}

function renderInline(text: string): React.ReactNode[] {
  const tokens = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\n]+\)|\*[^*\n]+\*|_[^_\n]+_)/g;
  const nodes: React.ReactNode[] = [];
  let offset = 0;
  let tokenIndex = 0;

  for (const match of text.matchAll(tokens)) {
    const part = match[0];
    const index = match.index ?? 0;
    if (index > offset) nodes.push(<Text key={tokenIndex++}>{text.slice(offset, index)}</Text>);

    if (part.startsWith('`')) {
      nodes.push(<Text key={tokenIndex++} color={THEME.accent}>{part.slice(1, -1)}</Text>);
    } else if (part.startsWith('**') || part.startsWith('__')) {
      nodes.push(<Text key={tokenIndex++} bold>{part.slice(2, -2)}</Text>);
    } else if (part.startsWith('~~')) {
      nodes.push(<Text key={tokenIndex++} dimColor>{part.slice(2, -2)}</Text>);
    } else if (part.startsWith('[')) {
      const link = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      nodes.push(
        <Text key={tokenIndex++}>
          {link?.[1] ?? part}{link?.[2] ? <Text dimColor> ({link[2]})</Text> : null}
        </Text>,
      );
    } else {
      nodes.push(<Text key={tokenIndex++} italic>{part.slice(1, -1)}</Text>);
    }
    offset = index + part.length;
  }

  if (offset < text.length) nodes.push(<Text key={tokenIndex}>{text.slice(offset)}</Text>);
  return nodes;
}

/* ------------------------------------------------------------------ */
/* 文案与工具函数                                                      */
/* ------------------------------------------------------------------ */

function SessionPickerPanel({
  sessions,
  selectedIndex,
  currentSessionId,
  width,
  height,
}: {
  sessions: ReadonlyArray<SessionRecord>;
  selectedIndex: number;
  currentSessionId: string;
  width: number;
  height: number;
}): React.ReactElement {
  const maxItems = Math.max(1, Math.min(7, height - 14));
  const start = Math.min(Math.max(0, selectedIndex - maxItems + 1), Math.max(0, sessions.length - maxItems));
  const visible = sessions.slice(start, start + maxItems);
  return (
    <Box marginTop={1} width={Math.max(1, width)} flexDirection="column" borderStyle="round" borderColor={THEME.accent} paddingX={1}>
      <Text color={THEME.accent} bold>切换会话 · ↑/↓ 选择 · Enter 打开 · Esc 返回</Text>
      {visible.map((session, offset) => {
        const index = start + offset;
        const current = session.id === currentSessionId;
        const selected = index === selectedIndex;
        const updatedAt = new Date(session.updatedAt);
        const dateLabel = Number.isNaN(updatedAt.getTime())
          ? session.updatedAt
          : updatedAt.toLocaleString(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
        const title = session.title?.trim() || '新会话';
        return (
          <Text key={session.id} color={selected ? THEME.accent : THEME.muted} inverse={selected} wrap="truncate-end">
            {selected ? ' ❯ ' : '   '}{index + 1}. {current ? '当前 · ' : ''}{title}  ·  {dateLabel}  ·  {session.model}
          </Text>
        );
      })}
      <Text dimColor>显示 {start + 1}-{Math.min(start + visible.length, sessions.length)} / {sessions.length} · 也可输入 /session 序号</Text>
    </Box>
  );
}

function ModePicker({ selectedIndex, current, width }: { selectedIndex: number; current: string; width: number }): React.ReactElement {
  return (
    <Box marginTop={1} width={Math.max(1, width)} flexDirection="column" borderStyle="round" borderColor={THEME.accent} paddingX={1}>
      <Text color={THEME.accent} bold>权限模式 · ↑/↓ 选择 · Enter 应用 · Esc 关闭</Text>
      {PERMISSION_MODES.map((permissionMode, index) => (
        <Text key={permissionMode} color={index === selectedIndex ? THEME.accent : THEME.muted} inverse={index === selectedIndex}>
          {index === selectedIndex ? ' ❯ ' : '   '}{permissionMode.padEnd(9)} {PERMISSION_MODE_LABELS[permissionMode]}{permissionMode === current ? ' · 当前' : ''}
        </Text>
      ))}
      <Text dimColor>计划模式仍可用 /plan 切换</Text>
    </Box>
  );
}

function renderComposerInput(text: string, cursor: number, mask: boolean, availableWidth: number, height: number): React.ReactElement {
  const { lines, cursorRow } = layoutComposerInput(text, cursor, availableWidth);
  const maxVisibleLines = Math.max(1, Math.min(7, height - 12));
  const firstVisibleLine = Math.max(0, Math.min(cursorRow - maxVisibleLines + 1, lines.length - maxVisibleLines));
  const visibleLines = lines.slice(firstVisibleLine, firstVisibleLine + maxVisibleLines);

  return (
    <Box flexDirection="column">
      {visibleLines.map((line, index) => {
        const lineIndex = firstVisibleLine + index;
        const active = lineIndex === cursorRow;
        const prompt = lineIndex === 0 ? '❯ ' : lineIndex === firstVisibleLine && firstVisibleLine > 0 ? '↥ ' : '│ ';
        return (
          <Box key={`${lineIndex}-${line.startChar}`}>
            <Text color={active ? THEME.accent : THEME.muted} bold={active}>{prompt}</Text>
            {renderVisualInput(line.text, line.cursorCol, mask, active)}
          </Box>
        );
      })}
      {firstVisibleLine + visibleLines.length < lines.length ? (
        <Text dimColor>… 还有 {lines.length - firstVisibleLine - visibleLines.length} 行</Text>
      ) : null}
    </Box>
  );
}

function renderVisualInput(text: string, cursorCol: number, mask: boolean, showCursor: boolean): React.ReactNode {
  const chars = Array.from(text);
  const display = chars.map((char) => mask ? '•' : char);
  if (!showCursor) return <Text>{display.join('')}</Text>;
  let cursorIndex = chars.length;
  let cells = 0;
  if (cursorCol >= 0) {
    for (let index = 0; index < chars.length; index += 1) {
      const next = cells + stringWidth(chars[index]!);
      if (cursorCol < next) { cursorIndex = index; break; }
      cells = next;
    }
  }
  return <><Text>{display.slice(0, cursorIndex).join('')}</Text><Text inverse={showCursor}>{display[cursorIndex] ?? ' '}</Text><Text>{display.slice(cursorIndex + (cursorIndex < chars.length ? 1 : 0)).join('')}</Text></>;
}

function moveCursorVertically(text: string, cursor: number, direction: -1 | 1): number {
  const chars = Array.from(text);
  const boundedCursor = Math.min(Math.max(0, cursor), chars.length);
  let lineStart = boundedCursor;
  while (lineStart > 0 && chars[lineStart - 1] !== '\n') lineStart -= 1;
  const column = boundedCursor - lineStart;

  if (direction < 0) {
    if (lineStart === 0) return boundedCursor;
    const previousEnd = lineStart - 1;
    let previousStart = previousEnd;
    while (previousStart > 0 && chars[previousStart - 1] !== '\n') previousStart -= 1;
    return previousStart + Math.min(column, previousEnd - previousStart);
  }

  let lineEnd = boundedCursor;
  while (lineEnd < chars.length && chars[lineEnd] !== '\n') lineEnd += 1;
  if (lineEnd === chars.length) return boundedCursor;
  const nextStart = lineEnd + 1;
  let nextEnd = nextStart;
  while (nextEnd < chars.length && chars[nextEnd] !== '\n') nextEnd += 1;
  return nextStart + Math.min(column, nextEnd - nextStart);
}

function renderInput(text: string, cursor: number, mask: boolean, availableWidth: number, showCursor = true): React.ReactNode {
  const chars = Array.from(text);
  const at = Math.min(cursor, chars.length);
  const display = chars.map((char) => mask ? '•' : char);
  const cursorText = display[at] ?? ' ';
  let start = 0;
  let end = chars.length;
  let visibleWidth = (start > 0 ? stringWidth('…') : 0) + stringWidth(cursorText) + (end < chars.length ? stringWidth('…') : 0);
  for (let index = start; index < at; index += 1) visibleWidth += stringWidth(display[index]!);
  for (let index = at + 1; index < end; index += 1) visibleWidth += stringWidth(display[index]!);
  while (visibleWidth > availableWidth && (start < at || end > at + (at < chars.length ? 1 : 0))) {
    const leftDistance = at - start;
    const rightDistance = end - at;
    if (start < at && (end <= at + 1 || leftDistance >= rightDistance)) visibleWidth -= stringWidth(display[start++]!);
    else if (end > at + (at < chars.length ? 1 : 0)) visibleWidth -= stringWidth(display[--end]!);
    else break;
  }
  const left = display.slice(start, at).join('');
  const right = display.slice(at + 1, end).join('');

  return (
    <>
      {start > 0 ? <Text dimColor>…</Text> : null}
      <Text>{left}</Text>
      <Text inverse={showCursor}>{cursorText}</Text>
      <Text>{right}</Text>
      {end < chars.length ? <Text dimColor>…</Text> : null}
    </>
  );
}

function wizardTitle(wizard: WizardStep): string {
  switch (wizard.step) {
    case 'provider':
      return '连接模型 · 1/4 选择提供方';
    case 'baseUrl':
      return '连接模型 · 2/4 确认 baseUrl';
    case 'apiKey':
      return '连接模型 · 3/4 输入 API Key';
    case 'model':
      return '连接模型 · 4/4 确认模型名';
    case 'pickModel':
      return '切换模型';
    default:
      return '设置';
  }
}

function wizardPrompt(wizard: WizardStep): string {
  switch (wizard.step) {
    case 'provider':
      return '选择提供方';
    case 'baseUrl':
      return `baseUrl [${PROVIDERS[wizard.provider]?.defaultBaseUrl ?? ''}]`;
    case 'apiKey':
      return 'API Key';
    case 'model':
      return `模型名 [${PROVIDERS[wizard.provider]?.defaultModel ?? ''}]`;
    case 'pickModel':
      return '选择模型';
    default:
      return '输入';
  }
}

function wizardHint(wizard: WizardStep): string {
  switch (wizard.step) {
    case 'provider':
      return '↑/↓ 移动 · Enter 确认 · Esc 取消';
    case 'baseUrl':
      return '直接回车使用默认地址';
    case 'apiKey':
      return '输入不会回显，也不会明文写入配置文件';
    case 'model':
      return '直接回车使用默认模型';
    case 'pickModel':
      return '↑/↓ 移动 · Enter 切换 · Esc 取消';
    default:
      return '';
  }
}

function wizardPlaceholder(wizard: WizardStep): string {
  switch (wizard.step) {
    case 'provider':
      return '选择上方提供方';
    case 'baseUrl':
      return '输入 baseUrl';
    case 'apiKey':
      return '输入 API Key';
    case 'model':
      return '输入模型名';
    case 'pickModel':
      return '选择上方模型';
    default:
      return '输入';
  }
}

function describeToolInput(input: unknown): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return '';
  const record = input as Record<string, unknown>;
  if (typeof record.path === 'string') return truncateMiddle(fileDisplayText(record.path), 56);
  if (typeof record.program === 'string') {
    const args = Array.isArray(record.args) ? record.args.map(String).join(' ') : '';
    return redactText(truncateMiddle(`${record.program} ${args}`.trim(), 64));
  }
  if (typeof record.pattern === 'string') return redactText(truncateMiddle(record.pattern, 56));
  try {
    return redactText(truncateMiddle(JSON.stringify(input), 64));
  } catch {
    return '';
  }
}

function riskColor(risk: string): string {
  if (risk === 'privileged') return THEME.error;
  if (risk === 'execute' || risk === 'write') return THEME.warning;
  return THEME.muted;
}

/** Keep the complete reply in streamingRef while bounding the live frame to a terminal-sized tail. */
function appendStreamingPreview(current: string, delta: string, maxLines: number, maxWidth: number): string {
  return renderStreamingPreview(`${current}${delta}`, maxLines, maxWidth);
}

function renderStreamingPreview(text: string, maxLines: number, maxWidth: number): string {
  if (!text) return '';
  const lines = text.split('\n');
  const omitted = lines.length > maxLines || (lines[0]?.startsWith('… ') ?? false);
  const visibleLines = lines.slice(-maxLines);
  if (omitted && visibleLines.length > 0) {
    visibleLines[0] = `… ${(visibleLines[0] ?? '').replace(/^…\s?/, '')}`;
  }
  return visibleLines.map((line) => truncateStreamingLine(line, maxWidth)).join('\n');
}

function truncateStreamingLine(line: string, maxWidth: number): string {
  if (stringWidth(line) <= maxWidth) return line;
  let suffix = '';
  let suffixWidth = 0;
  for (const character of Array.from(line).reverse()) {
    const characterWidth = stringWidth(character);
    if (suffixWidth + characterWidth > Math.max(1, maxWidth - 1)) break;
    suffix = `${character}${suffix}`;
    suffixWidth += characterWidth;
  }
  return `…${suffix}`;
}

function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '0';
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000) {
    const thousands = value / 1000;
    return `${thousands >= 100 ? thousands.toFixed(0) : thousands.toFixed(1)}k`;
  }
  return `${(value / 1_000_000).toFixed(1)}M`;
}

function shortenHome(path: string): string {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? '';
  if (home && path.toLowerCase().startsWith(home.toLowerCase())) return `~${path.slice(home.length)}`;
  return path;
}

function truncateMiddle(text: string, max: number): string {
  if (max <= 3 || text.length <= max) return text;
  const keep = max - 1;
  const left = Math.ceil(keep / 2);
  const right = Math.floor(keep / 2);
  return `${text.slice(0, left)}…${text.slice(text.length - right)}`;
}
