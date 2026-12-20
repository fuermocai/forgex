import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLoadSkillTool, discoverSkills, loadSkillInstructions } from '../src/agent/skills.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('local Skills', () => {
  it('discovers only valid skill metadata and gives project skills precedence', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgex-skills-'));
    directories.push(root);
    const project = join(root, 'project');
    const user = join(root, 'user');
    const projectSkills = join(project, '.agents', 'skills');
    const userSkills = join(user, '.agents', 'skills');
    await writeSkill(projectSkills, 'code-review', [
      '---',
      'name: code-review',
      'description: >-',
      '  Reviews changes and highlights defects. Use when reviewing code.',
      'license: MIT',
      'metadata:',
      '  owner: team',
      '---',
      '',
      'Project review instructions.',
    ].join('\n'));
    await writeSkill(userSkills, 'code-review', [
      '---',
      'name: code-review',
      'description: Reviews any code.',
      '---',
      'User review instructions.',
    ].join('\n'));
    await writeSkill(userSkills, 'translate', [
      '---',
      'name: translate',
      'description: Translates short text between languages.',
      '---',
      'Keep names unchanged.',
    ].join('\n'));
    await writeSkill(projectSkills, 'bad-name', [
      '---',
      'name: different-name',
      'description: This folder and metadata do not match.',
      '---',
      'Invalid skill.',
    ].join('\n'));

    const result = discoverSkills([
      { scope: 'project', path: projectSkills, boundary: project },
      { scope: 'user', path: userSkills, boundary: user },
    ]);

    expect(result.skills.map(({ name, scope }) => [name, scope])).toEqual([
      ['code-review', 'project'],
      ['translate', 'user'],
    ]);
    expect(result.warnings.some((warning) => warning.includes('duplicate skill name'))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('invalid frontmatter'))).toBe(true);
    expect('body' in (result.skills[0] ?? {})).toBe(false);
  });

  it('loads only the Markdown body and exposes discovered names to the tool schema', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgex-skills-load-'));
    directories.push(root);
    const skillsRoot = join(root, 'skills');
    await writeSkill(skillsRoot, 'release-notes', [
      '---',
      'name: release-notes',
      'description: Prepares concise release notes.',
      '---',
      '',
      '# Release notes',
      '',
      'Group changes by user impact.',
    ].join('\n'));

    const result = discoverSkills([{ scope: 'project', path: skillsRoot, boundary: root }]);
    const skill = result.skills.find((entry) => entry.name === 'release-notes');
    if (!skill) throw new Error('Expected the release-notes skill to be discovered.');
    const tool = createLoadSkillTool(result.skills);

    await expect(loadSkillInstructions(skill)).resolves.toBe('# Release notes\n\nGroup changes by user impact.');
    expect(tool.parameters.safeParse({ skill_name: 'release-notes' }).success).toBe(true);
    expect(tool.parameters.safeParse({ skill_name: 'missing' }).success).toBe(false);
    expect(tool.description).toContain('"release-notes" (project)');
    expect(tool.description).toContain('Prepares concise release notes.');
    expect(tool.description).not.toContain('# Release notes');
  });

  it('rejects instructions changed after startup and skips oversized files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgex-skills-change-'));
    directories.push(root);
    const skillsRoot = join(root, 'skills');
    const skillPath = await writeSkill(skillsRoot, 'safe-skill', [
      '---',
      'name: safe-skill',
      'description: Provides safe local guidance.',
      '---',
      'Original body.',
    ].join('\n'));
    await writeSkill(skillsRoot, 'oversized', [
      '---',
      'name: oversized',
      'description: A file that exceeds the supported limit.',
      '---',
      'x'.repeat(64 * 1024),
    ].join('\n'));
    const discovered = discoverSkills([{ scope: 'project', path: skillsRoot, boundary: root }]);
    const skill = discovered.skills.find((entry) => entry.name === 'safe-skill');
    if (!skill) throw new Error('Expected the safe-skill skill to be discovered.');

    await writeFile(skillPath, [
      '---',
      'name: safe-skill',
      'description: Provides changed local guidance.',
      '---',
      'Changed body.',
    ].join('\n'), 'utf8');

    await expect(loadSkillInstructions(skill)).rejects.toMatchObject({ code: 'SKILL_VALIDATION_FAILED' });
    expect(discovered.skills.some((entry) => entry.name === 'oversized')).toBe(false);
  });

  it('bounds the number of direct entries inspected in one skill root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgex-skills-entry-limit-'));
    directories.push(root);
    const skillsRoot = join(root, 'skills');
    await mkdir(skillsRoot, { recursive: true });
    await Promise.all(Array.from({ length: 513 }, (_, index) =>
      writeFile(join(skillsRoot, `entry-${index}.txt`), '', 'utf8'),
    ));

    const result = discoverSkills([{ scope: 'project', path: skillsRoot, boundary: root }]);

    expect(result.skills).toHaveLength(0);
    expect(result.warnings.some((warning) => warning.includes('Skill root entry limit reached (512)'))).toBe(true);
  });

  it('reports skill-shaped folders with invalid names or missing files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgex-skills-invalid-layout-'));
    directories.push(root);
    const skillsRoot = join(root, 'skills');
    await writeSkill(skillsRoot, 'invalid name', [
      '---',
      'name: invalid-name',
      'description: This folder name is invalid.',
      '---',
      'Ignored instructions.',
    ].join('\n'));
    await mkdir(join(skillsRoot, 'missing-skill-file'), { recursive: true });

    const result = discoverSkills([{ scope: 'project', path: skillsRoot, boundary: root }]);

    expect(result.skills).toHaveLength(0);
    expect(result.warnings.some((warning) => warning.includes('invalid directory name'))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('without SKILL.md'))).toBe(true);
  });

  it('reports an existing skill root that escapes its configured boundary', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgex-skills-boundary-'));
    directories.push(root);
    const boundary = join(root, 'workspace');
    const outsideRoot = join(root, 'outside-skills');
    await mkdir(boundary, { recursive: true });
    await mkdir(outsideRoot, { recursive: true });

    const result = discoverSkills([{ scope: 'project', path: outsideRoot, boundary }]);

    expect(result.skills).toHaveLength(0);
    expect(result.warnings).toEqual([`Skipped skill root outside its boundary: ${outsideRoot}`]);
  });
});

async function writeSkill(root: string, name: string, content: string): Promise<string> {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  const filePath = join(directory, 'SKILL.md');
  await writeFile(filePath, content, 'utf8');
  return filePath;
}
