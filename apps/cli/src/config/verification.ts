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
  args: z.array(z.string()).default([]),
}).strict();

export const VerificationConfigSchema = z.object({
  /** 是否运行自动探测出的项目命令，默认 true */
  auto: z.boolean().default(true),
  /** 自定义验收命令列表；与自动阶段同名时覆盖后者 */
  commands: z.array(VerificationCommandSchema).default([]),
}).strict().default({});

export type VerificationCommand = z.infer<typeof VerificationCommandSchema>;
export type VerificationConfig = z.infer<typeof VerificationConfigSchema>;
