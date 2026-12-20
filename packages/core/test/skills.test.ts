import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLoadSkillTool, discoverSkills, listSkillReferences, loadSkillInstructions, loadSkillReference } from '../src/agent/skills.js';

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

  it('lists bounded Markdown references and loads a selected reference on demand', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgex-skills-references-'));
    directories.push(root);
    const skillsRoot = join(root, 'skills');
    await writeSkill(skillsRoot, 'migration-guide', [
      '---',
      'name: migration-guide',
      'description: Helps plan a safe migration.',
      '---',
      'Use the reference when version-specific details are needed.',
    ].join('\n'));
    const skillDirectory = join(skillsRoot, 'migration-guide');
    const referencesDirectory = join(skillDirectory, 'references');
    await mkdir(join(referencesDirectory, 'versions'), { recursive: true });
    await writeFile(join(referencesDirectory, 'overview.md'), '# Migration overview\n', 'utf8');
    await writeFile(join(referencesDirectory, 'versions', 'v2.md'), '# Version 2 notes\n', 'utf8');
    await writeFile(join(referencesDirectory, 'automation.js'), 'must not be listed', 'utf8');
    const skill = discoverSkills([{ scope: 'project', path: skillsRoot, boundary: root }]).skills[0];
    if (!skill) throw new Error('Expected migration-guide to be discovered.');
    const tool = createLoadSkillTool([skill]);

    expect(listSkillReferences(skill)).toEqual({
      paths: ['references/overview.md', 'references/versions/v2.md'],
      truncated: false,
      warnings: [],
    });
    expect(tool.parameters.safeParse({ skill_name: 'migration-guide', reference_path: 'references/overview.md' }).success).toBe(true);
    expect(tool.parameters.safeParse({ skill_name: 'migration-guide', reference_path: 'references/../outside.md' }).success).toBe(false);
    await expect(loadSkillReference(skill, 'references/versions/v2.md')).resolves.toBe('# Version 2 notes\n');
    await expect(loadSkillReference(skill, 'references/../outside.md')).rejects.toMatchObject({ code: 'SKILL_VALIDATION_FAILED' });
  });

  it('rejects oversized reference files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgex-skills-reference-size-'));
    directories.push(root);
    const skillsRoot = join(root, 'skills');
    await writeSkill(skillsRoot, 'bounded-reference', [
      '---',
      'name: bounded-reference',
      'description: Loads bounded reference files.',
      '---',
      'Reference files are limited.',
    ].join('\n'));
    const referencesDirectory = join(skillsRoot, 'bounded-reference', 'references');
    await mkdir(referencesDirectory, { recursive: true });
    await writeFile(join(referencesDirectory, 'large.md'), 'x'.repeat(64 * 1024 + 1), 'utf8');
    const skill = discoverSkills([{ scope: 'project', path: skillsRoot, boundary: root }]).skills[0];
    if (!skill) throw new Error('Expected bounded-reference to be discovered.');

    expect(listSkillReferences(skill)).toMatchObject({
      paths: [],
      warnings: [expect.stringContaining('oversized')],
    });
    await expect(loadSkillReference(skill, 'references/large.md')).rejects.toMatchObject({ code: 'SKILL_VALIDATION_FAILED' });
  });

  it('caps the reference catalog returned to the Agent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgex-skills-reference-list-limit-'));
    directories.push(root);
    const skillsRoot = join(root, 'skills');
    await writeSkill(skillsRoot, 'many-references', [
      '---',
      'name: many-references',
      'description: Has many reference documents.',
      '---',
      'Load a reference only when needed.',
    ].join('\n'));
    const referencesDirectory = join(skillsRoot, 'many-references', 'references');
    await mkdir(referencesDirectory, { recursive: true });
    await Promise.all(Array.from({ length: 65 }, (_, index) =>
      writeFile(join(referencesDirectory, `reference-${index}.md`), 'reference', 'utf8'),
    ));
    const skill = discoverSkills([{ scope: 'project', path: skillsRoot, boundary: root }]).skills[0];
    if (!skill) throw new Error('Expected many-references to be discovered.');

    const result = listSkillReferences(skill);

    expect(result.paths).toHaveLength(64);
    expect(result.truncated).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('catalog limit'))).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('does not list or follow symlinked reference files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgex-skills-reference-link-'));
    directories.push(root);
    const skillsRoot = join(root, 'skills');
    await writeSkill(skillsRoot, 'linked-reference', [
      '---',
      'name: linked-reference',
      'description: Reads local references safely.',
      '---',
      'References are local Markdown files.',
    ].join('\n'));
    const referencesDirectory = join(skillsRoot, 'linked-reference', 'references');
    await mkdir(referencesDirectory, { recursive: true });
    const outsideFile = join(root, 'outside.md');
    await writeFile(outsideFile, 'outside the skill root', 'utf8');
    await symlink(outsideFile, join(referencesDirectory, 'outside.md'));
    const skill = discoverSkills([{ scope: 'project', path: skillsRoot, boundary: root }]).skills[0];
    if (!skill) throw new Error('Expected linked-reference to be discovered.');

    expect(listSkillReferences(skill)).toMatchObject({
      paths: [],
      warnings: [expect.stringContaining('symbolic link')],
    });
    await expect(loadSkillReference(skill, 'references/outside.md')).rejects.toMatchObject({ code: 'SKILL_VALIDATION_FAILED' });
  });

  it('allows references nested at the documented directory depth', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgex-skills-reference-depth-'));
    directories.push(root);
    const skillsRoot = join(root, 'skills');
    await writeSkill(skillsRoot, 'nested-reference', [
      '---',
      'name: nested-reference',
      'description: Has a deeply nested reference.',
      '---',
      'Use a nested reference.',
    ].join('\n'));
    const parts = Array.from({ length: 8 }, (_, index) => `level-${index + 1}`);
    const referencePath = `references/${[...parts, 'deep.md'].join('/')}`;
    const referenceFile = join(skillsRoot, 'nested-reference', ...referencePath.split('/'));
    await mkdir(join(referenceFile, '..'), { recursive: true });
    await writeFile(referenceFile, '# Deep reference\n', 'utf8');
    const skill = discoverSkills([{ scope: 'project', path: skillsRoot, boundary: root }]).skills[0];
    if (!skill) throw new Error('Expected nested-reference to be discovered.');

    expect(listSkillReferences(skill).paths).toContain(referencePath);
    await expect(loadSkillReference(skill, referencePath)).resolves.toBe('# Deep reference\n');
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
