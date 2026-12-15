import { describe, expect, it } from 'vitest';
import {
  buildRemoteCommand,
  isInsideRemoteRoot,
  normalizeRemoteRoot,
  quoteRemoteArg,
  resolveRemotePath,
} from '../src/ssh/ssh-remote.js';

describe('远端工作目录守卫', () => {
  it('规范化绝对路径并去掉多余斜杠', () => {
    expect(normalizeRemoteRoot('/srv/app')).toBe('/srv/app');
    expect(normalizeRemoteRoot('/srv//app/')).toBe('/srv/app');
    expect(normalizeRemoteRoot('/')).toBe('/');
  });

  it('拒绝相对路径、控制字符与 . / .. 段', () => {
    expect(() => normalizeRemoteRoot('srv/app')).toThrowError(/绝对路径/);
    expect(() => normalizeRemoteRoot('/srv/../etc')).toThrowError(/\.\./);
    expect(() => normalizeRemoteRoot('/srv/\u0001app')).toThrowError(/控制字符/);
  });

  it('相对路径按工作目录解析，绝对路径必须落在目录内', () => {
    expect(resolveRemotePath('/srv/app', 'src/index.ts')).toBe('/srv/app/src/index.ts');
    expect(resolveRemotePath('/srv/app', '/srv/app/dist')).toBe('/srv/app/dist');
    expect(resolveRemotePath('/srv/app', '.')).toBe('/srv/app');
    expect(() => resolveRemotePath('/srv/app', '/etc/passwd')).toThrowError(/不在授权的工作目录/);
    expect(() => resolveRemotePath('/srv/app', '../../etc/passwd')).toThrowError(/不允许包含 \.\./);
  });

  it('前缀判断不会被相似目录名绕过', () => {
    expect(isInsideRemoteRoot('/srv/app', '/srv/app')).toBe(true);
    expect(isInsideRemoteRoot('/srv/app', '/srv/app/src')).toBe(true);
    expect(isInsideRemoteRoot('/srv/app', '/srv/app-secrets')).toBe(false);
  });
});

describe('远端命令构造', () => {
  it('每个参数单独单引号转义，阻断 shell 注入', () => {
    expect(quoteRemoteArg('plain')).toBe("'plain'");
    expect(quoteRemoteArg("a'b")).toBe("'a'\\''b'");
    expect(buildRemoteCommand('git', ['status', '--short'], '/srv/app')).toBe(
      "cd -- '/srv/app' && exec 'git' 'status' '--short'",
    );
  });

  it('参数里的命令分隔符只作为普通字符被转义', () => {
    const command = buildRemoteCommand('echo', ['hi; rm -rf /'], '/srv/app');
    expect(command).toBe("cd -- '/srv/app' && exec 'echo' 'hi; rm -rf /'");
  });

  it('拒绝带路径或 shell 元字符的程序名', () => {
    expect(() => buildRemoteCommand('/bin/sh', [], '/srv/app')).toThrowError(/程序名无效/);
    expect(() => buildRemoteCommand('git; rm', [], '/srv/app')).toThrowError(/程序名无效/);
    expect(() => buildRemoteCommand('', [], '/srv/app')).toThrowError(/程序名无效/);
  });

  it('拒绝参数中的控制字符', () => {
    expect(() => buildRemoteCommand('git', ['a\u0000b'], '/srv/app')).toThrowError(/控制字符/);
  });
});
