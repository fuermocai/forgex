/**
 * 质量门禁验收命令配置（P2：多语言 Verification Provider）。
 *
 * 设计要点：
 *  - 命令一律用 program + args 数组表达，不拼接 shell 字符串，避免注入；
 *  - 自定义命令按阶段名覆盖自动探测结果（tests / typecheck / build）；
 *  - auto=false 时只跑自定义命令，适合完全由项目接管验收的场景。
 */
import { z } from 'zod';

/** 自定义验收命令：program 是可执行程序名，args 是逐项参数 */
export const VerificationCommandSchema = z.object({
  /** 阶段名；tests / typecheck / build 会覆盖同名自动探测阶段 */
  name: z.string().trim().min(1).max(64),
  program: z.string().trim().min(1),
  args: z.array(z.string()).max(256).default([]),
}).strict();

export const VerificationConfigSchema = z.object({
  /** 是否运行自动探测出的项目命令，默认 true */
  auto: z.boolean().default(true),
  /** 自定义验收命令列表；与自动阶段同名时覆盖后者 */
  commands: z.array(VerificationCommandSchema).max(32).default([]),
  /**
   * 交互式聊天（plain/TUI）一轮改动了源码后是否验证：
   *  - off：不验证；
   *  - confirm：每轮先问一次再验证（默认，避免把对话拖成 build/test 循环）；
   *  - auto：改了就自动验证（命令仍走现有审批/策略）。
   */
  chat: z.enum(['off', 'confirm', 'auto']).default('confirm'),
  /** 交互式验证通过后是否再跑一次只读代码审查补刀（默认关闭，避免额外模型开销） */
  reviewOnPass: z.boolean().default(false),
}).strict().prefault({});

export type VerificationCommand = z.infer<typeof VerificationCommandSchema>;
export type VerificationConfig = z.infer<typeof VerificationConfigSchema>;
