import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { Client, ConnectConfig, SFTPWrapper } from 'ssh2';
import { ForgeError, type JsonValue } from '@forgex/shared';
import type { GuardedSpec } from './ssh-guard.js';
import { buildRemoteCommand } from './ssh-remote.js';
import type {
  RemoteFileSession,
  RemotePathStat,
  RemoteProgramSpec,
  RemoteReadOptions,
  RemoteReadResult,
  SshExecuteResult,
  SshExecSpec,
  SshHostConfig,
} from './types.js';

const CONNECT_TIMEOUT_MS = 10_000;
type Endpoint = Pick<SshHostConfig, 'host' | 'port' | 'username'>;

async function readPrivateKey(path: string, signal: AbortSignal): Promise<Buffer> {
  let data: Buffer | undefined;
  try {
    signal.throwIfAborted();
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      signal.throwIfAborted();
      const info = await file.stat();
      signal.throwIfAborted();
      if (!info.isFile() || info.size < 1 || info.size > 1024 * 1024) throw new Error();
      data = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await file.read(data, offset, data.length - offset, null);
        signal.throwIfAborted();
        if (!bytesRead) throw new Error();
        offset += bytesRead;
      }
    } finally {
      await file.close();
    }
    signal.throwIfAborted();
    return data;
  } catch {
    data?.fill(0);
    signal.throwIfAborted();
    throw new ForgeError('SSH_AUTH_FAILED', '无法读取私钥，请检查文件路径和读取权限');
  }
}

/** Own the transport until the caller finishes, including failures before ready. */
async function withClient<T>(signal: AbortSignal | undefined, start: (
  client: Client, resolve: (value: T) => void, reject: (error: Error) => void,
) => void): Promise<T> {
  // ssh2 optionally loads the native cpu-features addon. Keep it out of CLI
  // startup so commands such as --version do not initialize SSH dependencies.
  const { default: ssh2 } = await import('ssh2');
  const client = new ssh2.Client();
  let abort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      abort = () => reject(new ForgeError('ABORTED', 'SSH 操作已取消'));
      if (signal?.aborted) { abort(); return; }
      signal?.addEventListener('abort', abort, { once: true });
      client.on('error', (error: Error & { level?: string }) => {
        if (error.level === 'client-timeout') reject(new ForgeError('TOOL_TIMEOUT', 'SSH 连接超时'));
        else if (error.level === 'client-authentication') reject(new ForgeError('SSH_AUTH_FAILED', 'SSH 私钥认证失败'));
        else reject(new ForgeError('SSH_CONNECTION_FAILED', 'SSH 连接失败，请检查主机、端口和网络'));
      });
      client.once('close', () => reject(new ForgeError('SSH_CONNECTION_FAILED', 'SSH 连接已关闭')));
      start(client, resolve, reject);
    });
  } finally {
    if (abort) signal?.removeEventListener('abort', abort);
    client.destroy();
  }
}

function fingerprintOf(hex: string): string {
  if (!/^[a-f0-9]{64}$/.test(hex)) throw new ForgeError('SSH_HOSTKEY_MISMATCH', '无效的服务器主机指纹');
  return 'SHA256:' + Buffer.from(hex, 'hex').toString('base64').replace(/=+$/, '');
}

function endpointConfig(host: Endpoint, timeout = CONNECT_TIMEOUT_MS): ConnectConfig {
  return { host: host.host, port: host.port ?? 22, username: host.username, readyTimeout: timeout, hostHash: 'sha256' };
}

