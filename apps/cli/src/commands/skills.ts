import { stdout, stderr } from 'node:process';
import { discoverSkills } from '@forgex/core';
import { flagBool, flagString, type ParsedArgs } from '../args.js';
import { loadConfig } from '../config/load-config.js';
import { createSkillSearchRoots } from '../runtime/skill-roots.js';

export interface SkillsCommandOptions {
  cwd: string;
  homeDirectory?: string;
  env?: NodeJS.ProcessEnv;
  skipGlobal?: boolean;
  skipCredentials?: boolean;
  write?: (text: string) => void;
  writeError?: (text: string) => void;
}

/** Lists discovered skills or checks local skill files and reports discovery warnings. */
export function skillsCommand(args: ParsedArgs, options: SkillsCommandOptions): number {
  const write = options.write ?? ((text: string) => stdout.write(text));
  const writeError = options.writeError ?? ((text: string) => stderr.write(text));
  const command = args.positionals[0] ?? 'list';
  if ((command !== 'list' && command !== 'validate') || args.positionals.length > 1) {
    writeError('用法：forgex skills [list|validate] [--json] [--config <path>]\n');
    return 2;
  }

  const loaded = loadConfig({
    cwd: options.cwd,
    ...(options.env ? { env: options.env } : {}),
    ...(options.skipGlobal !== undefined ? { skipGlobal: options.skipGlobal } : {}),
    ...(options.skipCredentials !== undefined ? { skipCredentials: options.skipCredentials } : {}),
    ...(flagString(args.flags, 'config') ? { configPath: flagString(args.flags, 'config')! } : {}),
  });
  const workspaceRoot = loaded.config.security.workspaceRoots[0] ?? options.cwd;
  const result = discoverSkills(createSkillSearchRoots(workspaceRoot, { homeDirectory: options.homeDirectory }));
  const skills = result.skills.map(({ name, description, scope }) => ({ name, description, scope }));
  const valid = result.warnings.length === 0;

  if (flagBool(args.flags, 'json')) {
    write(`${JSON.stringify({ skills, warnings: result.warnings, valid }, null, 2)}\n`);
    return command === 'validate' && !valid ? 1 : 0;
  }

  if (command === 'list') {
    if (skills.length === 0) write('没有发现可用 Skill。\n');
    for (const skill of skills) write(`[${skill.scope}] ${skill.name}\t${skill.description}\n`);
    for (const warning of result.warnings) writeError(`[warn] ${warning}\n`);
    return 0;
  }

  for (const skill of skills) write(`[ok] ${skill.name} (${skill.scope})\n`);
  for (const warning of result.warnings) write(`[warn] ${warning}\n`);
  if (skills.length === 0 && result.warnings.length === 0) write('没有发现需要校验的 Skill。\n');
  write(`校验${valid ? '通过' : '发现问题'}：${skills.length} 个有效 Skill，${result.warnings.length} 条警告。\n`);
  return valid ? 0 : 1;
}
