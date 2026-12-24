export * from './types.js';
export * from './openai-compatible.js';
export * from './anthropic-messages.js';
export * from './openai-responses.js';
export { ModelRouter } from './model-router.js';
export type { ModelDescriptor, ModelRouterOptions, RoutedExecution, RoutingRequest } from './model-router.js';
export { normalizeProviderError, providerHttpFacts } from './provider-errors.js';
export type { ProviderFailureContext, ProviderHttpFacts } from './provider-errors.js';
export { RoutedModelProvider } from './routed-provider.js';

import { ForgeError, type Logger } from '@forgex/shared';
import { AnthropicMessagesProvider } from './anthropic-messages.js';
import { OpenAICompatibleProvider } from './openai-compatible.js';
import { OpenAIResponsesProvider } from './openai-responses.js';
import type { ModelConfig, ModelProtocol, ModelProvider } from './types.js';

/**
 * Provider 工厂。
 * 后续接入其他协议（如 Anthropic Messages、企业内部私有协议）时在此扩展，
 * 业务代码无需改动。
 */
export function createProvider(
  config: ModelConfig,
  options: { logger?: Logger; fetchImpl?: typeof fetch; getAccessToken?: () => Promise<string> } = {},
): ModelProvider {
  const providerOptions = {
    config,
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  };
  const protocol: ModelProtocol = config.protocol ?? 'openai-compatible';
  if (protocol === 'anthropic-messages') return new AnthropicMessagesProvider(providerOptions);
  if (protocol === 'openai-compatible') return new OpenAICompatibleProvider(providerOptions);
  if (protocol === 'openai-responses') {
    if (!options.getAccessToken) {
      throw new ForgeError('CONFIG_INVALID', 'The OpenAI Responses provider requires a ChatGPT plan token provider');
    }
    return new OpenAIResponsesProvider({ ...providerOptions, getAccessToken: options.getAccessToken });
  }
  throw new ForgeError('CONFIG_INVALID', `Unsupported model protocol: ${String(protocol)}`);
}
