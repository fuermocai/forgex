/** Manage the local Sign in with ChatGPT connection. */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { stderr, stdout } from 'node:process';
import { ForgeError } from '@forgex/shared';
import { flagString, type ParsedArgs } from '../args.js';
import { defaultConfigPath, readExistingConfig, writeJsonConfig } from '../runtime/connect-core.js';
import {
  createChatGptAccessTokenProvider,
  defaultChatGptAuthPath,
  readChatGptAuthStore,
  signInWithChatGpt,
  signOutFromChatGpt,
} from '../runtime/chatgpt-auth.js';

const DEFAULT_CHATGPT_MODEL = 'gpt-6.2-sol';

/** Handles local ChatGPT sign-in, status, and sign-out commands. */
export async function authCommand(args: ParsedArgs, options: { cwd: string }): Promise<number> {
  const action = args.positionals[0] ?? 'status';
  const authPath = defaultChatGptAuthPath();
  if (action === 'status') {
    const store = await readChatGptAuthStore(authPath);
    const profile = store?.activeClientId
      ? store.profiles.find((entry) => entry.clientId === store.activeClientId)
      : store?.profiles[0];
    if (!profile?.accessToken && !profile?.refreshToken) {
      stdout.write('ChatGPT: 未连接。运行 `forgex auth login` 登录并授权计划用量。\n');
      return 0;
    }
    if (!profile.scopes.includes('chatgpt.tokens.use.direct')) {
      stdout.write('ChatGPT: 已登录，但未授权计划用量。运行 `forgex auth login` 重新授权。\n');
      return 1;
    }
    stdout.write(`ChatGPT 计划用量：已连接${profile.email ? `（${profile.email}）` : ''}\n`);
    stdout.write(`凭证文件：${authPath}\n`);
    return 0;
  }
  if (action === 'logout') {
    const removed = await signOutFromChatGpt(authPath);
    stdout.write(removed
      ? '已清除本机 ChatGPT 访问令牌；如需撤销应用授权，请在 ChatGPT 设置的连接管理页操作。\n'
      : '本机没有已连接的 ChatGPT 账号。\n');
    return 0;
  }
  if (action !== 'login') {
    stderr.write('用法：forgex auth login|status|logout [--config <path>] [--model <slug>]\n');
    return 2;
  }

  stdout.write('正在打开浏览器连接 ChatGPT，并请求 ChatGPT 计划用量授权…\n');
  const profile = await signInWithChatGpt({ path: authPath, appName: 'ForgeX' });
  const token = await createChatGptAccessTokenProvider(authPath)();
  const selectedModel = flagString(args.flags, 'model') ?? await discoverFirstModel(token) ?? DEFAULT_CHATGPT_MODEL;
  const configArgument = flagString(args.flags, 'config') ?? process.env.FORGEX_CONFIG ?? defaultConfigPath();
  const expandedConfigPath = configArgument.startsWith('~/') || configArgument.startsWith('~\\')
    ? resolve(homedir(), configArgument.slice(2))
    : configArgument;
  const configPath = resolve(options.cwd, expandedConfigPath);
  writeChatGptModelConfig(configPath, selectedModel);
  stdout.write(`ChatGPT 计划用量已连接${profile.email ? `（${profile.email}）` : ''}。\n`);
  stdout.write(`当前模型：${selectedModel}\n配置文件：${configPath}\n`);
  stdout.write('现在可运行 `forgex chat` 或 `forgex run "检查当前项目"`。\n');
  return 0;
}

async function discoverFirstModel(accessToken: string): Promise<string | undefined> {
  try {
    const response = await fetch('https://api.openai.com/v1/models', {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    });
    if (!response.ok) return undefined;
    const value = await response.json() as unknown;
    if (!isRecord(value) || !Array.isArray(value.models)) return undefined;
    const model = value.models.find((entry): entry is Record<string, unknown> =>
      isRecord(entry) && entry.visibility === 'list' && typeof entry.slug === 'string' && entry.slug.length > 0,
    );
    return model && typeof model.slug === 'string' ? model.slug : undefined;
  } catch {
    return undefined;
  }
}

function writeChatGptModelConfig(path: string, modelName: string): void {
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as unknown;
      if (!isRecord(parsed)
        || (parsed.model !== undefined && !isRecord(parsed.model))
        || (parsed.models !== undefined && !Array.isArray(parsed.models))) {
        throw new Error('config root/model must be objects and models must be an array');
      }
    } catch (error) {
      throw new ForgeError('CONFIG_INVALID', `Refusing to replace invalid config file: ${path}`, { cause: error });
    }
  }
  const existing = readExistingConfig(path);
  const model = { ...existing.model };
  delete model.apiKey;
  delete model.apiKeyEnv;
  delete model.headers;
  delete model.promptCacheKey;
  const updated: Record<string, unknown> = {
    ...existing,
    model: {
      ...model,
      protocol: 'openai-responses',
      baseUrl: 'https://api.openai.com/v1',
      model: modelName,
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      name: 'OpenAI ChatGPT plan',
      maxRetries: 0,
      stream: true,
    },
  };
  if (Array.isArray(existing.models)) {
    updated.models = [
      ...existing.models.filter((entry) => !isRecord(entry) || entry.id !== 'chatgpt-plan'),
      {
        id: 'chatgpt-plan',
        protocol: 'openai-responses',
        baseUrl: 'https://api.openai.com/v1',
        model: modelName,
        contextWindow: 128_000,
        maxOutputTokens: 16_384,
        capabilities: ['chat'],
        costTier: 3,
        speedTier: 3,
        name: 'OpenAI ChatGPT plan',
      },
    ];
    updated.modelRoles = {
      ...(isRecord(existing.modelRoles) ? existing.modelRoles : {}),
      default: 'chatgpt-plan',
    };
  }
  writeJsonConfig(path, updated);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
