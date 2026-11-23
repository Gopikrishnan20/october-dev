import type { AgentProvider, ProviderId } from '@october/shared';
import { AnthropicProvider } from './anthropic';
import { OpenAIProvider } from './openai';
import { GoogleProvider } from './google';
import { DevEchoProvider } from './dev-echo';

export { BaseProvider, DEFAULT_RETRY, type RawEvent, type RetryPolicy } from './base';
export { ProviderError, normalizeError, redact } from './errors';
export { renderContent, splitSystem, UNTRUSTED_NOTICE } from './prompt';
export { AnthropicProvider, toAnthropicMessages } from './anthropic';
export { OpenAIProvider, toOpenAIMessages, isChatModel } from './openai';
export { GoogleProvider, toGeminiContents } from './google';

export { DevEchoProvider } from './dev-echo';

export type ProviderFactory = (provider: ProviderId, apiKey: string) => AgentProvider;

/** Wraps a factory so "fake-" keys use the local echo provider. Never enable in production. */
export function withDevEchoProvider(inner: ProviderFactory): ProviderFactory {
  return (provider, apiKey) => (apiKey.startsWith('fake-') ? new DevEchoProvider(provider, apiKey) : inner(provider, apiKey));
}

/** Builds an adapter backed by the official SDK for the given provider. */
export const createProvider: ProviderFactory = (provider, apiKey) => {
  switch (provider) {
    case 'anthropic':
      return AnthropicProvider.fromApiKey(apiKey);
    case 'openai':
      return OpenAIProvider.fromApiKey(apiKey);
    case 'google':
      return GoogleProvider.fromApiKey(apiKey);
  }
};
