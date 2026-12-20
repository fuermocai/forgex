import { homedir } from 'node:os';
import { join } from 'node:path';
import type { SkillSearchRoot } from '@forgex/core';

export interface SkillSearchRootOptions {
  homeDirectory?: string;
  workspaceMode?: 'local' | 'remote';
}

/** Builds the skill search roots shared by Agent startup and CLI diagnostics. */
export function createSkillSearchRoots(workspaceRoot: string, options: SkillSearchRootOptions = {}): SkillSearchRoot[] {
  const homeDirectory = options.homeDirectory ?? homedir();
  return [
    ...(options.workspaceMode === 'remote' ? [] : [
      { scope: 'project' as const, path: join(workspaceRoot, '.agents', 'skills'), boundary: workspaceRoot },
      { scope: 'project' as const, path: join(workspaceRoot, '.forgex', 'skills'), boundary: workspaceRoot },
    ]),
    { scope: 'user', path: join(homeDirectory, '.agents', 'skills'), boundary: homeDirectory },
    { scope: 'user', path: join(homeDirectory, '.forgex', 'skills'), boundary: homeDirectory },
  ];
}
