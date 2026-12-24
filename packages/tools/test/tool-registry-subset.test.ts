import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { JsonValue, ToolDefinition } from '@forgex/shared';
import { ToolRegistry } from '../src/index.js';

function fakeTool(name: string, extra: Partial<ToolDefinition> = {}): ToolDefinition<unknown, JsonValue> {
  return {
    name,
    description: `测试工具 ${name}`,
    parameters: z.object({}),
    riskLevel: 'read',
    timeoutMs: 1_000,
    maxOutputBytes: 4_096,
    execute: async () => ({ ok: true, summary: 'ok' }),
    ...extra,
  } as ToolDefinition<unknown, JsonValue>;
}

describe('ToolRegistry 白名单子集', () => {
  it('subsetStrict 返回缺失的工具名', () => {
    const registry = new ToolRegistry([fakeTool('read_file'), fakeTool('write_file')]);
    const { registry: sub, missing } = registry.subsetStrict(['read_file', 'not_registered']);

    expect(sub.names()).toEqual(['read_file']);
    expect(missing).toEqual(['not_registered']);
  });

  it('subset 保持兼容：忽略缺失项，不抛错', () => {
    const registry = new ToolRegistry([fakeTool('read_file')]);
    const sub = registry.subset(['read_file', 'not_registered']);

    expect(sub.names()).toEqual(['read_file']);
  });

  it('缺省即空：全部缺失时返回空注册表与完整 missing 列表', () => {
    const registry = new ToolRegistry([fakeTool('read_file')]);
    const { registry: sub, missing } = registry.subsetStrict(['a', 'b']);

    expect(sub.names()).toEqual([]);
    expect(missing).toEqual(['a', 'b']);
  });

  it('非法 denyInModes 在注册时被拒绝', () => {
    const registry = new ToolRegistry();

    expect(() =>
      registry.register(fakeTool('bad_mode', { denyInModes: ['yolo', 'invalid' as never] })),
    ).toThrowError(/denyInModes/);
  });

  it('合法 denyInModes 可正常注册并保留声明', () => {
    const registry = new ToolRegistry();
    registry.register(fakeTool('remote_tool', { denyInModes: ['yolo'] }));

    expect(registry.get('remote_tool')?.denyInModes).toEqual(['yolo']);
  });

  it('commandPolicy 非法取值被拒绝', () => {
    const registry = new ToolRegistry();

    expect(() =>
      registry.register(fakeTool('bad_exec', { riskLevel: 'execute', commandPolicy: 'shell' as never })),
    ).toThrowError(/commandPolicy/);
  });

  it('commandPolicy=local 必须带 getCommandFacts', () => {
    const registry = new ToolRegistry();

    expect(() =>
      registry.register(fakeTool('local_exec', { riskLevel: 'execute', commandPolicy: 'local' })),
    ).toThrowError(/getCommandFacts/);

    registry.register(fakeTool('ok_exec', {
      riskLevel: 'execute',
      commandPolicy: 'local',
      getCommandFacts: () => ({ program: 'git', args: ['status'] }),
    }));
    expect(registry.get('ok_exec')?.commandPolicy).toBe('local');
  });
});
