import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from '../src/args.js';
import { skillsCommand } from '../src/commands/skills.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('forgex skills', () => {
  it('lists project and user skills using the same precedence roots as Agent runtime', async () => {
    const { workspace, home, configPath } = await setup();
    await writeSkill(join(workspace, '.agents', 'skills'), 'project-check', 'Checks project changes.');
    await writeSkill(join(home, '.agents', 'skills'), 'personal-check', 'Checks a personal preference.');
    const output: string[] = [];

    const code = skillsCommand(parseArgs(['skills', 'list', '--config', configPath]), {
      cwd: workspace,
      homeDirectory: home,
      env: {},
      skipGlobal: true,
      skipCredentials: true,
      write: (text) => output.push(text),
    });

    expect(code).toBe(0);
    expect(output.join('')).toContain('[project] project-check\tChecks project changes.');
    expect(output.join('')).toContain('[user] personal-check\tChecks a personal preference.');
  });

  it('returns a failing status and structured warnings when validation finds malformed skill layouts', async () => {
    const { workspace, configPath } = await setup();
    const skillsRoot = join(workspace, '.agents', 'skills');
    await writeSkill(skillsRoot, 'invalid name', 'This folder name is invalid.');
    await mkdir(join(skillsRoot, 'missing-skill-file'), { recursive: true });
    const output: string[] = [];

    const code = skillsCommand(parseArgs(['skills', 'validate', '--json', '--config', configPath]), {
      cwd: workspace,
      homeDirectory: join(workspace, 'empty-home'),
      env: {},
      skipGlobal: true,
      skipCredentials: true,
      write: (text) => output.push(text),
    });
    const result = JSON.parse(output.join('')) as { valid: boolean; skills: unknown[]; warnings: string[] };

    expect(code).toBe(1);
    expect(result.valid).toBe(false);
    expect(result.skills).toHaveLength(0);
    expect(result.warnings).toHaveLength(2);
  });

  it('validates oversized Skill references and includes them in JSON warnings', async () => {
    const { workspace, configPath } = await setup();
    const skillRoot = join(workspace, '.agents', 'skills', 'oversized-reference');
    await writeSkill(join(workspace, '.agents', 'skills'), 'oversized-reference', 'Checks oversized reference validation.');
    const referencesRoot = join(skillRoot, 'references');
    await mkdir(referencesRoot, { recursive: true });
    await writeFile(join(referencesRoot, 'large.md'), 'x'.repeat(64 * 1024 + 1), 'utf8');
    const output: string[] = [];

    const code = skillsCommand(parseArgs(['skills', 'validate', '--json', '--config', configPath]), {
      cwd: workspace,
      homeDirectory: join(workspace, 'empty-home'),
      env: {},
      skipGlobal: true,
      skipCredentials: true,
      write: (text) => output.push(text),
    });
    const result = JSON.parse(output.join('')) as { valid: boolean; warnings: string[] };

    expect(code).toBe(1);
    expect(result.valid).toBe(false);
    expect(result.warnings).toEqual([expect.stringContaining('oversized')]);
    expect(result.warnings[0]).toContain('large.md');
  });

  it('rejects unknown actions and extra positional arguments', async () => {
    const { workspace } = await setup();
    const errors: string[] = [];
    const code = skillsCommand(parseArgs(['skills', 'remove', 'all']), {
      cwd: workspace,
      writeError: (text) => errors.push(text),
    });

    expect(code).toBe(2);
    expect(errors.join('')).toContain('forgex skills [list|validate]');
  });
});

async function setup(): Promise<{ workspace: string; home: string; configPath: string }> {
  const root = await mkdtemp(join(tmpdir(), 'forgex-skills-command-'));
  directories.push(root);
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  await mkdir(workspace, { recursive: true });
  await mkdir(home, { recursive: true });
  const configPath = join(root, 'forgex.config.json');
  await writeFile(configPath, JSON.stringify({ security: { workspaceRoots: [workspace] } }), 'utf8');
  return { workspace, home, configPath };
}

async function writeSkill(root: string, name: string, description: string): Promise<void> {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'SKILL.md'), [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    '---',
    '',
    'Instructions.',
  ].join('\n'), 'utf8');
}
