/**
 * forgex doctor：环境自检。
 *
 * 全部检查都是真实执行（读取版本、访问文件、调用系统命令），
 * 不使用任何预置的健康状态。用于部署前确认内网环境是否满足运行条件。
 */
import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { stdout } from 'node:process';
import type { SandboxCapabilityReport } from '@forgex/sandbox';
import { flagBool, flagString, type ParsedArgs } from '../args.js';
import { loadConfig, type ApiKeySource } from '../config/load-config.js';
import { PERMISSION_MODE_LABELS } from '../config/permission-mode.js';
import { maskKey } from '../runtime/connect-core.js';

/*
 * 按需导入：沙箱能力探测、工具注册表、事件存储和本机 DevOps 探针各自只在对应
 * 检查项里加载。任何一项的依赖出问题都不会连带其它检查项一起起不来，
 * 也不会在还没走到对应检查时就先把整套依赖的内存付掉。
 */

type Status = 'ok' | 'warn' | 'fail';

/** Optional local DevOps probes do not determine baseline coding readiness. */
export function optionalDiagnosticStatus(full:boolean):Status { return full?'fail':'warn'; }

interface Check {
  name: string;
  status: Status;
  detail: string;
}

export async function doctorCommand(args: ParsedArgs, options: { cwd: string }): Promise<number> {
  const checks: Check[] = [];
  const full = flagBool(args.flags, 'full');

  // 1. Node 版本
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  const supportedNode = major > 22 || (major === 22 && minor >= 13);
  checks.push({
    name: 'Node.js',
    status: supportedNode ? 'ok' : 'fail',
    detail: `${process.version}${supportedNode ? '' : '（需要 >= 22.13）'}`,
  });

  // 2. 平台
  checks.push({
    name: '平台',
    status: process.platform === 'linux' || process.platform === 'win32' ? 'ok' : 'warn',
    detail: `${process.platform} ${process.arch}`,
  });

  // 3. 配置
  let loaded: ReturnType<typeof loadConfig> | null = null;
  try {
    loaded = loadConfig({
      cwd: options.cwd,
      ...(flagString(args.flags, 'config') ? { configPath: flagString(args.flags, 'config')! } : {}),
      ...(flagString(args.flags, 'mode') ? { permissionMode: flagString(args.flags, 'mode')! } : {}),
    });
    checks.push({
      name: '配置文件',
      status: 'ok',
      detail: loaded.configPath ?? '未找到（使用默认值，需通过环境变量提供模型配置）',
    });
    checks.push({
      name: '模型配置',
      status: loaded.modelConfigured ? 'ok' : 'warn',
      detail: loaded.modelConfigured
        ? (() => {
            const primaryId = loaded!.config.modelRoles.default;
            const primary = loaded!.config.models.find((model) => model.id === primaryId);
            return `${primary?.config.model ?? loaded!.config.model.model} @ ${primary?.config.baseUrl ?? loaded!.config.model.baseUrl}`;
          })()
        : '未配置 baseUrl/model，chat/run 不可用',
    });
    if (loaded.config.models.some((model) => model.id !== 'legacy-default')) {
      const ready = loaded.config.models.filter((model) => model.available);
      const primaryId = loaded.config.modelRoles.default;
      const primaryReady = loaded.config.models.find((model) => model.id === primaryId)?.available ?? false;
      const missing = loaded.config.models.filter((model) => !model.available)
        .map((model) => `${model.id} (${model.config.apiKeyEnv ?? 'API Key'})`).join(', ');
      checks.push({
        name: '模型目录',
        status: primaryReady ? 'ok' : 'warn',
        detail: `${ready.length}/${loaded.config.models.length} 个模型凭据就绪；default=${primaryId ?? '未设置'}${missing ? `；缺少凭据: ${missing}` : ''}`,
      });
    }
    // Key 单独一项：既能回答"到底配没配"，也能回答"重启后从哪读的"
    // ——排查「填了一次重开又没了」时，看来源比看有没有更直接。
    const primaryModelId = loaded.config.modelRoles.default;
    const catalogPrimary = loaded.config.models.find((model) => model.id === primaryModelId);
    const apiKey = catalogPrimary?.config.apiKey ?? loaded.config.model.apiKey;
    const keyEnv = catalogPrimary?.config.apiKeyEnv ?? loaded.config.model.apiKeyEnv ?? 'FORGEX_API_KEY';
    const apiKeySource = catalogPrimary?.credentialSource ?? loaded.apiKeySource;
    const usesChatGptPlan = (catalogPrimary?.protocol ?? loaded.config.model.protocol) === 'openai-responses';
    if (usesChatGptPlan) {
      const ready = catalogPrimary?.available ?? false;
      checks.push({
        name: 'ChatGPT 计划授权',
        status: ready ? 'ok' : 'warn',
        detail: ready
          ? `令牌与计划用量权限已就绪（${loaded.chatgptAuthPath}）`
          : `未连接或未授权计划用量：运行 forgex auth login（凭据文件 ${loaded.chatgptAuthPath}）`,
      });
    } else {
      const sourceLabel: Record<Exclude<ApiKeySource, null>, string> = {
        env: '环境变量',
        credentials: `凭据文件 ${loaded.credentialsPath}`,
        file: '配置文件明文（建议改用 /key 或环境变量）',
      };
      checks.push({
        name: 'API Key',
        status: apiKey ? (apiKeySource === 'file' ? 'warn' : 'ok') : 'warn',
        detail: apiKey
          ? `${maskKey(apiKey)}（${apiKeySource ? sourceLabel[apiKeySource] : '来源未知'}）`
          : `未配置：/key <API Key> 或 export ${keyEnv}=...（凭据文件路径 ${loaded.credentialsPath}）`,
      });
    }
    // 权限模式直接决定"能不能动手"，自检时必须让它可见：yolo 单独告警
    checks.push({
      name: '权限模式',
      status: loaded.config.security.mode === 'yolo' ? 'warn' : 'ok',
      detail: `${loaded.config.security.mode} — ${PERMISSION_MODE_LABELS[loaded.config.security.mode]}`,
    });
  } catch (err) {
    checks.push({ name: '配置文件', status: 'fail', detail: err instanceof Error ? err.message : String(err) });
  }

  // 4. 工作区
  if (loaded) {
    const root = loaded.config.security.workspaceRoots[0]!;
    try {
      accessSync(root, constants.R_OK);
      let writable = true;
      try {
        accessSync(root, constants.W_OK);
      } catch {
        writable = false;
      }
      checks.push({
        name: '工作区',
        status: 'ok',
        detail: `${root}（${writable ? '可读写' : '只读'}）`,
      });
    } catch {
      checks.push({ name: '工作区', status: 'fail', detail: `${root} 不存在或不可访问` });
    }

    // 5. Shared event log directory (sessions, audit and task events)
    const auditDir = dirname(loaded.config.session.dbPath);
    checks.push({
      name: '事件日志目录',
      status: existsSync(auditDir) ? 'ok' : 'warn',
      detail: existsSync(auditDir) ? auditDir : `${auditDir}（首次运行时创建）`,
    });

    // 6. JSONL 事件日志
    const eventPath = loaded.config.session.dbPath;
    if (!existsSync(eventPath)) {
      checks.push({ name: '会话事件日志', status: 'warn', detail: `${eventPath}（首次运行时创建）` });
    } else {
      try {
        const { SessionStore } = await import('@forgex/core');
        const store = new SessionStore(eventPath);
        const count = store.listSessions(Number.MAX_SAFE_INTEGER).length;
        store.close();
        checks.push({ name: '会话事件日志', status: 'ok', detail: `${eventPath}（${count} 个会话）` });
      } catch (err) {
        checks.push({
          name: '会话事件日志',
          status: 'fail',
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // 7. ripgrep / git
  const rg = await checkCommand('rg', ['--version']);
  checks.push({
    name: 'ripgrep',
    status: rg.ok ? 'ok' : 'warn',
    detail: rg.ok ? rg.detail : '未安装（grep_search 将使用纯 Node 降级搜索）',
  });
  const git = await checkCommand('git', ['--version']);
  checks.push({
    name: 'git',
    status: git.ok ? 'ok' : 'warn',
    detail: git.ok ? git.detail : '未安装（git_status / git_diff 不可用）',
  });

  // 8. 沙箱能力：必须把「工作区隔离」和「OS 级隔离」分开说，
  //    否则用户很容易把临时目录 / worktree 当成能跑不可信代码的沙箱。
  const sandboxRoot = loaded ? loaded.config.security.workspaceRoots[0]! : options.cwd;
  let sandboxReport: SandboxCapabilityReport | null = null;
  try {
    const { detectCapabilities } = await import('@forgex/sandbox');
    sandboxReport = await detectCapabilities(sandboxRoot);
    const workspaceOk = sandboxReport.tempDir.available || sandboxReport.git.available;
    checks.push({
      name: '工作区隔离',
      status: workspaceOk ? 'ok' : 'fail',
      detail: `临时目录 ${sandboxReport.tempDir.available ? '可用' : '不可用'}，Git worktree ${sandboxReport.git.available ? '可用' : '不可用'}（只隔离文件视图，不是 OS 沙箱）`,
    });
    checks.push({
      name: 'OS 沙箱',
      status: sandboxReport.osSandbox.available ? 'ok' : 'warn',
      detail: sandboxReport.osSandbox.available
        ? `${sandboxReport.osSandbox.details?.mechanism ?? 'platform-native'}（探针已验证）· ${sandboxReport.osSandbox.details?.bwrap_path ?? ''}`
        : sandboxReport.osSandbox.reason,
    });
    checks.push({
      name: '不可信执行',
      status: sandboxReport.untrustedExecution.allowed ? 'ok' : 'warn',
      detail: sandboxReport.untrustedExecution.allowed
        ? '允许（trustLevel=untrusted 会经 OS 沙箱执行）'
        : '拒绝（fail closed，不降级到临时目录 / worktree / 普通进程）',
    });
  } catch (err) {
    checks.push({
      name: '沙箱能力',
      status: 'fail',
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // 8. 工具注册
  try {
    const { createBuiltinTools, ToolRegistry } = await import('@forgex/tools');
    const registry = new ToolRegistry(createBuiltinTools());
    checks.push({
      name: '工具注册',
      status: registry.names().length > 0 ? 'ok' : 'fail',
      detail: `${registry.names().length} 个工具：${registry.names().join(', ')}`,
    });
  } catch (err) {
    checks.push({ name: '工具注册', status: 'fail', detail: err instanceof Error ? err.message : String(err) });
  }

  // 9. 系统诊断能力（真实调用）；目前本机诊断仅支持 Linux / Windows。
  if (process.platform !== 'linux' && process.platform !== 'win32') {
    checks.push({ name: '系统诊断', status: 'warn', detail: `${process.platform} 暂不支持本机 DevOps 诊断；不影响基础编码功能` });
  } else {
  try {
    const { listProcesses } = await import('@forgex/devops');
    const processes = await listProcesses();
    checks.push({ name: '进程诊断', status: processes.length>0?'ok':optionalDiagnosticStatus(full), detail: processes.length>0?`可读取 ${processes.length} 个进程`:'未返回进程，无法确认诊断能力' });
  } catch (err) {
    checks.push({ name: '进程诊断', status: optionalDiagnosticStatus(full), detail: '本机进程诊断不可用：'+(err instanceof Error ? err.message : String(err)) });
  }
  try {
    const { getMemory } = await import('@forgex/devops');
    const memory = await getMemory();
    checks.push({
      name: '内存诊断',
      status: 'ok',
      detail: `总量 ${formatBytes(memory.totalBytes)}，可用 ${formatBytes(memory.freeBytes)}`,
    });
  } catch (err) {
    checks.push({ name: '内存诊断', status: optionalDiagnosticStatus(full), detail: '本机内存诊断不可用：'+(err instanceof Error ? err.message : String(err)) });
  }

  }

  if (full && loaded) {
    checks.push({
      name: '权限策略',
      status: 'ok',
      detail: `mode=${loaded.config.security.mode} 写审批=${loaded.config.security.requireApprovalForWrite} 执行审批=${loaded.config.security.requireApprovalForExecute}`,
    });
  }

  // 输出
  stdout.write('ForgeX 环境自检\n');
  for (const check of checks) {
    stdout.write(`[${label(check.status)}] ${check.name}: ${check.detail}\n`);
  }
  const failed = checks.filter((check) => check.status === 'fail').length;
  const warned = checks.filter((check) => check.status === 'warn').length;
  stdout.write(`\n结果：${checks.length} 项检查，${failed} 项失败，${warned} 项警告\n`);

  if (full && sandboxReport) {
    const { describeCapabilityReport } = await import('@forgex/sandbox');
    stdout.write('\n沙箱能力明细\n');
    for (const line of describeCapabilityReport(sandboxReport)) {
      stdout.write(`  ${line}\n`);
    }
  }

  return failed > 0 ? 1 : 0;
}

function label(status: Status): string {
  if (status === 'ok') return 'OK';
  if (status === 'warn') return 'WARN';
  return 'FAIL';
}

function checkCommand(program: string, args: string[]): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    execFile(program, args, { timeout: 5000, windowsHide: true }, (err, out) => {
      if (err) {
        resolve({ ok: false, detail: err.message.split('\n')[0] ?? '不可用' });
        return;
      }
      resolve({ ok: true, detail: out.trim().split('\n')[0] ?? '可用' });
    });
  });
}

function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(1)} ${units[index]}`;
}
