import type { ChatChoice } from './model.ts';

export const providers = {
  tavily: { name: 'Tavily', url: 'https://api.tavily.com', read: true },
  deepseek: { name: 'DeepSeek', url: 'https://api.deepseek.com', read: true },
  exa: { name: 'Exa', url: 'https://api.exa.ai', read: true },
  brave: { name: 'Brave Search', url: 'https://api.search.brave.com', read: false },
  searxng: { name: 'SearXNG', url: '', read: false },
} as const;
export type Provider = keyof typeof providers;
export type Kind = 'chat' | 'search' | 'image';
export const protocols = { chat: 'Chat Completions', messages: 'Messages', responses: 'Responses', gemini: 'Gemini' };
export type Protocol = keyof typeof protocols;
export type Channel = { id: string; name: string; url: string; provider: Provider };
export type ChatChannel = { id: string; name: string; url: string; protocol: Protocol; models: string[] };

export const approvalKinds = ['search', 'image'] as const;
export type ApprovalKind = (typeof approvalKinds)[number];

export interface Settings {
  autoApprove: Record<ApprovalKind, boolean>;
  chatChannels: ChatChannel[];
  chat?: ChatChoice;
  image?: { url: string; model: string };
  channels: Channel[];
  searchId?: string;
  readId?: string;
}