async function authenticate(
  client: Client, host: SshHostConfig, reject: (err: Error) => void, signal?: AbortSignal, timeout = CONNECT_TIMEOUT_MS,
): Promise<void> {
  if (!host.hostKeyFingerprint) throw new ForgeError('SSH_HOSTKEY_MISSING', '请先核对并信任主机指纹');
  const deadline = AbortSignal.timeout(timeout);
  const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  // A kernel open/read may outlive cancellation. Release the caller immediately;
  // readPrivateKey disposes the eventual descriptor/buffer before control can reach connect().
  const onTimeout = () => reject(new ForgeError('TOOL_TIMEOUT', '读取私钥超时'));
  deadline.addEventListener('abort', onTimeout, { once: true });
  let privateKey: Buffer | undefined;
  try {
    privateKey = await readPrivateKey(host.privateKeyPath, readSignal);
    readSignal.throwIfAborted();
    client.connect({
      ...endpointConfig(host, timeout),
      privateKey,
      authHandler: ['publickey'],
      hostVerifier: (hex: string) => {
        // Retain compatibility with existing configurations using ssh2's hex digest.
        if (host.hostKeyFingerprint === fingerprintOf(hex) || host.hostKeyFingerprint === hex) return true;
        reject(new ForgeError('SSH_HOSTKEY_MISMATCH', '主机指纹不匹配，已阻止连接。请重新核对指纹'));
        return false;
      },
    });
  } catch (err) {
    if (err instanceof ForgeError) throw err;
    readSignal.throwIfAborted();
    throw new ForgeError('SSH_AUTH_FAILED', '私钥无效或已加密，请选择可读取的无口令私钥');
  } finally {
    deadline.removeEventListener('abort', onTimeout);
    privateKey?.fill(0);
  }
}

export class SshClient {
  probeHostKey(host: Endpoint, signal: AbortSignal): Promise<string> {
    return withClient<string>(signal, (client, resolve) => {
      client.connect({ ...endpointConfig(host), authHandler: [], hostVerifier: (hex: string) => {
        resolve(fingerprintOf(hex));
        // Reject the handshake before ssh2 can start user authentication.
        return false;
      } });
    });
  }

  testConnection(host: SshHostConfig, signal: AbortSignal): Promise<void> {
    return withClient<void>(signal, (client, resolve, reject) => {
      client.once('ready', resolve);
      void authenticate(client, host, reject, signal).catch(reject);
    });
  }

  async execute(spec: SshExecSpec, guard: GuardedSpec, signal?: AbortSignal): Promise<SshExecuteResult> {
    const { host, command } = guard;
    const result = await this.runChannel(
      host,
      command.shellCommand,
      { timeoutMs: Math.min(command.timeoutMs, 30_000), maxOutputBytes: Math.min(command.maxOutputBytes, 256 * 1024) },
      signal,
    );
    return {
      ...result,
      action: command.action,
      input: spec.action as unknown as JsonValue,
    };
  }

  /**
   * 执行结构化远端程序（program + args）。
   *
   * 命令字符串由 buildRemoteCommand 生成：每个参数单独单引号转义，
   * 这里不做任何二次拼接，也不接受调用方传入的整条命令。
   */
  async execProgram(host: SshHostConfig, spec: RemoteProgramSpec, signal?: AbortSignal): Promise<SshExecuteResult> {
    const command = buildRemoteCommand(spec.program, spec.args, spec.cwd);
    const result = await this.runChannel(
      host,
      command,
      {
        timeoutMs: Math.min(spec.timeoutMs ?? 120_000, 120_000),
        maxOutputBytes: Math.min(spec.maxOutputBytes ?? 256 * 1024, 256 * 1024),
      },
      signal,
    );
    return {
      ...result,
      action: `exec:${spec.program}`,
      input: { program: spec.program, args: [...spec.args], cwd: spec.cwd } as unknown as JsonValue,
    };
  }

