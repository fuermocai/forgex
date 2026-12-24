#!/usr/bin/env node
/**
 * ForgeX CLI 入口。
 *
 * 子命令：
 *   chat      交互式会话（默认）
 *   run       单次任务（支持管道与 --json）
 *   rpc       通过 stdio JSONL 暴露 Agent Runtime
 *   doctor    环境自检
 *   tools     列出内置工具
 *   sessions  查看历史会话
 *   config    查看最终生效配置
 *   sandbox   查看沙箱能力（工作区隔离 vs OS 级隔离）
 *   task      查看/审阅/清理任务产物（worktree 差异、清理）
 *
 * 退出码：0 成功；1 失败/未完成；2 参数错误。
 */
import { stderr, stdout } from 'node:process';
import { ForgeError } from '@forgex/shared';
import { parseArgs, flagBool, flagsMissingValue, unknownFlags, type ParsedArgs } from './args.js';
import { VERSION } from './version.js';

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);

  // 未知参数直接报错：以前 `--doctor` / `-x` 会被静默忽略并进入 chat
  const unknown = unknownFlags(args.flags);
  if (unknown.length > 0) {
    const rendered = unknown.map((name) => (name.length === 1 ? `-${name}` : `--${name}`)).join(', ');
    stderr.write(`未知参数: ${rendered}\n\n`);
    printHelp();
    return 2;
  }

  // `--limit` / `--config` 这类参数漏写取值时，不要静默回退到默认值
  const missingValue = flagsMissingValue(args.flags);
  if (missingValue.length > 0) {
    const rendered = missingValue.map((name) => `--${name}`).join(', ');
    stderr.write(`参数缺少取值: ${rendered}\n\n`);
    printHelp();
    return 2;
  }

  if (flagBool(args.flags, 'version') || flagBool(args.flags, 'v') || args.command === 'version') {
    stdout.write(`forgex ${VERSION}\n`);
    return 0;
  }
  if (flagBool(args.flags, 'help') || args.flags.h === true || args.command === 'help') {
    printHelp();
    return 0;
  }

  const cwd = process.cwd();

  // 兼容把子命令写成开关的输入（如 `forgex --connect`）：
  // parseArgs 会把未知 `--xxx` 当作布尔 flag，此时 command 仍是默认的 chat。
  if (flagBool(args.flags, 'connect')) {
    const { connectCommand } = await import('./commands/connect.js');
    return await connectCommand(args, { cwd });
  }

  switch (args.command) {
    case 'chat': {
      const { chatCommand } = await import('./commands/chat.js');
      await chatCommand(args, { cwd });
      return 0;
    }
    case 'run': {
      const { runCommand } = await import('./commands/run.js');
      return await runCommand(args, { cwd });
    }
    case 'doctor': {
      const { doctorCommand } = await import('./commands/doctor.js');
      return await doctorCommand(args, { cwd });
    }
    case 'tools': {
      const { toolsCommand } = await import('./commands/tools.js');
      return toolsCommand();
    }
    case 'sessions': {
      const { sessionsCommand } = await import('./commands/sessions.js');
      return await sessionsCommand(args, { cwd });
    }
    case 'config': {
      const { configCommand } = await import('./commands/config.js');
      return configCommand(args, { cwd });
    }
    case 'policy': {
      const { policyCommand } = await import('./commands/policy.js');
      return policyCommand(args, { cwd });
    }
    case 'connect': {
      const { connectCommand } = await import('./commands/connect.js');
      return await connectCommand(args, { cwd });
    }
    case 'auth': {
      const { authCommand } = await import('./commands/auth.js');
      return await authCommand(args, { cwd });
    }
    case 'rpc': {
      const { rpcCommand } = await import('./commands/rpc.js');
      return await rpcCommand(args, { cwd });
    }
    case 'sandbox': {
      const { sandboxCommand } = await import('./commands/sandbox.js');
      return await sandboxCommand(args, { cwd });
    }
    case 'task': {
      const { taskCommand } = await import('./commands/task.js');
      return await taskCommand(args, { cwd });
    }
    case 'workflows': {
      const { workflowsCommand } = await import('./commands/workflows.js');
      return workflowsCommand(args);
    }
    case 'skills': {
      const { skillsCommand } = await import('./commands/skills.js');
      return skillsCommand(args, { cwd });
    }
    default:
      stderr.write(`未知命令: ${args.command}\n\n`);
      printHelp();
      return 2;
  }
}

