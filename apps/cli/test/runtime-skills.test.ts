import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from '@forgex/shared';
import { loadConfig } from '../src/config/load-config.js';
import { createRuntime } from '../src/runtime/create-runtime.js';

const silent = createLogger({ level: 'silent' });
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('runtime Skills', () => {
  it('discovers a project skill and loads it through the Agent dispatcher', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'forgex-runtime-skills-'));
    directories.push(directory);
    const skillDirectory = join(directory, '.agents', 'skills', 'workspace-proof');
    await mkdir(skillDirectory, { recursive: true });
    await writeFile(join(skillDirectory, 'SKILL.md'), [
      '---',
      'name: workspace-proof',
      'description: Provides a test instruction from the active workspace.',
      '---',
      '',
      'Use the project-specific validation checklist.',
    ].join('\n'), 'utf8');
    await mkdir(join(skillDirectory, 'references'), { recursive: true });
    await writeFile(join(skillDirectory, 'references', 'checklist.md'), '# Extra checks\nCheck the generated artifacts.', 'utf8');
    await writeFile(join(directory, 'forgex.config.json'), JSON.stringify({ memory: { enabled: false } }), 'utf8');
    const loaded = loadConfig({ cwd: directory, env: {}, skipGlobal: true, skipCredentials: true, logger: silent });
    const runtime = createRuntime({ cwd: directory, loaded, logger: silent });

    try {
      expect(runtime.agent.dispatcher.registeredToolNames()).toContain('load_skill');
      const result = await runtime.agent.dispatcher.execute({
        id: 'skill-load-1',
        type: 'function',
        function: { name: 'load_skill', arguments: JSON.stringify({ skill_name: 'workspace-proof' }) },
      }, {
        sessionId: runtime.agent.sessionId,
        signal: new AbortController().signal,
      });

      expect(result.ok).toBe(true);
      expect(JSON.stringify(result.data)).toContain('Use the project-specific validation checklist.');
      expect(JSON.stringify(result.data)).toContain('references/checklist.md');

      const referenceResult = await runtime.agent.dispatcher.execute({
        id: 'skill-reference-load-1',
        type: 'function',
        function: { name: 'load_skill', arguments: JSON.stringify({
          skill_name: 'workspace-proof',
          reference_path: 'references/checklist.md',
        }) },
      }, {
        sessionId: runtime.agent.sessionId,
        signal: new AbortController().signal,
      });

      expect(referenceResult.ok).toBe(true);
      expect(JSON.stringify(referenceResult.data)).toContain('Check the generated artifacts.');
    } finally {
      await runtime.close();
    }
  });
});