  /** 执行一条已经构造好的远端命令，收集 stdout/stderr 并按上限截断 */
  private async runChannel(
    host: SshHostConfig,
    shellCommand: string,
    limits: { timeoutMs: number; maxOutputBytes: number },
    signal?: AbortSignal,
  ): Promise<Omit<SshExecuteResult, 'action' | 'input'>> {
    const started = Date.now();
    const limit = limits.maxOutputBytes;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let exitCode: number | null = null;
    let timer: NodeJS.Timeout | undefined;
    let connectionError: string | undefined;
    try {
      exitCode = await withClient<number | null>(signal, (client, resolve, reject) => {
        client.once('ready', () => {
          timer = setTimeout(() => { timedOut = true; resolve(null); }, limits.timeoutMs);
          client.exec(shellCommand, (err, channel) => {
            if (err) { reject(new ForgeError('SSH_EXEC_FAILED', '无法启动远程诊断')); return; }
            channel.on('error', () => reject(new ForgeError('SSH_EXEC_FAILED', '远程诊断通道失败')));
            channel.once('close', (code: number | undefined) => resolve(code ?? null));
            channel.on('data', (chunk: Buffer) => {
              const data = chunk.subarray(0, limit - stdoutBytes);
              if (data.length) stdout.push(data);
              stdoutBytes += data.length;
              if (data.length < chunk.length) truncated = true;
            });
            channel.stderr.on('data', (chunk: Buffer) => {
              const data = chunk.subarray(0, Math.floor(limit / 2) - stderrBytes);
              if (data.length) stderr.push(data);
              stderrBytes += data.length;
              if (data.length < chunk.length) truncated = true;
            });
          });
        });
        void authenticate(client, host, reject, signal).catch(reject);
      });
    } catch (err) {
      if (!signal?.aborted) throw err;
      connectionError = 'SSH 操作已取消';
    } finally {
      clearTimeout(timer);
    }
    return {
      exitCode, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(),
      truncated, timedOut, durationMs: Date.now() - started,
      ...(connectionError ? { connectionError } : {}),
    };
  }

  /* ---------------------------------------------------------------- */
  /* SFTP：远端文件读写（不做 shell 拼接，路径由调用方先行校验）           */
  /* ---------------------------------------------------------------- */

  /**
   * 在一条 SFTP 通道内执行多次文件操作。
   *
   * 写文件/改文件需要 stat + realpath + 写入多步，复用同一连接避免反复握手；
   * 会话内的路径仍需调用方先用 ssh-remote.ts 的守卫校验。
   */
  async withFileSession<T>(
    host: SshHostConfig,
    signal: AbortSignal | undefined,
    run: (session: RemoteFileSession) => Promise<T>,
  ): Promise<T> {
    return this.withSftp(host, signal, (sftp) => run(new SftpFileSession(sftp)));
  }

  /** 打开一条 SFTP 通道执行回调，结束后关闭会话 */
  private async withSftp<T>(
    host: SshHostConfig,
    signal: AbortSignal | undefined,
    run: (sftp: SFTPWrapper) => Promise<T>,
  ): Promise<T> {
    return withClient<T>(signal, (client, resolve, reject) => {
      client.once('ready', () => {
        client.sftp((err, sftp) => {
          if (err) {
            reject(new ForgeError('SSH_SFTP_FAILED', '远端未启用 SFTP 子系统'));
            return;
          }
          run(sftp).then(
            (value) => { sftp.end(); resolve(value); },
            (error: Error) => { sftp.end(); reject(error); },
          );
        });
      });
      void authenticate(client, host, reject, signal).catch(reject);
    });
  }
}

/** SFTP 会话实现：所有方法都对错误做固定文案封装，避免把远端输出带进错误信息 */
export class SftpFileSession implements RemoteFileSession {
  constructor(private readonly sftp: SFTPWrapper) {}

  stat(path: string): Promise<RemotePathStat | null> {
    return new Promise((resolve, reject) => {
      this.sftp.stat(path, (err, stats) => {
        if (err) {
          // SFTP_STATUS_CODE.NO_SUCH_FILE = 2；不存在按"没有该路径"返回，其余按失败上报
          if ((err as { code?: number }).code === 2) { resolve(null); return; }
          reject(new ForgeError('SSH_SFTP_FAILED', `无法读取远端路径属性（${path}）`));
          return;
        }
        resolve({
          path,
          size: stats.size,
          mode: stats.mode,
          isDirectory: stats.isDirectory(),
          modifiedMs: typeof stats.mtime === 'number' ? stats.mtime * 1000 : null,
        });
      });
    });
  }