function printHelp(): void {
  stdout.write(
    [
      `ForgeX ${VERSION} - 会话式 Coding Agent`,
      '',
      '用法：forgex <命令> [选项]',
      '',
      '命令：',
      '  connect            交互式连接模型（写入 ~/.forgex/config.json + 持久化 API Key）',
      '  auth login|status|logout [--config <path>] [--model <slug>]',
      '                     使用 Sign in with ChatGPT 连接本机 ChatGPT 计划用量',
      '  chat [--plain] [--session <id>] [--config <path>] [--mode <模式>] [--plan] [--prompt "<目标>"] [--repair]',
      '      进入交互式会话（TTY 下使用 Ink TUI，管道/--plain 使用纯文本）',
      '      --prompt  显式进入统一任务闭环（计划→步骤验收→门禁→可选修复重跑）；不传则为纯对话',
      '      --repair  配合 --prompt 使用：门禁失败后自动修复一次并重跑门禁（默认关闭）',
      '  run "<任务>" [--json] [--yes] [--session <id>] [--config <path>] [--mode <模式>] [--budget standard|extended] [--execution plan|fast|repair|auto] [--context-profile standard|compact] [--reset-budget] [--plan] [--worktree] [--workflow <id>] [--requirements] [--repair]',
      '      执行单次任务；支持从标准输入读取任务内容',
      '      --worktree  在独立 Git worktree + 分支中执行，产物可审阅（默认仍为原地执行）',
      '      --repair    显式启用：门禁失败后交给 Agent 修复一次并重跑一次（默认关闭；权限拒绝/取消/超时/截断不修复）',
      '  rpc [--config <path>] [--mode <模式>] [--session <id>] [--plan]',
      '      启动跨语言 stdio JSONL Agent 接口；模型、权限与工作区由启动配置确定',
      '      --budget    选择标准或扩展任务预算；恢复任务沿用持久化预算快照',
      '      --execution plan|fast|repair|auto：默认完整规划；repair 由配置测试驱动、最多修复一次；auto 自动选择局部编辑/修复或 plan；仍执行审批、工具策略和质量门禁',
      '      --reset-budget  仅对缺少预算快照的旧任务显式重置预算',
      '      --workflow  将内置工作流阶段作为计划提示；--requirements 输出验收草案并记录需求追踪',
      '  doctor [--full] [--config <path>] [--mode <模式>]',
      '      检查 Node、工作区、数据库、rg/git、系统诊断能力',
      '  tools',
      '      列出内置工具及风险等级',
      '  sessions [--limit <n>] [--tree]',
      '      查看历史会话（默认扁平列表；--tree 显示轮换链、分支与孤立会话）',
      '  config [--config <path>] [--mode <模式>]',
      '      打印最终生效配置（API Key 脱敏）',
      '  policy [--json] [--config <path>] [--mode <模式>]',
      '      打印生效权限矩阵：四种模式 × 风险级、审批开关与覆盖项（与运行时同一判定）',
      '  sandbox [--json] [--config <path>]',
      '      打印沙箱能力：区分工作区隔离 / 资源限制 / OS 级隔离',
      '  task list|show|diff|clean|diagnose|reconcile|resume|bg [<runId>] [--json]',
      '      审阅任务产物：diff 看 worktree 差异、clean 显式清理、',
      '      diagnose 中断诊断、reconcile 人工核对（--confirm-done/--confirm-retry/--block）、',
      '      resume 安全恢复（只有未开始步骤会自动调度，副作用未知的步骤必须先 reconcile）、',
      '      bg 列出/确认放弃结果未知的后台任务（--confirm-unknown 为非交互出口，CI 用）',
      '  sessions [--limit <n>] | sessions fork <sessionId> [--at <messageEventId>]',
      '      查看 JSONL 会话或从某条消息分叉继续',
      '  workflows [<id>]  查看内置工作流；run 可用 --workflow <id> 参考其规划阶段',
      '  skills [list|validate] [--json] [--config <path>]',
      '      列出当前工作区和用户 Skill；validate 检查可发现的技能元数据',
      '',
      '通用选项：',
      '  --mode <模式>      权限模式：readonly | standard | trusted | yolo，优先级高于配置文件与环境变量',
      '                     会话内也可用 /mode 或 Shift+Tab 切换',
      '  --plan             计划模式：只读分析并输出计划，不修改任何文件（适合 CI dry-run）',
      '  -h, --help         显示帮助',
      '  -v, --version      显示版本',
      '',
      '配置优先级：默认值 < 配置文件（forgex.config.json）< 环境变量 < 命令行参数',
      '常用环境变量：FORGEX_BASE_URL / FORGEX_API_KEY / FORGEX_MODEL / FORGEX_PERMISSION_MODE / FORGEX_WORKSPACE',
      '',
    ].join('\n'),
  );
}

function formatError(err: unknown): string {
  if (err instanceof ForgeError) return `[${err.code}] ${err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
}

void main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    stderr.write(`[错误] ${formatError(err)}\n`);
    process.exitCode = 1;
  });