  realpath(path: string): Promise<string> {
    return new Promise((resolve, reject) => {
      this.sftp.realpath(path, (err, resolved) => {
        if (err || typeof resolved !== 'string') {
          reject(new ForgeError('SSH_PATH_INVALID', `远端路径无法解析（${path}）`));
          return;
        }
        resolve(resolved);
      });
    });
  }

  listDir(path: string): Promise<RemotePathStat[]> {
    return new Promise((resolve, reject) => {
      this.sftp.readdir(path, (err, entries) => {
        if (err) {
          reject(new ForgeError('SSH_SFTP_FAILED', `无法列出远端目录（${path}）`));
          return;
        }
        resolve(entries
          .filter((entry) => entry.filename !== '.' && entry.filename !== '..')
          .map((entry) => ({
            path: path === '/' ? `/${entry.filename}` : `${path}/${entry.filename}`,
            size: entry.attrs.size,
            mode: entry.attrs.mode,
            isDirectory: entry.attrs.isDirectory(),
            modifiedMs: typeof entry.attrs.mtime === 'number' ? entry.attrs.mtime * 1000 : null,
          })));
      });
    });
  }

  /**
   * 按行读取；超过 limit/maxBytes 时中断流并标记截断。
   * 中途截断时无法得知总行数，返回 totalLines=null。
   */
  async readText(path: string, options: RemoteReadOptions = {}): Promise<RemoteReadResult> {
    const startLine = Math.max(1, options.startLine ?? 1);
    const limit = Math.max(1, options.limit ?? 400);
    const maxBytes = Math.max(1024, options.maxBytes ?? 128 * 1024);
    const stat = await this.stat(path);
    if (!stat) throw new ForgeError('SSH_PATH_MISSING', `远端文件不存在（${path}）`);
    if (stat.isDirectory) throw new ForgeError('SSH_PATH_INVALID', `远端路径是目录，不是文件（${path}）`);

    const stream = this.sftp.createReadStream(path) as unknown as Readable;
    const decoder = new StringDecoder('utf8');
    return new Promise((resolve, reject) => {
      const selected: string[] = [];
      let pending = '';
      let consumedLines = 0;
      let bytes = 0;
      let truncated = false;
      let settled = false;

      const finish = (total: number | null): void => {
        if (settled) return;
        settled = true;
        stream.destroy();
        resolve({
          text: selected.join('\n'),
          startLine,
          endLine: startLine + Math.max(0, selected.length - 1),
          totalLines: total,
          sizeBytes: stat.size,
          truncated,
        });
      };

      stream.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        pending += decoder.write(chunk);
        const parts = pending.split('\n');
        pending = parts.pop() ?? '';
        for (const raw of parts) {
          consumedLines += 1;
          if (consumedLines >= startLine && selected.length < limit) {
            selected.push(raw.replace(/\r$/, ''));
          }
        }
        if (selected.length >= limit || bytes >= maxBytes) {
          truncated = true;
          finish(null);
        }
      });
      stream.on('error', () => {
        if (settled) return;
        settled = true;
        reject(new ForgeError('SSH_SFTP_FAILED', `读取远端文件失败（${path}）`));
      });
      stream.on('end', () => {
        if (settled) return;
        const tail = pending + decoder.end();
        if (tail.length > 0) {
          consumedLines += 1;
          if (consumedLines >= startLine && selected.length < limit) selected.push(tail.replace(/\r$/, ''));
        }
        finish(selected.length < limit ? consumedLines : null);
      });
    });
  }

  writeText(path: string, content: string): Promise<{ bytes: number }> {
    const data = Buffer.from(content, 'utf8');
    return new Promise((resolve, reject) => {
      this.sftp.writeFile(path, data, { encoding: 'utf8', mode: 0o644 }, (err) => {
        if (err) {
          reject(new ForgeError('SSH_SFTP_FAILED', `写入远端文件失败（${path}）`));
          return;
        }
        resolve({ bytes: data.byteLength });
      });
    });
  }
}
